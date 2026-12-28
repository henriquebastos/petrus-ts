import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import type {
	ArcMovement,
	HandlerResult,
	IndexedMarking,
	Marking,
	Net,
	InputArc,
	SelectionPolicy,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import {
	addTokens,
	addTokensIndexed,
	clearJournalIndexed,
	completeTransition,
	DEFAULT_RESULT,
	emptyMarking,
	enabledElementsIndexed,
	fireSource,
	indexMarking,
	inputArcId,
	isSourceTransition,
	markingProblems,
	placeId,
	reserveStepIndexed,
	testArcId,
	matchesReadBinding,
	resultProblems,
	transitionId,
} from "@petrus/petri-net";
import type { ExecutionInput } from "./execution.ts";
import type { NetInstanceCache } from "./net-instance-cache.ts";
import type { NetInstanceRecord, StoredActiveFiring } from "./net-instance-record.ts";
import {
	assertStoredInstance,
	checkedStoredBudget,
	EXECUTION_MODEL,
	json,
	jsonDenseArray,
	jsonObject,
	markingOf,
	parseTokens,
	netInstanceRecord,
	readNetInstanceSnapshot,
	replayMarkingJournal,
	storeCompleted,
	storeEnabled,
	storeMovements,
	storeTests,
} from "./net-instance-record.ts";
import type {
	CompletedFiring,
	Delivered,
	EnabledSnapshot,
	Initialized,
	NetInstanceSnapshot,
	SourceEvent,
	StartBudget,
	TestEvidence,
} from "./net-instance.ts";
import { BrokenNetInstance } from "./net-instance.ts";

/** Starts one conversation-owned coordinator task for a reserved internal firing. */
export type StartCoordinator = (tx: Tx, conversationId: ConversationId, input: ExecutionInput) => Promise<TaskId>;

/** Requests durable selection in the same transaction as a net mutation. */
export type RequestSelection = (tx: Tx, conversationId: ConversationId) => Promise<void>;

/** Runtime metadata and seams shared across all commits for one net. */
export type NetInstanceParts = {
	readonly requireInitialization?: boolean;
	readonly name: string;
	readonly graphVersion: string;
	readonly startLimit: number;
	readonly net: Net;
	readonly transitionsById: ReadonlyMap<TransitionId, Transition>;
	readonly testIds: ReadonlySet<string>;
	readonly policy: SelectionPolicy;
	readonly cache: NetInstanceCache;
};

/** Outcome of one selection transaction. */
export type ReserveOutcome =
	| { readonly kind: "reserved"; readonly count: number }
	| { readonly kind: "empty" }
	| { readonly kind: "paused" };

type TxMutation =
	| { readonly kind: "external"; readonly started: string[]; readonly completed: CompletedFiring[] }
	| { readonly kind: "other" };

const txMutations = new WeakMap<Tx, Map<ConversationId, TxMutation>>();
const txInProgress = new WeakMap<Tx, Set<ConversationId>>();

function txMutationOf(tx: Tx, conversationId: ConversationId): TxMutation | undefined {
	return txMutations.get(tx)?.get(conversationId);
}

function recordTxMutation(tx: Tx, conversationId: ConversationId, mutation: TxMutation): void {
	const byConv = txMutations.get(tx) ?? new Map<ConversationId, TxMutation>();
	byConv.set(conversationId, mutation);
	txMutations.set(tx, byConv);
}

async function withTxLock<T>(tx: Tx, conversationId: ConversationId, run: () => Promise<T>): Promise<T> {
	const active = txInProgress.get(tx) ?? new Set<ConversationId>();
	if (active.has(conversationId)) {
		throw new Error("concurrent net mutations on the same transaction are not allowed");
	}
	active.add(conversationId);
	txInProgress.set(tx, active);
	try {
		return await run();
	} finally {
		active.delete(conversationId);
	}
}

/** Initial budget before any starts have occurred. */
export function initialBudget(parts: Pick<NetInstanceParts, "startLimit">): StartBudget {
	return { ceiling: parts.startLimit, used: 0, paused: false };
}

/** Validates net, graph version, and model header fields on a stored record. */
export function checkHeader(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	assertInitialization(parts, stored);
	checkStoredHeader(parts, stored);
}

export function assertInitialization(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord> | undefined): void {
	if (parts.requireInitialization === true && stored?.initialized !== true) {
		throw new BrokenNetInstance("net instance document is missing or uninitialized");
	}
}

function checkStoredHeader(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	assertStoredInstance(stored, parts.testIds);
	if (stored.model !== EXECUTION_MODEL) {
		throw new BrokenNetInstance(
			`the instance uses execution model ${stored.model}; create a fresh ${EXECUTION_MODEL} instance`,
		);
	}
	checkIdentity(parts, stored);
	checkFiringEvidence(parts, stored);
	checkedStoredBudget(stored.initialized, stored.budget, initialBudget(parts));
}

/** Validate reservation evidence against the authored arcs, never against the current marking. */
function checkFiringEvidence(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	for (const firing of Object.values(stored.activeFirings)) checkFiringTests(parts, firing);
	const change = stored.lastChange;
	if (change === null) return;
	for (const firing of change.completed) {
		if (change.kind === "external") checkStoredSource(parts, firing.transition);
		else checkFiringTests(parts, firing);
	}
}

function checkStoredSource(parts: NetInstanceParts, name: string): void {
	const transition = parts.transitionsById.get(transitionId(name));
	if (transition === undefined || !isSourceTransition(transition))
		throw new BrokenNetInstance("no source transition " + name + " in net");
}

type TestedFiring = Pick<StoredActiveFiring, "id" | "transition" | "tests" | "binding" | "inputs">;

function checkConsumingArcs(transition: Transition, firing: TestedFiring): void {
	// An empty input expression leaves no movement, but later arcs keep their declaration indices.
	let matched = 0;
	Array.prototype.forEach.call(transition.inputs, (arc: InputArc, index: number) => {
		const input = firing.inputs[matched];
		if (input?.arcId === inputArcId(transition.id, index) && input.place === arc.place.id) matched += 1;
	});
	if (matched !== firing.inputs.length) throw new BrokenNetInstance("invalid consuming arcs for " + firing.id);
}

function checkFiringTests(parts: NetInstanceParts, firing: TestedFiring): void {
	const transition = requireConsuming(parts, firing.transition);
	const { reads = [], inhibitors = [] } = transition;
	if (firing.tests.length !== reads.length + inhibitors.length) {
		throw new BrokenNetInstance("wrong test count for " + firing.id);
	}
	checkConsumingArcs(transition, firing);
	Array.prototype.forEach.call(reads, (arc: InputArc, index: number) => {
		checkTest(firing, arc, "read", index, 0);
	});
	Array.prototype.forEach.call(inhibitors, (arc: InputArc, index: number) => {
		checkTest(firing, arc, "inhibitor", index, reads.length);
	});
}

function checkTest(
	firing: TestedFiring,
	arc: InputArc,
	kind: TestEvidence["kind"],
	index: number,
	offset: number,
): void {
	const test = firing.tests[offset + index];
	const id = testArcId(transitionId(firing.transition), kind, index);
	if (test?.arcId !== id || test.kind !== kind || test.place !== arc.place.id) {
		throw new BrokenNetInstance("test does not match " + id);
	}
	checkTestTokens(firing, arc, test);
}

function checkTestTokens(firing: TestedFiring, arc: InputArc, test: TestEvidence): void {
	const tokens = parseTokens(test.tokens);
	if (!tokens.every((token) => arc.place.colourSet.contains(token))) {
		throw new BrokenNetInstance("invalid token on " + test.arcId);
	}
	const variables = arc.variables;
	if (variables === undefined) return;

	if (!matchesReadBinding(variables, firing.binding, tokens)) {
		throw new BrokenNetInstance("wrong read binding on " + test.arcId);
	}
}

function checkIdentity(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	if (stored.net !== "" && stored.net !== parts.name) {
		throw new BrokenNetInstance(`the conversation holds an instance of the net ${stored.net}, not ${parts.name}`);
	}
	checkGraphVersionIdentity(parts, stored);
}

function checkGraphVersionIdentity(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	if (stored.initialized && stored.graphVersion === "") {
		throw new BrokenNetInstance("initialized net instance is missing graphVersion");
	}
	if (stored.graphVersion !== "" && stored.graphVersion !== parts.graphVersion) {
		throw new BrokenNetInstance(
			`the instance is pinned to graph version ${stored.graphVersion}, not ${parts.graphVersion}`,
		);
	}
}

/** Validates a stored record against the runtime's net and returns a detached snapshot. */
export function checkedSnapshot(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): NetInstanceSnapshot {
	checkHeader(parts, stored);
	const snapshot = readNetInstanceSnapshot(stored, initialBudget(parts));
	const wrong = markingProblems(parts.net, snapshot.marking);
	if (wrong.length > 0) {
		throw new BrokenNetInstance(`invalid stored marking: ${wrong.join("; ")}`);
	}
	return snapshot;
}

/** Initializes the declared initial marking once and requests selection, even for an empty marking. */
export function initializeInTx(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	initialMarking: Marking,
	at: number,
	requestSelection: RequestSelection,
): Promise<Initialized> {
	assertFiniteTimestamp(at);
	const detached = cloneMarking(initialMarking);
	return withTxLock(tx, conversationId, async () => {
		if (txMutationOf(tx, conversationId) !== undefined) {
			throw new Error("cannot combine initializeInTx with another net mutation in the same transaction");
		}
		const problems = markingProblems(parts.net, detached);
		if (problems.length > 0) {
			throw new Error(`invalid initial marking: ${problems.join("; ")}`);
		}
		const draft = await tx.doc(netInstanceRecord, conversationId);
		const existing = await prepareInitializationOrRetireBlank(tx, conversationId, parts, draft, requestSelection);
		if (existing !== undefined) {
			return existing;
		}
		parts.cache.take(conversationId);
		const enabled = rebuildCacheAndInspect(parts, draft, detached, conversationId);
		writeInitializedDraft(draft, parts, detached, enabled, at);
		recordTxMutation(tx, conversationId, { kind: "other" });
		return { kind: "initialized", at, marking: markingOf(draft.marking) };
	});
}

function writeInitializedDraft(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	initialMarking: Marking,
	enabled: EnabledSnapshot,
	at: number,
): void {
	stampHeader(draft, parts);
	draft.initialized = true;
	draft.budget ??= initialBudget(parts);
	draft.marking = Object.fromEntries(
		Object.entries(initialMarking).map(([place, tokens]) => [place, tokens.map(json)]),
	);
	draft.enabled = storeEnabled(enabled);
	draft.lastChange = { kind: "init", at, started: [], completed: [] };
}

/**
 * Validates an ordered source batch before opening the draft, then appends all its outputs atomically.
 * Multiple `deliverInTx` calls in one transaction accumulate into one combined `external` change.
 * Downstream inspection errors are persisted in `enabled` rather than rejecting valid arrivals.
 */
export function deliverInTx(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	events: readonly SourceEvent[],
	at: number,
	requestSelection: RequestSelection,
): Promise<Delivered> {
	assertFiniteTimestamp(at);
	if (events.length === 0) {
		return Promise.resolve({ at, firings: [] });
	}
	const detachedEvents = cloneSourceEvents(events);
	return withTxLock(tx, conversationId, async () => {
		const prior = txMutationOf(tx, conversationId);
		if (prior?.kind === "other") {
			throw new Error("cannot combine deliverInTx with another net mutation kind in the same transaction");
		}
		// Opening a fresh draft creates a SQLite row even if a caller catches an error and we retire it.
		// Sources only append tokens, so evaluate their guards and outputs in order before opening the draft.
		const evaluated = detachedEvents.map((event) => evaluateSource(parts, event, at));
		const draft = await tx.doc(netInstanceRecord, conversationId);
		const prepared = await prepareDeliveryOrRetireBlank(
			tx,
			conversationId,
			parts,
			draft,
			prior,
			evaluated,
			requestSelection,
		);
		commitPreparedDelivery(draft, parts, prepared, at, conversationId);
		recordTxMutation(tx, conversationId, prepared.combined);
		return { at, firings: prepared.returnedFirings };
	});
}

function combineExternal(
	prior: Extract<TxMutation, { readonly kind: "external" }> | undefined,
	applied: AppliedBatch,
): Extract<TxMutation, { readonly kind: "external" }> {
	return {
		kind: "external",
		started: [...(prior?.started ?? []), ...applied.started],
		completed: [...(prior?.completed ?? []), ...applied.completed],
	};
}

type AppliedBatch = {
	readonly marking: Marking;
	readonly nextFiringId: number;
	readonly outputs: readonly ArcMovement[];
	readonly started: readonly string[];
	readonly completed: readonly CompletedFiring[];
};

type EvaluatedSource = Omit<CompletedFiring, "id">;

function evaluateSource(parts: NetInstanceParts, event: SourceEvent, at: number): EvaluatedSource {
	const transition = requireSource(parts, event.transition);
	const binding = jsonObject(event.binding ?? {});
	const result = event.result ?? DEFAULT_RESULT;
	const fired = fireSource(transition, binding, result, emptyMarking);
	if (!fired.ok) throw new Error(`cannot fire source ${transition.id}: ${fired.error.problems.join("; ")}`);
	return {
		transition: transition.id,
		binding,
		startedAt: at,
		completedAt: at,
		inputs: [],
		tests: [],
		variant: result.variant,
		value: result.value,
		outputs: fired.value.outputs.map(cloneArcMovement),
	};
}

function applySourceBatch(
	startCounter: number,
	startMarking: Marking,
	events: readonly EvaluatedSource[],
): AppliedBatch {
	let marking = startMarking;
	let nextFiringId = startCounter;
	const completed: CompletedFiring[] = [];
	for (const event of events) {
		nextFiringId = nextFiringCounter(nextFiringId);
		const id = `${event.transition}/${String(nextFiringId)}`;
		for (const output of event.outputs) marking = addTokens(marking, output.place, output.tokens);
		completed.push({ ...event, id });
	}
	return {
		marking,
		nextFiringId,
		outputs: completed.flatMap(({ outputs }) => outputs),
		started: completed.map(({ id }) => id),
		completed,
	};
}

function isBlankDraft(draft: Readonly<NetInstanceRecord>): boolean {
	return !draft.initialized && draft.net === "" && draft.graphVersion === "" && draft.lastChange === null;
}

type PreparedDelivery = {
	readonly applied: AppliedBatch;
	readonly combined: Extract<TxMutation, { readonly kind: "external" }>;
	readonly storedCompleted: ReturnType<typeof storeCompleted>[];
	readonly returnedFirings: readonly CompletedFiring[];
};

async function prepareDeliveryOrRetireBlank(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	prior: Extract<TxMutation, { readonly kind: "external" }> | undefined,
	evaluated: readonly EvaluatedSource[],
	requestSelection: RequestSelection,
): Promise<PreparedDelivery> {
	const wasBlank = isBlankDraft(draft);
	try {
		checkHeader(parts, draft);
		const currentMarking = readCheckedMarking(parts, draft);
		const applied = applySourceBatch(draft.nextFiringId, currentMarking, evaluated);
		const combined = combineExternal(prior, applied);
		// Build all persisted AND returned evidence BEFORE requesting selection or touching draft.
		const storedCompleted = combined.completed.map(storeCompleted);
		const returnedFirings = applied.completed.map(cloneCompletedFiring);
		// A second call joins the same selection. It cannot read the task created by the first call after a table write.
		if (prior === undefined) await requestSelection(tx, conversationId);
		return { applied, combined, storedCompleted, returnedFirings };
	} catch (error) {
		if (wasBlank) {
			await tx.retireDoc(netInstanceRecord, conversationId);
		}
		throw error;
	}
}

function requireSource(parts: NetInstanceParts, id: TransitionId): Transition {
	const transition = parts.transitionsById.get(id);
	if (transition === undefined) {
		throw new Error(`unknown transition ${id}`);
	}
	if (!isSourceTransition(transition)) {
		throw new Error(`transition ${id} has consuming inputs and cannot be fired as a host source`);
	}
	return transition;
}

function commitPreparedDelivery(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	prepared: PreparedDelivery,
	at: number,
	conversationId: ConversationId,
): void {
	const { applied, combined, storedCompleted } = prepared;
	const enabled = advanceCacheWithOutputs(parts, draft, applied.marking, applied.outputs, conversationId);
	const storedEnabled = storeEnabled(enabled);
	stampHeader(draft, parts);
	draft.initialized = true;
	draft.nextFiringId = applied.nextFiringId;
	draft.sourceFirings += applied.completed.length;
	draft.budget ??= initialBudget(parts);
	appendOutputsToDraft(draft, applied.outputs);
	draft.enabled = storedEnabled;
	draft.lastChange = {
		kind: "external",
		at,
		started: [...combined.started],
		completed: storedCompleted,
	};
}

/**
 * Reserves one compatible step of automatic consuming transitions without evaluating outputs.
 * Always reevaluates on new scheduling requests (even if previously paused) so new arrivals or completions that fit
 * remaining credit can proceed. Refuses over-budget whole steps cleanly and records a pause.
 */
export async function reserveStepInTx(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	at: number,
	startCoordinator: StartCoordinator,
): Promise<ReserveOutcome> {
	assertFiniteTimestamp(at);
	const draft = await tx.doc(netInstanceRecord, conversationId);
	checkHeader(parts, draft);
	const budget = checkedStoredBudget(draft.initialized, draft.budget, initialBudget(parts));
	const indexed = takeIndexed(parts, draft, conversationId);
	const remaining = Math.max(0, budget.ceiling - budget.used);
	const stepped = reserveStepIndexed(indexed, parts.policy, remaining);
	if (stepped.limited) {
		if (!budget.paused) {
			recordPause(draft, parts, budget, stepped.indexed, at, conversationId);
		} else {
			parts.cache.put(conversationId, { stamp: draft.stamp, indexed: stepped.indexed });
		}
		return { kind: "paused" };
	}
	if (stepped.reserved.length === 0) {
		finishEmptySelection(draft, parts, budget, stepped.indexed, at, conversationId);
		return { kind: "empty" };
	}
	await recordReservations(tx, conversationId, draft, parts, budget, stepped, at, startCoordinator);
	return { kind: "reserved", count: stepped.reserved.length };
}

function finishEmptySelection(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	budget: StartBudget,
	indexed: IndexedMarking,
	at: number,
	conversationId: ConversationId,
): void {
	if (budget.paused) {
		recordBudgetUpdate(draft, parts, { ...budget, paused: false }, indexed, at, conversationId);
	} else {
		parts.cache.put(conversationId, { stamp: draft.stamp, indexed });
	}
}

function recordPause(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	budget: StartBudget,
	indexed: IndexedMarking,
	at: number,
	conversationId: ConversationId,
): void {
	recordBudgetUpdate(draft, parts, { ...budget, paused: true }, indexed, at, conversationId);
}

function recordBudgetUpdate(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	nextBudget: StartBudget,
	indexed: IndexedMarking,
	at: number,
	conversationId: ConversationId,
): void {
	stampHeader(draft, parts);
	draft.budget = nextBudget;
	draft.enabled = storeEnabled(inspectIndexed(indexed));
	draft.lastChange = { kind: "budget", at, started: [], completed: [] };
	putCached(parts, draft, conversationId, indexed);
}

async function recordReservations(
	tx: Tx,
	conversationId: ConversationId,
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	budget: StartBudget,
	stepped: ReturnType<typeof reserveStepIndexed>,
	at: number,
	startCoordinator: StartCoordinator,
): Promise<void> {
	stampHeader(draft, parts);
	draft.budget = { ceiling: budget.ceiling, used: budget.used + stepped.reserved.length, paused: false };
	replayMarkingJournal(draft.marking, stepped.indexed.journal);
	const startedIds: string[] = [];
	for (const item of stepped.reserved) {
		const id = allocateFiringId(draft, item.transition);
		const binding = jsonObject(item.binding);
		const coordinatorTaskId = await startCoordinator(tx, conversationId, {
			id,
			transition: item.transition,
			binding,
			startedAt: at,
		});
		draft.activeFirings[id] = {
			id,
			transition: item.transition,
			binding,
			startedAt: at,
			inputs: storeMovements(item.inputs),
			tests: storeTests(item.tests),
			coordinatorTaskId,
		};
		startedIds.push(id);
	}
	if (Object.hasOwn(stepped, "refreshError")) {
		draft.stamp = "";
		draft.enabled = storeEnabled(errorSnapshot(stepped.refreshError));
	} else {
		draft.enabled = storeEnabled(inspectIndexed(stepped.indexed));
		putCached(parts, draft, conversationId, clearJournalIndexed(stepped.indexed));
	}
	draft.lastChange = { kind: "reserve", at, started: startedIds, completed: [] };
}

/**
 * Completes one active internal firing, detaching draft data before evaluating outputs, copying its reservation
 * inputs and tests into `lastChange.completed`, removing it from `activeFirings`, publishing its variant's outputs,
 * and requesting selection. Downstream guard errors are captured in `enabled` without aborting settlement.
 */
export async function completeFiringInTx(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	firingId: string,
	result: HandlerResult,
	at: number,
	requestSelection: RequestSelection,
): Promise<CompletedFiring> {
	assertFiniteTimestamp(at);
	const detachedResult = cloneHandlerResult(result);
	const draft = await tx.doc(netInstanceRecord, conversationId);
	checkHeader(parts, draft);
	const active = activeEntryOf(draft, firingId);
	const transition = requireConsuming(parts, active.transition);
	checkResultValid(transition, firingId, detachedResult);
	// Detach binding from Durable draft proxies before evaluating outputs so revoked proxies never enter the cache.
	const detachedBinding = jsonObject(active.binding);
	const currentMarking = readCheckedMarking(parts, draft);
	const completed = completeTransition(transition, detachedBinding, detachedResult, currentMarking);
	if (!completed.ok) {
		throw new BrokenNetInstance(`cannot complete ${firingId}: ${completed.error.problems.join("; ")}`);
	}
	const detachedOutputs = completed.value.outputs.map(cloneArcMovement);
	const detachedMarking = cloneMarking(completed.value.marking);
	const firing = buildCompletedFiring(active, transition.id, detachedBinding, detachedResult, detachedOutputs, at);
	const returnedFiring = cloneCompletedFiring(firing);
	await requestSelection(tx, conversationId);
	writeCompletedDraft(draft, parts, firingId, firing, detachedMarking, at, conversationId);
	recordTxMutation(tx, conversationId, { kind: "other" });
	return returnedFiring;
}

function activeEntryOf(draft: NetInstanceRecord, firingId: string): StoredActiveFiring {
	const active = Object.hasOwn(draft.activeFirings, firingId) ? draft.activeFirings[firingId] : undefined;
	if (active === undefined) {
		throw new BrokenNetInstance(`no active firing ${firingId}`);
	}
	return active;
}

function requireConsuming(parts: NetInstanceParts, name: string): Transition {
	const transition = parts.transitionsById.get(transitionId(name));
	if (transition === undefined || isSourceTransition(transition)) {
		throw new BrokenNetInstance(`no consuming transition ${name} in net`);
	}
	return transition;
}

function checkResultValid(transition: Transition, firingId: string, result: HandlerResult): void {
	const [problem] = resultProblems(transition, result);
	if (problem !== undefined) {
		throw new Error(`invalid result for ${firingId}: ${problem}`);
	}
}

function buildCompletedFiring(
	active: Readonly<StoredActiveFiring>,
	transition: TransitionId,
	binding: Record<string, ReturnType<typeof json>>,
	result: HandlerResult,
	outputs: readonly ArcMovement[],
	at: number,
): CompletedFiring {
	return {
		id: active.id,
		transition,
		binding,
		startedAt: active.startedAt,
		completedAt: at,
		inputs: active.inputs.map(({ arcId, place, tokens }) => ({
			arcId,
			place: placeId(place),
			tokens: tokens.map(json),
		})),
		tests: active.tests.map(
			({ arcId, kind, place, tokens }): TestEvidence => ({ arcId, kind, place, tokens: tokens.map(json) }),
		),
		variant: result.variant,
		value: result.value,
		outputs,
	};
}

function writeCompletedDraft(
	draft: NetInstanceRecord,
	parts: NetInstanceParts,
	firingId: string,
	firing: CompletedFiring,
	nextMarking: Marking,
	at: number,
	conversationId: ConversationId,
): void {
	stampHeader(draft, parts);
	Reflect.deleteProperty(draft.activeFirings, firingId);
	appendOutputsToDraft(draft, firing.outputs);
	const enabled = advanceCacheWithOutputs(parts, draft, nextMarking, firing.outputs, conversationId);
	draft.enabled = storeEnabled(enabled);
	draft.lastChange = { kind: "complete", at, started: [], completed: [storeCompleted(firing)] };
}

/** Control operation raising the start ceiling and requesting selection when credit increases. */
async function prepareBudgetDraftOrRetireBlank(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	assertSchedulerConsistent?: (tx: Tx, conversationId: ConversationId, initialized: boolean) => Promise<void>,
): Promise<StartBudget> {
	const wasBlank = isBlankDraft(draft);
	try {
		checkHeader(parts, draft);
		await assertSchedulerConsistent?.(tx, conversationId, draft.initialized);
		return checkedStoredBudget(draft.initialized, draft.budget, initialBudget(parts));
	} catch (error) {
		if (wasBlank) {
			await tx.retireDoc(netInstanceRecord, conversationId);
		}
		throw error;
	}
}

export async function raiseStartLimitInTx(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	ceiling: number,
	at: number,
	requestSelection: RequestSelection,
	assertSchedulerConsistent?: (tx: Tx, conversationId: ConversationId, initialized: boolean) => Promise<void>,
): Promise<StartBudget> {
	assertFiniteTimestamp(at);
	const draft = await tx.doc(netInstanceRecord, conversationId);
	const budget = await prepareBudgetDraftOrRetireBlank(tx, conversationId, parts, draft, assertSchedulerConsistent);
	if (ceiling < budget.ceiling) {
		throw new RangeError("the start ceiling cannot decrease");
	}
	if (ceiling === budget.ceiling) {
		return preserveEqualCeiling(draft, parts, budget);
	}
	if (draft.initialized) {
		await requestSelection(tx, conversationId);
	}
	const nextBudget: StartBudget = { ...budget, ceiling, paused: false };
	stampHeader(draft, parts);
	draft.budget = nextBudget;
	draft.lastChange = { kind: "budget", at, started: [], completed: [] };
	return nextBudget;
}

function preserveEqualCeiling(draft: NetInstanceRecord, parts: NetInstanceParts, budget: StartBudget): StartBudget {
	if (isBlankDraft(draft)) {
		stampHeader(draft, parts);
		draft.budget = { ...budget };
	}
	return { ...budget };
}

function nextFiringCounter(current: number): number {
	if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
		throw new BrokenNetInstance(`firing id counter exhausted: ${String(current)}`);
	}
	return current + 1;
}

function allocateFiringId(draft: NetInstanceRecord, transition: TransitionId): string {
	const next = nextFiringCounter(draft.nextFiringId);
	const id = `${transition}/${String(next)}`;
	if (Object.hasOwn(draft.activeFirings, id)) throw new BrokenNetInstance("firing ID already reserved");
	draft.nextFiringId = next;
	return id;
}

function assertFiniteTimestamp(at: number): void {
	if (!Number.isFinite(at)) {
		throw new RangeError(`timestamp must be a finite number, got ${String(at)}`);
	}
}

function isPlainRecord(raw: unknown): raw is Readonly<Record<string, unknown>> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(raw);
	return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(raw: Readonly<Record<string, unknown>>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(raw)) {
		if (!allowed.includes(key)) {
			throw new RangeError(`unexpected property "${key}" on ${label}`);
		}
	}
}

/** Deep-clones and strictly validates a `SourceEvent` synchronously so malformed envelopes fail before commit. */
function assertSourceEventBinding(binding: unknown): void {
	if (binding !== undefined && !isPlainRecord(binding)) {
		throw new RangeError("source event binding must be a plain object");
	}
}

function assertValidSourceEventHeader(event: unknown): asserts event is SourceEvent {
	if (!isPlainRecord(event) || typeof event.transition !== "string" || event.transition.length === 0) {
		throw new RangeError("source event must be a plain object with a non-empty string transition");
	}
	assertOnlyKeys(event, ["transition", "binding", "result"], "source event");
	assertSourceEventBinding(event.binding);
}

export function cloneSourceEvents(events: readonly SourceEvent[]): readonly SourceEvent[] {
	if (!Array.isArray(events)) throw new RangeError("source events must be an array");
	// Array.from visits holes before a guard runs or a transaction opens a new document.
	return Array.from(events, cloneSourceEvent);
}

function cloneSourceEvent(event: SourceEvent): SourceEvent {
	assertValidSourceEventHeader(event);
	return {
		transition: event.transition,
		...(event.binding !== undefined ? { binding: jsonObject(event.binding) } : {}),
		...(event.result !== undefined ? { result: cloneHandlerResult(event.result) } : {}),
	};
}

function isValidVariantResult(raw: unknown): raw is HandlerResult {
	return isPlainRecord(raw) && typeof raw.variant === "string" && raw.variant.length > 0;
}

/** Deep-clones and strictly validates a `HandlerResult` synchronously. */
export function cloneHandlerResult(result: HandlerResult): HandlerResult {
	if (!isValidVariantResult(result)) {
		throw new RangeError("handler result must be a plain object with a non-empty string variant");
	}
	assertOnlyKeys(result, ["variant", "value"], "handler result");
	return { variant: result.variant, value: json(result.value) };
}

/** Deep-clones a `Marking` synchronously so later caller mutations cannot affect initialization. */
export function cloneMarkingInput(marking: Marking): Marking {
	return cloneMarking(marking);
}

function cloneArcMovement(movement: ArcMovement): ArcMovement {
	return { arcId: movement.arcId, place: movement.place, tokens: jsonDenseArray(movement.tokens) };
}

function cloneCompletedFiring(firing: CompletedFiring): CompletedFiring {
	return {
		id: firing.id,
		transition: firing.transition,
		binding: jsonObject(firing.binding),
		startedAt: firing.startedAt,
		completedAt: firing.completedAt,
		inputs: firing.inputs.map(cloneArcMovement),
		tests: firing.tests.map((t) => ({ ...t, tokens: t.tokens.map(json) })),
		variant: firing.variant,
		value: json(firing.value),
		outputs: firing.outputs.map(cloneArcMovement),
	};
}

function stampHeader(draft: NetInstanceRecord, parts: NetInstanceParts): void {
	draft.net = parts.name;
	draft.graphVersion = parts.graphVersion;
}

function readCheckedMarking(parts: NetInstanceParts, draft: Readonly<NetInstanceRecord>): Marking {
	const marking = markingOf(draft.marking);
	const problems = markingProblems(parts.net, marking);
	if (problems.length > 0) {
		throw new BrokenNetInstance(`invalid stored marking: ${problems.join("; ")}`);
	}
	return marking;
}

async function prepareInitializationOrRetireBlank(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	requestSelection: RequestSelection,
): Promise<Initialized | undefined> {
	const wasBlank = isBlankDraft(draft);
	try {
		checkStoredHeader(parts, draft);
		if (draft.initialized) {
			return { kind: "already-initialized", marking: markingOf(draft.marking) };
		}
		await requestSelection(tx, conversationId);
		return undefined;
	} catch (error) {
		if (wasBlank) {
			await tx.retireDoc(netInstanceRecord, conversationId);
		}
		throw error;
	}
}

function cloneMarking(marking: Marking): Marking {
	if (!isPlainRecord(marking)) {
		throw new RangeError("marking must be a plain object mapping places to token arrays");
	}
	const result: Record<string, readonly Token[]> = {};
	for (const [place, tokens] of Object.entries(marking)) {
		if (!Array.isArray(tokens)) {
			throw new RangeError(`marking entry for place "${place}" must be an array`);
		}
		Object.defineProperty(result, placeId(place), {
			value: jsonDenseArray(tokens),
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return result;
}

function appendOutputsToDraft(draft: NetInstanceRecord, outputs: readonly ArcMovement[]): void {
	replayMarkingJournal(
		draft.marking,
		outputs.map(({ place, tokens }) => ({ kind: "append", place, tokens })),
	);
}

function advanceCacheWithOutputs(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	nextMarking: Marking,
	outputs: readonly ArcMovement[],
	conversationId: ConversationId,
): EnabledSnapshot {
	const cached = parts.cache.take(conversationId);
	if (draft.stamp !== "" && cached?.stamp === draft.stamp) {
		return applyCachedOutputs(parts, draft, cached.indexed, outputs, conversationId);
	}
	return rebuildCacheAndInspect(parts, draft, nextMarking, conversationId);
}

function applyCachedOutputs(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	startIndexed: IndexedMarking,
	outputs: readonly ArcMovement[],
	conversationId: ConversationId,
): EnabledSnapshot {
	try {
		const updated = outputs.reduce(
			(current, movement) => addTokensIndexed(current, movement.place, movement.tokens.map(json)),
			startIndexed,
		);
		const elements = enabledElementsIndexed(updated);
		putCached(parts, draft, conversationId, clearJournalIndexed(updated));
		return { kind: "ok", elements };
	} catch (cause) {
		draft.stamp = "";
		return errorSnapshot(cause);
	}
}

function rebuildCacheAndInspect(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	marking: Marking,
	conversationId: ConversationId,
): EnabledSnapshot {
	try {
		const indexed = indexMarking(parts.net, cloneMarking(marking));
		const elements = enabledElementsIndexed(indexed);
		putCached(parts, draft, conversationId, indexed);
		return { kind: "ok", elements };
	} catch (cause) {
		draft.stamp = "";
		return errorSnapshot(cause);
	}
}

function takeIndexed(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	conversationId: ConversationId,
): IndexedMarking {
	const cached = parts.cache.take(conversationId);
	if (draft.stamp !== "" && cached?.stamp === draft.stamp) {
		return cached.indexed;
	}
	return indexMarking(parts.net, readCheckedMarking(parts, draft));
}

function putCached(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	conversationId: ConversationId,
	indexed: IndexedMarking,
): void {
	draft.stamp = parts.cache.nextStamp();
	parts.cache.put(conversationId, { stamp: draft.stamp, indexed });
}

function inspectIndexed(indexed: IndexedMarking): EnabledSnapshot {
	try {
		return { kind: "ok", elements: enabledElementsIndexed(indexed) };
	} catch (cause) {
		return errorSnapshot(cause);
	}
}

/** Total error-to-string conversion reading `Error.message` at most once inside `try/catch`. */
export function safeErrorMessage(cause: unknown): string {
	try {
		if (cause instanceof Error) {
			const msg: unknown = cause.message;
			return typeof msg === "string" ? msg : "error without string message";
		}
		return typeof cause === "string" ? cause : String(cause);
	} catch {
		return "unprintable error";
	}
}

function errorSnapshot(cause: unknown): EnabledSnapshot {
	return { kind: "error", message: safeErrorMessage(cause) };
}
