import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationId, Harness, JsonObject, SignalToken, TaskId, Tx } from "@earendil-works/pi-durable";
import { defineSignal } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { compile, obj, opt, str, unsafe } from "@earendil-works/pi-schema";
import type { Token } from "@petrus/petri-net";
import type { HandlerTransition } from "@petrus/runtime";
import type { ArtifactId } from "./artifacts.ts";
import { artifactId } from "./artifacts.ts";
import type { OperationId, PendingOp } from "./pending-ops.ts";
import { checkPendingEntries, checkPendingWorker, PendingOpsDoc } from "./pending-ops.ts";
import { cloneJsonIterative, jsonValueSchema, lookupHostValidator } from "./variants.ts";

/** External agent outcome delivered to settle an `agent` transition. */
export type AgentResult = {
	readonly variant: string;
	readonly value?: Token;
	readonly artifactId?: ArtifactId;
	readonly summary?: string;
};

/** Validated signal payload carried by `AgentSettled`. */
export type AgentSettledPayload = {
	readonly variant: string;
	readonly value: JsonValue;
	readonly artifactId?: ArtifactId;
	readonly summary?: string;
};

/** Human operator decision delivered to settle a `human` transition. */
export type HumanDecision = {
	readonly variant: string;
	readonly value?: Token;
	readonly note?: string;
	readonly actor?: string;
};

/** Validated signal payload carried by `HumanDecided`. */
export type HumanDecidedPayload = {
	readonly variant: string;
	readonly value: JsonValue;
	readonly note?: string;
	readonly actor?: string;
};

/** Optional delivery validation context (e.g. a `HandlerTransition` for custom non-UNIT variant colour checks). */
export type DeliverOptions = {
	readonly transition?: HandlerTransition;
};

/** Minimal Harness surface required to atomically resolve pending operations, deliver signals, and resume scheduling. */
export type DriverSignalHost = Pick<Harness, "commit" | "snapshot" | "resume" | "getTask">;

/** Typed delivery status returned by `deliverAgentResult` and `deliverHumanDecision`. */
export type SignalDelivery =
	| { readonly accepted: true; readonly status: "delivered" }
	| { readonly accepted: false; readonly status: "duplicate" | "closed" | "not_found" | "invalid" };

const artifactIdSchema: Schema<ArtifactId> = unsafe<ArtifactId>(str({ minLength: 1 }));

/** Closed pi-schema for `AgentSettled` signal payloads. */
export const agentSettledSchema: Schema<AgentSettledPayload> = obj({
	variant: str({ minLength: 1 }),
	value: jsonValueSchema,
	artifactId: opt(artifactIdSchema),
	summary: opt(str()),
});

/** Closed pi-schema for `HumanDecided` signal payloads. */
export const humanDecidedSchema: Schema<HumanDecidedPayload> = obj({
	variant: str({ minLength: 1 }),
	value: jsonValueSchema,
	note: opt(str()),
	actor: opt(str()),
});

const agentInputSchema = obj({
	variant: str({ minLength: 1 }),
	value: opt(jsonValueSchema),
	artifactId: opt(str({ minLength: 1 })),
	summary: opt(str()),
});

const humanInputSchema = obj({
	variant: str({ minLength: 1 }),
	value: opt(jsonValueSchema),
	note: opt(str()),
	actor: opt(str()),
});

const validateAgentInput = compile(agentInputSchema);
const validateHumanInput = compile(humanInputSchema);
const validateAgentPayload = compile(agentSettledSchema);
const validateHumanPayload = compile(humanDecidedSchema);

/** Durable signal token used by the built-in `agent` driver, keyed by `operationId`. */
export const AgentSettled: SignalToken<AgentSettledPayload> = defineSignal({
	name: "petrus.agent-settled",
	version: 1,
	schema: agentSettledSchema,
});

/** Durable signal token used by the built-in `human` driver, keyed by `operationId`. */
export const HumanDecided: SignalToken<HumanDecidedPayload> = defineSignal({
	name: "petrus.human-decided",
	version: 1,
	schema: humanDecidedSchema,
});

/** Validates an `AgentSettledPayload` read from a signal memo. */
export function parseAgentSettledPayload(value: unknown): AgentSettledPayload {
	const safe = value === undefined ? { ok: false as const, reason: "missing" } : cloneJsonIterative(value);
	if (!safe.ok) {
		throw new TypeError("invalid AgentSettled signal payload");
	}
	const parsed = validateAgentPayload.validate(safe.value);
	if (!parsed.ok) {
		throw new TypeError("invalid AgentSettled signal payload");
	}
	return parsed.value;
}

/** Validates a `HumanDecidedPayload` read from a signal memo. */
export function parseHumanDecidedPayload(value: unknown): HumanDecidedPayload {
	const safe = value === undefined ? { ok: false as const, reason: "missing" } : cloneJsonIterative(value);
	if (!safe.ok) {
		throw new TypeError("invalid HumanDecided signal payload");
	}
	const parsed = validateHumanPayload.validate(safe.value);
	if (!parsed.ok) {
		throw new TypeError("invalid HumanDecided signal payload");
	}
	return parsed.value;
}

function snapshotSignalInput(raw: unknown): unknown {
	if (raw === undefined) {
		return undefined;
	}
	const cloned = cloneJsonIterative(raw);
	return cloned.ok ? cloned.value : null;
}

/** Validate a pending agent result and signal its worker in the same commit. */
export function deliverAgentResult(
	harness: DriverSignalHost,
	conversationId: ConversationId,
	operationId: OperationId,
	result: AgentResult,
	context: Context,
	options?: DeliverOptions,
): Promise<SignalDelivery> {
	const detached = snapshotSignalInput(result);
	return deliverSignalAtomic(
		harness,
		conversationId,
		operationId,
		AgentSettled,
		(op, taskKind) => buildAgentPayload(harness, op, taskKind, detached, options?.transition),
		context,
	);
}

/**
 * Atomically resolves `operationId -> taskId` from `PendingOpsDoc`, reconciles terminal/faulted tasks,
 * validates `decision`, delivers `HumanDecided`, and records `delivered: true` in one Session commit.
 */
export function deliverHumanDecision(
	harness: DriverSignalHost,
	conversationId: ConversationId,
	operationId: OperationId,
	decision: HumanDecision,
	context: Context,
	options?: DeliverOptions,
): Promise<SignalDelivery> {
	const detached = snapshotSignalInput(decision);
	return deliverSignalAtomic(
		harness,
		conversationId,
		operationId,
		HumanDecided,
		(op, taskKind) => buildHumanPayload(harness, op, taskKind, detached, options?.transition),
		context,
	);
}

async function deliverSignalAtomic<TPayload>(
	harness: DriverSignalHost,
	conversationId: ConversationId,
	operationId: string,
	token: SignalToken<TPayload>,
	buildPayload: (op: Readonly<PendingOp>, taskKind: string) => TPayload | undefined,
	context: Context,
): Promise<SignalDelivery> {
	const existing = await harness.snapshot(PendingOpsDoc, conversationId, context);
	if (existing === undefined) {
		return { accepted: false, status: "not_found" };
	}
	const delivery = await harness.commit(
		(tx) => deliverInTx(tx, conversationId, operationId, token, buildPayload),
		context,
	);
	if (delivery.accepted) {
		harness.resume();
	}
	return delivery;
}

/** Signal a Pi submission result on the same transaction line as its bridge task. */
export function signalAgentInTx(
	tx: Tx,
	harness: Harness,
	conversationId: ConversationId,
	operationId: string,
	payload: AgentSettledPayload,
): Promise<SignalDelivery> {
	const detached = parseAgentSettledPayload(payload);
	return deliverInTx(tx, conversationId, operationId, AgentSettled, (op, kind) => {
		if (op.delivered === true) return undefined;
		return buildAgentPayload(harness, op, kind, detached, undefined);
	});
}

async function deliverInTx<TPayload>(
	tx: Tx,
	conversationId: ConversationId,
	operationId: string,
	token: SignalToken<TPayload>,
	buildPayload: (op: Readonly<PendingOp>, taskKind: string) => TPayload | undefined,
): Promise<SignalDelivery> {
	const draft = await tx.doc(PendingOpsDoc, conversationId);
	checkPendingEntries(draft, conversationId);
	const op = Object.hasOwn(draft.ops, operationId) ? draft.ops[operationId] : undefined;
	if (op === undefined) {
		return { accepted: false, status: Object.hasOwn(draft.settled, operationId) ? "closed" : "not_found" };
	}
	const taskKind = await activeTaskKindOrReconcile(tx, draft, operationId, op);
	if (taskKind === undefined) {
		return { accepted: false, status: "closed" };
	}
	return signalActiveOp(tx, op, taskKind, operationId, token, buildPayload);
}

async function activeTaskKindOrReconcile(
	tx: Tx,
	draft: { ops: Record<string, PendingOp>; settled: Record<string, number> },
	operationId: string,
	op: PendingOp,
): Promise<string | undefined> {
	const task = await tx.task(op.taskId);
	if (task !== undefined) checkPendingWorker(op, task);
	if (task === undefined || isEndedStatus(task.state.status)) {
		Reflect.deleteProperty(draft.ops, operationId);
		draft.settled[operationId] = settledTimeOf(task, op.createdAt);
		return undefined;
	}
	return (await isTaskOrOwnerBlocked(tx, task, op)) ? undefined : task.kind;
}

/** Internal: non-undefined task record returned by `tx.task(...)`. */
export type LiveTask = NonNullable<Awaited<ReturnType<Tx["task"]>>>;

/** Internal: returns whether a durable signal memo (`pi.signal.<name>/<key>`) is already stored on `task`. */
export function hasSignalMemo<T>(task: Pick<LiveTask, "memos">, token: SignalToken<T>, key: string): boolean {
	return task.memos !== undefined && Object.hasOwn(task.memos, `pi.signal.${token.name}/${key}`);
}

async function isTaskOrOwnerBlocked(tx: Tx, task: LiveTask, op: PendingOp): Promise<boolean> {
	if (task.abortRequested || op.dispatchFailed === true) {
		return true;
	}
	return isOwnerClosed(tx, task);
}

/** Internal: walks a task's ownership chain (tasks and task-owned conversations up to any background boundary). */
export async function isOwnerClosed(tx: Tx, startTask: LiveTask): Promise<boolean> {
	let current: LiveTask = startTask;
	const seen = new Set<TaskId>([startTask.id]);
	for (
		let ownerId = await nextOwnerTaskId(tx, current);
		ownerId !== undefined;
		ownerId = await nextOwnerTaskId(tx, current)
	) {
		if (seen.has(ownerId)) {
			return false;
		}
		seen.add(ownerId);
		const owner = await tx.task(ownerId);
		if (owner === undefined || hasCancellationIntent(owner)) {
			return true;
		}
		current = owner;
	}
	return false;
}

async function nextOwnerTaskId(tx: Tx, task: LiveTask): Promise<TaskId | undefined> {
	if (task.background) {
		return undefined;
	}
	return task.owner ?? (await conversationOwnerTaskId(tx, task.conversationId));
}

async function conversationOwnerTaskId(tx: Tx, conversationId: ConversationId): Promise<TaskId | undefined> {
	const conv = await tx.conversation(conversationId);
	return conv?.owner?.taskId;
}

/** Matches Pi Durable `scheduler.js` `cancellationIntent`: terminal owners do not propagate cancellation. */
function hasCancellationIntent(owner: LiveTask): boolean {
	if (owner.state.status === "terminal") {
		return false;
	}
	return owner.abortRequested || (owner.state.status === "completing" && owner.state.outcome.status !== "completed");
}

function settledTimeOf(task: Awaited<ReturnType<Tx["task"]>>, fallback: number): number {
	return task?.endedAt ?? fallback;
}

function isEndedStatus(status: string): boolean {
	return status === "terminal" || status === "completing";
}

async function signalActiveOp<TPayload>(
	tx: Tx,
	op: PendingOp & { delivered?: boolean },
	taskKind: string,
	operationId: string,
	token: SignalToken<TPayload>,
	buildPayload: (op: Readonly<PendingOp>, taskKind: string) => TPayload | undefined,
): Promise<SignalDelivery> {
	const payload = buildPayload(op, taskKind);
	if (payload === undefined) {
		return { accepted: false, status: "invalid" };
	}
	const status = await tx.signal(op.taskId, token, operationId, payload);
	if (status === "delivered") {
		op.delivered = true;
		return { accepted: true, status: "delivered" };
	}
	return { accepted: false, status };
}

function safeCloneSignalInput(
	op: Readonly<PendingOp>,
	expectedKind: "agent" | "human",
	raw: unknown,
): JsonValue | undefined {
	if (op.kind !== expectedKind || raw === undefined) {
		return undefined;
	}
	const safe = cloneJsonIterative(raw);
	return safe.ok ? safe.value : undefined;
}

function buildAgentPayload(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	raw: unknown,
	transition: HandlerTransition | undefined,
): AgentSettledPayload | undefined {
	const safe = safeCloneSignalInput(op, "agent", raw);
	if (safe === undefined) {
		return undefined;
	}
	const parsed = validateAgentInput.validate(safe);
	if (!parsed.ok || !op.allowedVariants.includes(parsed.value.variant)) {
		return undefined;
	}
	return assembleAgentPayload(host, op, taskKind, parsed.value, transition);
}

function validateSignalBase(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	input: { readonly variant: string; readonly value?: JsonValue },
	transition: HandlerTransition | undefined,
): { readonly variant: string; readonly value: JsonValue } | undefined {
	const value = input.value === undefined ? null : input.value;
	return valueAllowedForVariant(host, op, taskKind, input.variant, value, transition)
		? { variant: input.variant, value }
		: undefined;
}

function assembleAgentPayload(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	input: {
		readonly variant: string;
		readonly value?: JsonValue;
		readonly artifactId?: string;
		readonly summary?: string;
	},
	transition: HandlerTransition | undefined,
): AgentSettledPayload | undefined {
	const base = validateSignalBase(host, op, taskKind, input, transition);
	if (base === undefined) {
		return undefined;
	}
	return {
		...base,
		...(input.artifactId !== undefined ? { artifactId: artifactId(input.artifactId) } : {}),
		...(input.summary !== undefined ? { summary: input.summary } : {}),
	};
}

function buildHumanPayload(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	raw: unknown,
	transition: HandlerTransition | undefined,
): HumanDecidedPayload | undefined {
	const safe = safeCloneSignalInput(op, "human", raw);
	if (safe === undefined) {
		return undefined;
	}
	const parsed = validateHumanInput.validate(safe);
	if (!parsed.ok || !op.allowedVariants.includes(parsed.value.variant)) {
		return undefined;
	}
	return assembleHumanPayload(host, op, taskKind, parsed.value, transition);
}

function assembleHumanPayload(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	input: {
		readonly variant: string;
		readonly value?: JsonValue;
		readonly note?: string;
		readonly actor?: string;
	},
	transition: HandlerTransition | undefined,
): HumanDecidedPayload | undefined {
	const base = validateSignalBase(host, op, taskKind, input, transition);
	if (base === undefined) {
		return undefined;
	}
	return {
		...base,
		...(input.note !== undefined ? { note: input.note } : {}),
		...(input.actor !== undefined ? { actor: input.actor } : {}),
	};
}

function valueAllowedForVariant(
	host: object,
	op: Readonly<PendingOp>,
	taskKind: string,
	variant: string,
	value: JsonValue,
	transition: HandlerTransition | undefined,
): boolean {
	if (!persistedConstraintsAllowValue(op, variant, value)) {
		return false;
	}
	const attached = lookupHostValidator(host, taskKind);
	if (attached !== undefined) {
		return attachedTransitionAllowsValue(op, attached, variant, value, transition);
	}
	return unattachedValueAllowed(op, variant, value, transition);
}

function attachedTransitionAllowsValue(
	op: Readonly<PendingOp>,
	attached: HandlerTransition,
	variant: string,
	value: JsonValue,
	transition: HandlerTransition | undefined,
): boolean {
	if (!transitionMatchesPendingOp(op, attached) || !transitionAcceptsValue(attached, variant, value)) {
		return false;
	}
	return (
		transition === undefined ||
		(transitionMatchesPendingOp(op, transition) && transitionAcceptsValue(transition, variant, value))
	);
}

function unattachedValueAllowed(
	op: Readonly<PendingOp>,
	variant: string,
	value: JsonValue,
	transition: HandlerTransition | undefined,
): boolean {
	if (transition !== undefined) {
		return transitionMatchesPendingOp(op, transition) && transitionAcceptsValue(transition, variant, value);
	}
	return coldValueAllowed(op, variant, value);
}

function persistedConstraintsAllowValue(op: Readonly<PendingOp>, variant: string, value: JsonValue): boolean {
	if (value === null && op.nullAcceptedVariants !== undefined && !op.nullAcceptedVariants.includes(variant)) {
		return false;
	}
	const schema = persistedSchemaForVariant(op, variant);
	return schema === undefined || compileVariantSchema(schema).validate(value).ok;
}

function coldValueAllowed(op: Readonly<PendingOp>, variant: string, value: JsonValue): boolean {
	if (value === null && op.nullAcceptedVariants !== undefined) {
		return op.nullAcceptedVariants.includes(variant);
	}
	return persistedSchemaForVariant(op, variant) !== undefined;
}

function persistedSchemaForVariant(op: Readonly<PendingOp>, variant: string): JsonObject | undefined {
	const schemas = op.variantSchemas;
	return schemas !== undefined && Object.hasOwn(schemas, variant) ? schemas[variant] : undefined;
}

const variantSchemaCache = new Map<string, ReturnType<typeof compile>>();

function compileVariantSchema(schema: JsonObject): ReturnType<typeof compile> {
	const key = JSON.stringify(schema);
	const cached = variantSchemaCache.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const detached: JsonObject = Object.fromEntries(
		Object.entries(schema).map(([prop, value]) => [prop, copyJson(value)]),
	);
	const compiled = compile(detached);
	variantSchemaCache.set(key, compiled);
	return compiled;
}

function transitionMatchesPendingOp(op: Readonly<PendingOp>, transition: HandlerTransition): boolean {
	if (transition.id !== op.transition) {
		return false;
	}
	return op.allowedVariants.every((name) => variantMatchesPendingOp(op, transition, name));
}

function variantMatchesPendingOp(op: Readonly<PendingOp>, transition: HandlerTransition, name: string): boolean {
	const declared = Object.hasOwn(transition.variants, name) ? transition.variants[name] : undefined;
	if (declared === undefined) {
		return false;
	}
	if (
		op.nullAcceptedVariants !== undefined &&
		declared.value.contains(null) !== op.nullAcceptedVariants.includes(name)
	) {
		return false;
	}
	return colourNameMatches(op.variantColourNames, name, declared.value.name);
}

function colourNameMatches(
	names: Readonly<Record<string, string>> | undefined,
	variant: string,
	actualName: string,
): boolean {
	return names === undefined || !Object.hasOwn(names, variant) || names[variant] === actualName;
}

function transitionAcceptsValue(transition: HandlerTransition, variant: string, value: JsonValue): boolean {
	return Object.hasOwn(transition.variants, variant) && transition.variants[variant]?.value.contains(value) === true;
}
