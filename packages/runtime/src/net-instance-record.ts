import type { JsonValue } from "@earendil-works/chord/json";
import type { RewindableConversationDocToken, TaskId } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import { arr, bool, compile, int, lit, map, nullable, num, obj, str, union, unknown } from "@earendil-works/pi-schema";
import type { ArcMovement, BindingElement, Marking, MarkingJournalOp, Token } from "@petrus/petri-net";
import { placeId, testArcId, transitionId } from "@petrus/petri-net";
import type {
	ActiveFiring,
	ChangeKind,
	CompletedFiring,
	EnabledSnapshot,
	LastChange,
	NetInstanceSnapshot,
	StartBudget,
	TestEvidence,
} from "./net-instance.ts";
import { BrokenNetInstance } from "./net-instance.ts";

/** Current execution model stamp stored on every net instance document. */
export const EXECUTION_MODEL = "scheduled-v1";

/** Number of deltas between full rewindable checkpoints on `netInstanceRecord`. */
export const CHECKPOINT_INTERVAL = 32;

export type StoredMarking = Record<string, JsonValue[]>;

export type StoredArcMovement = {
	arcId: string;
	place: string;
	tokens: JsonValue[];
};

type StoredTestEvidence = {
	arcId: string;
	kind: "read" | "inhibitor";
	place: string;
	tokens: JsonValue[];
};

export type StoredActiveFiring = {
	id: string;
	transition: string;
	binding: Record<string, JsonValue>;
	startedAt: number;
	inputs: StoredArcMovement[];
	tests: StoredTestEvidence[];
	coordinatorTaskId: TaskId;
};

export type StoredCompletedFiring = {
	id: string;
	transition: string;
	binding: Record<string, JsonValue>;
	startedAt: number;
	completedAt: number;
	inputs: StoredArcMovement[];
	tests: StoredTestEvidence[];
	variant: string;
	value: JsonValue;
	outputs: StoredArcMovement[];
};

type StoredBindingElement = {
	transition: string;
	binding: Record<string, JsonValue>;
};

export type StoredEnabled = { kind: "ok"; elements: StoredBindingElement[] } | { kind: "error"; message: string };

type StoredChange = {
	kind: ChangeKind;
	at: number;
	started: string[];
	completed: StoredCompletedFiring[];
};

/**
 * Rewindable Durable document holding the current state and self-contained animation change of one net instance.
 * Every revision explains its own animation without reading earlier revisions or running net expressions.
 */
export type NetInstanceRecord = {
	net: string;
	graphVersion: string;
	model: string;
	initialized: boolean;
	stamp: string;
	nextFiringId: number;
	sourceFirings: number;
	budget: StartBudget | null;
	marking: StoredMarking;
	enabled: StoredEnabled;
	activeFirings: Record<string, StoredActiveFiring>;
	lastChange: StoredChange | null;
};

/** Rewindable conversation document for one net instance, checkpointed periodically for bounded cold seeks. */
export const netInstanceRecord: RewindableConversationDocToken<NetInstanceRecord> = defineDoc<NetInstanceRecord>({
	kind: "petrus.net-instance",
	version: 2,
	scope: "conversation",
	history: "rewindable",
	fork: "initial",
	initial: () => ({
		net: "",
		graphVersion: "",
		model: EXECUTION_MODEL,
		initialized: false,
		stamp: "",
		nextFiringId: 0,
		sourceFirings: 0,
		budget: null,
		marking: {},
		enabled: { kind: "ok", elements: [] },
		activeFirings: {},
		lastChange: null,
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= CHECKPOINT_INTERVAL,
});

const storedMovementSchema = obj({
	arcId: str(),
	place: str(),
	tokens: arr(unknown()),
});

const storedTestSchema = obj({
	arcId: str(),
	kind: union([lit("read"), lit("inhibitor")]),
	place: str(),
	tokens: arr(unknown()),
});

const storedActiveSchema = obj({
	id: str(),
	transition: str(),
	binding: map(unknown()),
	startedAt: num(),
	inputs: arr(storedMovementSchema),
	tests: arr(storedTestSchema),
	coordinatorTaskId: int(),
});

const storedCompletedSchema = obj({
	id: str(),
	transition: str(),
	binding: map(unknown()),
	startedAt: num(),
	completedAt: num(),
	inputs: arr(storedMovementSchema),
	tests: arr(storedTestSchema),
	variant: str(),
	value: unknown(),
	outputs: arr(storedMovementSchema),
});

const storedEnabledSchema = union([
	obj({
		kind: lit("ok"),
		elements: arr(obj({ transition: str(), binding: map(unknown()) })),
	}),
	obj({
		kind: lit("error"),
		message: str(),
	}),
]);

const storedChangeSchema = obj({
	kind: union([lit("init"), lit("external"), lit("reserve"), lit("complete"), lit("budget")]),
	at: num(),
	started: arr(str()),
	completed: arr(storedCompletedSchema),
});

const storedBudgetSchema = obj({
	ceiling: int(),
	used: int(),
	paused: bool(),
});

const netInstanceSchema = compile(
	obj({
		net: str(),
		graphVersion: str(),
		model: str(),
		initialized: bool(),
		stamp: str(),
		nextFiringId: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
		sourceFirings: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
		budget: nullable(storedBudgetSchema),
		marking: map(arr(unknown())),
		enabled: storedEnabledSchema,
		activeFirings: map(storedActiveSchema),
		lastChange: nullable(storedChangeSchema),
	}),
);

/** Validates a stored budget record, requiring a valid non-null budget on initialized instances. */
export function checkedStoredBudget(
	initialized: boolean,
	storedBudget: Readonly<StartBudget> | null | undefined,
	fallback: StartBudget,
): StartBudget {
	if (storedBudget === null || storedBudget === undefined) {
		if (initialized) {
			throw new BrokenNetInstance("initialized net instance is missing budget");
		}
		return { ...fallback };
	}
	if (!isValidStartBudget(storedBudget)) {
		throw new BrokenNetInstance("stored net instance budget is malformed");
	}
	return { ceiling: storedBudget.ceiling, used: storedBudget.used, paused: storedBudget.paused };
}

function isNonNegSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidStartBudget(raw: unknown): raw is StartBudget {
	if (!isPlainTokenRecord(raw)) {
		return false;
	}
	const ceiling: unknown = Reflect.get(raw, "ceiling");
	const used: unknown = Reflect.get(raw, "used");
	const paused: unknown = Reflect.get(raw, "paused");
	return isNonNegSafeInt(ceiling) && isNonNegSafeInt(used) && used <= ceiling && typeof paused === "boolean";
}

function assertParsedHeader(raw: {
	readonly model: string;
	readonly initialized: boolean;
	readonly graphVersion: string;
}): void {
	if (raw.model !== EXECUTION_MODEL) {
		throw new BrokenNetInstance(`unsupported net instance model ${raw.model}`);
	}
	if (raw.initialized && raw.graphVersion === "") {
		throw new BrokenNetInstance("initialized net instance revision is missing graphVersion");
	}
}

/** Parses and validates a stored revision. */
export function parseNetInstanceRecord(raw: unknown, fallbackBudget: StartBudget): NetInstanceSnapshot {
	if (!netInstanceSchema.check(raw)) {
		throw new BrokenNetInstance("stored net instance revision does not match the scheduled-v1 schema");
	}
	assertParsedHeader(raw);
	checkFiringHistory(raw);
	return {
		net: raw.net,
		graphVersion: raw.graphVersion,
		initialized: raw.initialized,
		marking: parseMarking(raw.marking),
		enabled: parseEnabled(raw.enabled),
		activeFirings: parseActiveMap(raw.activeFirings),
		budget: checkedStoredBudget(raw.initialized, raw.budget, fallbackBudget),
		lastChange: raw.lastChange === null ? null : parseChange(raw.lastChange),
	};
}

export function assertStoredInstance(stored: Readonly<NetInstanceRecord>, authoredTests?: ReadonlySet<string>): void {
	if (!isPlainTokenRecord(stored.marking)) {
		throw new BrokenNetInstance("stored marking must be a plain object");
	}
	if (!netInstanceSchema.check(stored)) {
		throw new BrokenNetInstance("stored net instance record does not match the scheduled-v1 schema");
	}
	checkFiringHistory(stored, authoredTests);
}

type FiringEvidence = {
	readonly id: string;
	readonly transition: string;
	readonly tests: readonly Pick<TestEvidence, "arcId" | "kind">[];
	readonly inputs: readonly { readonly arcId: string; readonly tokens: readonly unknown[] }[];
	readonly outputs?: readonly { readonly arcId: string }[];
};

type FiringHistory = {
	readonly initialized: boolean;
	readonly nextFiringId: number;
	readonly sourceFirings: number;
	readonly budget: { readonly used: number } | null;
	readonly activeFirings: Readonly<Record<string, FiringEvidence>>;
	readonly lastChange: {
		readonly kind: ChangeKind;
		readonly started: readonly string[];
		readonly completed: readonly FiringEvidence[];
	} | null;
};

function checkFiringHistory(history: FiringHistory, authoredTests?: ReadonlySet<string>): void {
	const { nextFiringId, activeFirings, lastChange } = history;
	const used = history.budget?.used ?? 0;
	checkFiringCounter(history, used);
	const ordinals = new Set<number>();
	checkActiveOrdinals(activeFirings, nextFiringId, ordinals);
	if (lastChange !== null) {
		checkChange(lastChange, activeFirings, nextFiringId, ordinals);
	} else if (history.initialized) {
		throw new BrokenNetInstance("initialized net instance is missing lastChange");
	}
	checkInitialCounter(history);
	checkVisibleFirings(history, ordinals.size, used);
	checkMovementIds(history, authoredTests);
}

function checkedTestIds(firing: FiringEvidence): string[] {
	const transition = transitionId(firing.transition);
	const counts = { read: 0, inhibitor: 0 };
	return firing.tests.map(({ arcId, kind }) => {
		if (arcId !== testArcId(transition, kind, counts[kind]) || (kind === "read" && counts.inhibitor > 0)) {
			throw new BrokenNetInstance("invalid test sequence for " + firing.id);
		}
		counts[kind] += 1;
		return arcId;
	});
}

function checkMovementIds(
	{ activeFirings, lastChange }: FiringHistory,
	authoredTests: ReadonlySet<string> | undefined,
): void {
	const firings = Object.values(activeFirings).concat(lastChange === null ? [] : lastChange.completed);
	const ids = authoredTests ?? new Set(firings.flatMap(checkedTestIds));
	function check({ arcId }: { readonly arcId: string }): void {
		if (ids.has(arcId)) throw new BrokenNetInstance("test arc " + arcId + " cannot move tokens");
	}
	for (const firing of firings) {
		firing.inputs.forEach(check);
		firing.outputs?.forEach(check);
	}
}

function checkInitialCounter({ nextFiringId, initialized, lastChange }: FiringHistory): void {
	if (nextFiringId !== 0 && (!initialized || lastChange?.kind === "init")) {
		throw new BrokenNetInstance("firing counter must be zero at or before initialization");
	}
}

function checkVisibleFirings({ sourceFirings, lastChange }: FiringHistory, visible: number, used: number): void {
	const sources = lastChange?.kind === "external" ? lastChange.completed.length : 0;
	if (sources > sourceFirings || visible - sources > used) {
		throw new BrokenNetInstance("stored counts do not cover the visible source and internal firings");
	}
}

function checkFiringCounter({ nextFiringId, sourceFirings }: FiringHistory, used: number): void {
	if (nextFiringId !== sourceFirings + used) {
		throw new BrokenNetInstance("firing counter does not match source firings and committed starts");
	}
}

function checkActiveOrdinals(
	activeFirings: FiringHistory["activeFirings"],
	nextFiringId: number,
	ordinals: Set<number>,
): void {
	for (const [key, firing] of Object.entries(activeFirings)) {
		if (key !== firing.id) throw new BrokenNetInstance("active firing ID does not match its key");
		recordOrdinal(ordinals, checkedOrdinal(firing.id, nextFiringId, firing.transition));
		checkConsumption(firing);
	}
}

type ChangeEvidence = NonNullable<FiringHistory["lastChange"]>;

function checkChange(
	change: ChangeEvidence,
	active: FiringHistory["activeFirings"],
	counter: number,
	ordinals: Set<number>,
): void {
	if (!matchesChangeKind(change, active) || !latestStarts(change.started, counter)) {
		throw new BrokenNetInstance(`inconsistent firing evidence for ${change.kind} change`);
	}
	for (const firing of change.completed) {
		const ordinal = checkedOrdinal(firing.id, counter, firing.transition);
		if (Object.hasOwn(active, firing.id)) {
			throw new BrokenNetInstance(`completed firing ${firing.id} is still active`);
		}
		recordOrdinal(ordinals, ordinal);
		checkArcs(change.kind, firing);
	}
}

function checkConsumption(firing: FiringEvidence): void {
	if (firing.tests.length > 0 && !firing.inputs.some((input) => input.tokens.length > 0))
		throw new BrokenNetInstance("a firing with tests must consume a token");
}

function checkArcs(kind: ChangeKind, firing: FiringEvidence): void {
	if (kind !== "external") {
		checkConsumption(firing);
		return;
	}
	if (firing.inputs.length > 0 || firing.tests.length > 0) {
		throw new BrokenNetInstance("source firing " + firing.id + " cannot have inputs or tests");
	}
}

function matchesChangeKind(change: ChangeEvidence, active: FiringHistory["activeFirings"]): boolean {
	const { kind, started, completed } = change;
	if (kind === "reserve") return validReservation(change, active);
	if (kind === "external") return validSourceBatch(change);
	return started.length === 0 && completed.length === (kind === "complete" ? 1 : 0);
}

function latestStarts(started: readonly string[], counter: number): boolean {
	const previous = counter - started.length;
	return started.every((id, index) => id.endsWith(`/${String(previous + index + 1)}`));
}

function validReservation({ started, completed }: ChangeEvidence, active: FiringHistory["activeFirings"]): boolean {
	return completed.length === 0 && started.length > 0 && started.every((id) => Object.hasOwn(active, id));
}

function validSourceBatch({ started, completed }: ChangeEvidence): boolean {
	return (
		started.length > 0 &&
		completed.length === started.length &&
		completed.every(({ id }, index) => id === started[index])
	);
}

function validOrdinal(ordinal: number, counter: number): boolean {
	return Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= counter;
}

function recordOrdinal(ordinals: Set<number>, ordinal: number): void {
	if (ordinals.has(ordinal)) throw new BrokenNetInstance(`firing number ${String(ordinal)} is used more than once`);
	ordinals.add(ordinal);
}

function checkedOrdinal(id: string, counter: number, transition: string): number {
	const split = id.lastIndexOf("/");
	const ordinal = Number(id.slice(split + 1));
	if (id !== `${transition}/${String(ordinal)}` || !validOrdinal(ordinal, counter)) {
		throw new BrokenNetInstance(`firing ID ${id} is inconsistent with the firing counter`);
	}
	return ordinal;
}

/** Detaches a snapshot after the caller checks the stored record. */
export function readNetInstanceSnapshot(
	stored: Readonly<NetInstanceRecord>,
	fallbackBudget: StartBudget,
): NetInstanceSnapshot {
	return {
		net: stored.net,
		graphVersion: stored.graphVersion,
		initialized: stored.initialized,
		marking: markingOf(stored.marking),
		enabled: enabledOf(stored.enabled),
		activeFirings: activeFiringsOf(stored.activeFirings),
		budget: checkedStoredBudget(stored.initialized, stored.budget, fallbackBudget),
		lastChange: stored.lastChange === null ? null : changeOf(stored.lastChange),
	};
}

/** Replays marking journal operations onto a Durable draft's marking in place. */
export function replayMarkingJournal(marking: StoredMarking, journal: readonly MarkingJournalOp[]): void {
	for (const op of journal) {
		replayOp(marking, op);
	}
}

function replayOp(marking: StoredMarking, op: MarkingJournalOp): void {
	switch (op.kind) {
		case "drop":
			Reflect.deleteProperty(marking, op.place);
			break;
		case "remove":
			marking[op.place]?.splice(op.index, 1);
			break;
		case "append":
			appendStored(marking, op.place, op.tokens);
			break;
		// Stryker disable next-line ConditionalExpression: The journal union is exhaustive; this branch only checks its type.
		default:
			op satisfies never;
	}
}

/** Converts a dense array of strict JSON tokens, rejecting sparse holes recursively. */
export function jsonDenseArray(tokens: readonly Token[]): JsonValue[] {
	const stored: JsonValue[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		if (!Object.hasOwn(tokens, i)) {
			throw new RangeError("sparse arrays are not valid JSON");
		}
		const item = tokens[i];
		if (item === undefined) {
			throw new RangeError("undefined is not valid JSON");
		}
		stored.push(json(item));
	}
	return stored;
}

function appendStored(marking: StoredMarking, place: string, tokens: readonly Token[]): void {
	const stored = jsonDenseArray(tokens);
	if (Object.hasOwn(marking, place)) {
		const bucket = marking[place];
		if (bucket !== undefined) {
			for (const item of stored) {
				bucket.push(item);
			}
		}
	} else {
		marking[place] = stored;
	}
}

/** Converts a strict JSON `Token` to mutable JSON suitable for Durable drafts, rejecting non-JSON objects/values. */
function finiteNumber(value: number): number {
	if (!Number.isFinite(value)) {
		throw new RangeError(`non-finite number ${String(value)} is not valid JSON`);
	}
	return Object.is(value, -0) ? 0 : value;
}

function jsonPrimitive(token: unknown): JsonValue | undefined {
	if (token === null || typeof token === "boolean" || typeof token === "string") {
		return token;
	}
	return typeof token === "number" ? finiteNumber(token) : undefined;
}

export function json(token: Token): JsonValue {
	const primitive = jsonPrimitive(token);
	if (primitive !== undefined) {
		return primitive;
	}
	if (isTokenArray(token)) {
		return jsonDenseArray(token);
	}
	if (isPlainTokenRecord(token)) {
		return jsonObject(token);
	}
	throw new RangeError("token must be a valid plain JSON value");
}

function isTokenArray(token: Token): token is readonly Token[] {
	return Array.isArray(token);
}

function isPlainTokenRecord(token: unknown): token is Readonly<Record<string, Token>> {
	if (typeof token !== "object" || token === null || Array.isArray(token)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(token);
	return proto === Object.prototype || proto === null;
}

/** Converts a record of tokens to a plain JSON object suitable for Durable drafts. */
export function jsonObject(recordValue: Readonly<Record<string, Token>>): Record<string, JsonValue> {
	return Object.fromEntries(Object.entries(recordValue).map(([key, value]) => [key, json(value)]));
}

/** Encodes `ArcMovement[]` for Durable storage. */
export function storeMovements(movements: readonly ArcMovement[]): StoredArcMovement[] {
	return movements.map(({ arcId, place, tokens }) => ({ arcId, place, tokens: tokens.map(json) }));
}

/** Encodes `TestEvidence[]` for Durable storage. */
export function storeTests(tests: readonly TestEvidence[]): StoredTestEvidence[] {
	return tests.map(({ arcId, kind, place, tokens }) => ({ arcId, kind, place, tokens: tokens.map(json) }));
}

/** Encodes `EnabledSnapshot` for Durable storage. */
export function storeEnabled(snapshot: EnabledSnapshot): StoredEnabled {
	if (snapshot.kind === "error") {
		return { kind: "error", message: snapshot.message };
	}
	return {
		kind: "ok",
		elements: snapshot.elements.map(({ transition, binding }) => ({
			transition,
			binding: jsonObject(binding),
		})),
	};
}

/** Encodes a `CompletedFiring` for Durable storage. */
export function storeCompleted(firing: CompletedFiring): StoredCompletedFiring {
	return {
		id: firing.id,
		transition: firing.transition,
		binding: jsonObject(firing.binding),
		startedAt: firing.startedAt,
		completedAt: firing.completedAt,
		inputs: storeMovements(firing.inputs),
		tests: storeTests(firing.tests),
		variant: firing.variant,
		value: json(firing.value),
		outputs: storeMovements(firing.outputs),
	};
}

/** Copies a stored marking to a readonly `Marking`, rejecting malformed non-object/non-array containers. */
export function markingOf(stored: Readonly<StoredMarking>): Marking {
	if (!isPlainTokenRecord(stored)) {
		throw new BrokenNetInstance("stored marking must be a plain object");
	}
	const result: Record<string, readonly Token[]> = {};
	for (const [place, tokens] of Object.entries(stored)) {
		if (!Array.isArray(tokens)) {
			throw new BrokenNetInstance(`stored marking for place ${place} must be an array`);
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

function enabledOf(stored: Readonly<StoredEnabled>): EnabledSnapshot {
	if (stored.kind === "error") {
		return { kind: "error", message: stored.message };
	}
	return {
		kind: "ok",
		elements: stored.elements.map(
			({ transition, binding }): BindingElement => ({
				transition: transitionId(transition),
				binding: jsonObject(binding),
			}),
		),
	};
}

function activeFiringsOf(
	stored: Readonly<Record<string, Readonly<StoredActiveFiring>>>,
): Readonly<Record<string, ActiveFiring>> {
	return Object.fromEntries(Object.entries(stored).map(([id, firing]) => [id, activeFiringOf(firing)]));
}

function activeFiringOf(firing: Readonly<StoredActiveFiring>): ActiveFiring {
	return {
		id: firing.id,
		transition: transitionId(firing.transition),
		binding: jsonObject(firing.binding),
		startedAt: firing.startedAt,
		inputs: firing.inputs.map(movementOf),
		tests: firing.tests.map(testOf),
		coordinatorTaskId: firing.coordinatorTaskId,
	};
}

function changeOf(stored: Readonly<StoredChange>): LastChange {
	return {
		kind: stored.kind,
		at: stored.at,
		started: [...stored.started],
		completed: stored.completed.map(completedOf),
	};
}

function completedOf(firing: Readonly<StoredCompletedFiring>): CompletedFiring {
	return {
		id: firing.id,
		transition: transitionId(firing.transition),
		binding: jsonObject(firing.binding),
		startedAt: firing.startedAt,
		completedAt: firing.completedAt,
		inputs: firing.inputs.map(movementOf),
		tests: firing.tests.map(testOf),
		variant: firing.variant,
		value: json(firing.value),
		outputs: firing.outputs.map(movementOf),
	};
}

function movementOf(movement: Readonly<StoredArcMovement>): ArcMovement {
	return { arcId: movement.arcId, place: placeId(movement.place), tokens: movement.tokens.map(json) };
}

function testOf(test: Readonly<StoredTestEvidence>): TestEvidence {
	return { arcId: test.arcId, kind: test.kind, place: test.place, tokens: test.tokens.map(json) };
}

function parseToken(value: unknown): Token {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return value;
	}
	if (typeof value === "number") {
		return parseFiniteNumber(value);
	}
	return parseCompositeToken(value);
}

function parseFiniteNumber(value: number): number {
	if (!Number.isFinite(value)) {
		throw new BrokenNetInstance("stored token contains a non-finite number");
	}
	return value;
}

function parseCompositeToken(value: unknown): Token {
	if (Array.isArray(value)) {
		return parseTokens(value);
	}
	if (isPlainTokenRecord(value)) {
		return parseRecord(value);
	}
	throw new BrokenNetInstance("stored token is not a JSON value");
}

function parseRecord(raw: Readonly<Record<string, unknown>>): Record<string, Token> {
	return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, parseToken(value)]));
}

export function parseTokens(raw: readonly unknown[]): readonly Token[] {
	const tokens: Token[] = [];
	for (let index = 0; index < raw.length; index++) {
		if (!Object.hasOwn(raw, index)) throw new BrokenNetInstance("stored token list is sparse");
		tokens.push(parseToken(raw[index]));
	}
	return tokens;
}

function parseMarking(raw: Readonly<Record<string, readonly unknown[]>>): Marking {
	if (!isPlainTokenRecord(raw)) throw new BrokenNetInstance("stored marking must be a plain object");
	return Object.fromEntries(Object.entries(raw).map(([place, tokens]) => [placeId(place), parseTokens(tokens)]));
}

function parseEnabled(
	raw:
		| {
				readonly kind: "ok";
				readonly elements: readonly {
					readonly transition: string;
					readonly binding: Readonly<Record<string, unknown>>;
				}[];
		  }
		| { readonly kind: "error"; readonly message: string },
): EnabledSnapshot {
	if (raw.kind === "error") {
		return { kind: "error", message: raw.message };
	}
	return {
		kind: "ok",
		elements: raw.elements.map(({ transition, binding }) => ({
			transition: transitionId(transition),
			binding: parseRecord(binding),
		})),
	};
}

function parseMovements(
	list: readonly { readonly arcId: string; readonly place: string; readonly tokens: readonly unknown[] }[],
): readonly ArcMovement[] {
	return list.map(({ arcId, place, tokens }) => ({ arcId, place: placeId(place), tokens: parseTokens(tokens) }));
}

function parseTests(
	list: readonly {
		readonly arcId: string;
		readonly kind: "read" | "inhibitor";
		readonly place: string;
		readonly tokens: readonly unknown[];
	}[],
): readonly TestEvidence[] {
	return list.map(({ arcId, kind, place, tokens }) => ({ arcId, kind, place, tokens: parseTokens(tokens) }));
}

function parseActiveMap(
	raw: Readonly<
		Record<
			string,
			{
				readonly id: string;
				readonly transition: string;
				readonly binding: Readonly<Record<string, unknown>>;
				readonly startedAt: number;
				readonly inputs: readonly {
					readonly arcId: string;
					readonly place: string;
					readonly tokens: readonly unknown[];
				}[];
				readonly tests: readonly {
					readonly arcId: string;
					readonly kind: "read" | "inhibitor";
					readonly place: string;
					readonly tokens: readonly unknown[];
				}[];
				readonly coordinatorTaskId: number;
			}
		>
	>,
): Readonly<Record<string, ActiveFiring>> {
	return Object.fromEntries(
		Object.entries(raw).map(([id, firing]) => [
			id,
			{
				id: firing.id,
				transition: transitionId(firing.transition),
				binding: parseRecord(firing.binding),
				startedAt: firing.startedAt,
				inputs: parseMovements(firing.inputs),
				tests: parseTests(firing.tests),
				coordinatorTaskId: firing.coordinatorTaskId,
			},
		]),
	);
}

function parseChange(raw: {
	readonly kind: ChangeKind;
	readonly at: number;
	readonly started: readonly string[];
	readonly completed: readonly {
		readonly id: string;
		readonly transition: string;
		readonly binding: Readonly<Record<string, unknown>>;
		readonly startedAt: number;
		readonly completedAt: number;
		readonly inputs: readonly {
			readonly arcId: string;
			readonly place: string;
			readonly tokens: readonly unknown[];
		}[];
		readonly tests: readonly {
			readonly arcId: string;
			readonly kind: "read" | "inhibitor";
			readonly place: string;
			readonly tokens: readonly unknown[];
		}[];
		readonly variant: string;
		readonly value: unknown;
		readonly outputs: readonly {
			readonly arcId: string;
			readonly place: string;
			readonly tokens: readonly unknown[];
		}[];
	}[];
}): LastChange {
	return {
		kind: raw.kind,
		at: raw.at,
		started: [...raw.started],
		completed: raw.completed.map((firing) => ({
			id: firing.id,
			transition: transitionId(firing.transition),
			binding: parseRecord(firing.binding),
			startedAt: firing.startedAt,
			completedAt: firing.completedAt,
			inputs: parseMovements(firing.inputs),
			tests: parseTests(firing.tests),
			variant: firing.variant,
			value: parseToken(firing.value),
			outputs: parseMovements(firing.outputs),
		})),
	};
}
