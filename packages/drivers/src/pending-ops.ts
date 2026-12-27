import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationDocToken, ConversationId, Harness, JsonObject, TaskId, Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import { arr, bool, compile, int, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { BrokenNetInstance } from "@petrus/runtime";
import type { TransitionId } from "@petrus/petri-net";
import type { ArtifactId } from "./artifacts.ts";

/** An operation identifier for one handler transition firing. The brand stops an external conversation id from being used as an operation id. */
export type OperationId = string & { readonly __brand: "OperationId" };

/** An external agent conversation identifier. The brand stops an operation id or plain string from being used as an external conversation id. */
export type ExternalConversationId = string & { readonly __brand: "ExternalConversationId" };

/** Brands an operation id. Every `OperationId` comes from here. */
export function operationId(id: string): OperationId {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- brand constructor: the only place that creates an OperationId
	return id as OperationId;
}

/** Brands an external agent conversation id. Every `ExternalConversationId` comes from here. */
export function externalConversationId(id: string): ExternalConversationId {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- brand constructor: the only place that creates an ExternalConversationId
	return id as ExternalConversationId;
}

/** One typed decision choice presented to a human operator. */
export type DecisionOption = {
	readonly variant: string;
	readonly label: string;
	readonly description?: string;
};

/** One active signal-based operation waiting on an external agent or human decision. */
export type PendingOp = {
	readonly operationId: OperationId;
	readonly taskId: TaskId;
	readonly instanceId: ConversationId;
	readonly transition: TransitionId;
	readonly kind: string;
	readonly prompt?: string;
	readonly options?: readonly DecisionOption[];
	readonly allowedVariants: readonly string[];
	/** Subset of `allowedVariants` whose colour set accepts `null` (`declared.value.contains(null)`). */
	readonly nullAcceptedVariants?: readonly string[];
	/** Colour-set name persisted per allowed variant (`declared.value.name`) to guard against mismatched transitions. */
	readonly variantColourNames?: Readonly<Record<string, string>>;
	/** Optional exact JSON-schema constraints per variant for cold delivery validation without `options.transition`. */
	readonly variantSchemas?: Readonly<Record<string, Readonly<JsonObject>>>;
	/** Persisted transition binding enabling cold-restart matching (e.g. `scriptedAgentPort.settlePending`). */
	readonly binding?: Readonly<JsonObject>;
	/** Set atomically in the delivery commit when a valid external signal is durably accepted. */
	readonly delivered?: boolean;
	/** Set atomically when external agent dispatch succeeds so restarts do not re-dispatch. */
	readonly dispatched?: boolean;
	/** Set atomically when external dispatch fails so late deliveries return `"closed"`. */
	readonly dispatchFailed?: boolean;
	readonly conversationId?: ExternalConversationId;
	/** Configured target conversation ID for `send` operations; untouched by `updatePendingOpConversation`. */
	readonly targetConversationId?: ExternalConversationId;
	readonly profile?: string;
	readonly createdAt: number;
	readonly deadlineAt?: number;
};

/** Durable audit metadata persisted when a signal operation settles (e.g. human note/actor or agent summary). */
export type SettledOperationMeta = {
	readonly settledAt: number;
	readonly variant?: string;
	readonly note?: string;
	readonly actor?: string;
	readonly summary?: string;
	readonly artifactId?: ArtifactId;
};

type StoredPendingOp = Omit<
	PendingOp,
	"options" | "allowedVariants" | "nullAcceptedVariants" | "variantColourNames"
> & {
	readonly options?: DecisionOption[];
	readonly workerKind?: string;
	readonly allowedVariants: string[];
	readonly nullAcceptedVariants?: string[];
	readonly variantColourNames?: Record<string, string>;
};

/** Conversation-scoped index of unsettled signal operations and settled timestamps. */
export type PendingOpsState = {
	readonly ops: Readonly<
		Record<
			string,
			Omit<PendingOp, "options" | "allowedVariants" | "nullAcceptedVariants" | "variantColourNames"> & {
				readonly options?: DecisionOption[];
				readonly allowedVariants: string[];
				readonly nullAcceptedVariants?: string[];
				readonly variantColourNames?: Record<string, string>;
			}
		>
	>;
	readonly settled: Readonly<Record<string, number>>;
	/** Durable audit trail of settled operation metadata keyed by `operationId`. */
	readonly settledMeta?: Readonly<Record<string, SettledOperationMeta>>;
};

const pendingEntries = compile(
	map(
		obj({
			operationId: str({ minLength: 1 }),
			workerKind: opt(str({ minLength: 1 })),
			taskId: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
			instanceId: int(),
			transition: str(),
			kind: str(),
			prompt: opt(str()),
			options: opt(arr(obj({ variant: str(), label: str(), description: opt(str()) }))),
			allowedVariants: arr(str()),
			nullAcceptedVariants: opt(arr(str())),
			variantColourNames: opt(map(str())),
			variantSchemas: opt(map(map(unknown()))),
			binding: opt(map(unknown())),
			delivered: opt(bool()),
			dispatched: opt(bool()),
			dispatchFailed: opt(bool()),
			conversationId: opt(str()),
			targetConversationId: opt(str()),
			profile: opt(str()),
			createdAt: num(),
			deadlineAt: opt(num()),
		}),
	),
);

export function checkPendingEntries(state: PendingOpsState, conversationId: ConversationId): void {
	if (!pendingEntries.check(state.ops)) {
		throw new BrokenNetInstance("invalid stored pending operations");
	}
	for (const [key, op] of Object.entries(state.ops)) {
		if (op.instanceId !== conversationId || op.operationId !== key) {
			throw new BrokenNetInstance("stored pending operation does not match its instance or key");
		}
	}
}

/** Reader surface used to inspect active pending operations while reconciling terminal/faulted tasks. */
export type PendingOpsReader = Pick<Harness, "snapshot" | "getTask">;

/**
 * Durable conversation document indexing active signal-based operations by `operationId`.
 * Signal drivers write entries before or atomically with sleeping, and remove them while
 * recording `settled[operationId]` in the terminal or abort commit.
 */
export const PendingOpsDoc: ConversationDocToken<PendingOpsState> = defineDoc<PendingOpsState>({
	kind: "petrus.pending-ops",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ops: {}, settled: {}, settledMeta: {} }),
	checkpointWhen: () => false,
});

/** Records or updates an active pending operation inside a Pi Durable transaction. */
export async function recordPendingOp(
	tx: Tx,
	conversationId: ConversationId,
	op: PendingOp,
	workerKind?: string,
): Promise<void> {
	const draft = await tx.doc(PendingOpsDoc, conversationId);
	draft.ops[op.operationId] = { ...clonePendingOp(op), ...(workerKind === undefined ? {} : { workerKind }) };
}

/** Branded identifiers passed to `updatePendingOpConversation` so operation and agent conversation IDs cannot be swapped. */
export type PendingOpConversationUpdate = {
	readonly operationId: OperationId;
	readonly agentConversationId: ExternalConversationId;
};

/**
 * Updates `conversationId` on an active unsettled pending operation inside `tx`.
 * Returns `false` without mutating `PendingOpsDoc` if the operation is absent, already settled, or marked `dispatchFailed`.
 */
export async function updatePendingOpConversation(
	tx: Tx,
	conversationId: ConversationId,
	update: PendingOpConversationUpdate,
): Promise<boolean> {
	const { operationId, agentConversationId } = update;
	const draft = await tx.doc(PendingOpsDoc, conversationId);
	if (!Object.hasOwn(draft.ops, operationId) || Object.hasOwn(draft.settled, operationId)) {
		return false;
	}
	const existing = draft.ops[operationId];
	if (existing === undefined || existing.dispatchFailed === true) {
		return false;
	}
	existing.conversationId = agentConversationId;
	existing.dispatched = true;
	return true;
}

/** Removes an operation from active pending ops and records its settlement timestamp and optional audit metadata. */
export async function settlePendingOp(
	tx: Tx,
	conversationId: ConversationId,
	operationId: OperationId,
	settledAt: number,
	meta?: Omit<SettledOperationMeta, "settledAt">,
): Promise<void> {
	const draft = await tx.doc(PendingOpsDoc, conversationId);
	Reflect.deleteProperty(draft.ops, operationId);
	draft.settled[operationId] = settledAt;
	if (meta !== undefined) {
		draft.settledMeta ??= {};
		draft.settledMeta[operationId] = cloneSettledMeta(settledAt, meta);
	}
}

function cloneSettledMeta(settledAt: number, meta: Omit<SettledOperationMeta, "settledAt">): SettledOperationMeta {
	return {
		settledAt,
		...(meta.variant !== undefined ? { variant: meta.variant } : {}),
		...settledHumanFields(meta),
		...settledAgentFields(meta),
	};
}

function settledHumanFields(
	meta: Omit<SettledOperationMeta, "settledAt">,
): Pick<SettledOperationMeta, "note" | "actor"> {
	return {
		...(meta.note !== undefined ? { note: meta.note } : {}),
		...(meta.actor !== undefined ? { actor: meta.actor } : {}),
	};
}

function settledAgentFields(
	meta: Omit<SettledOperationMeta, "settledAt">,
): Pick<SettledOperationMeta, "summary" | "artifactId"> {
	return {
		...(meta.summary !== undefined ? { summary: meta.summary } : {}),
		...(meta.artifactId !== undefined ? { artifactId: meta.artifactId } : {}),
	};
}

/**
 * Lists active pending operations for `conversationId`, ordered by `createdAt` then `operationId`.
 * Filters out ghost entries whose underlying task is missing, `completing`, or `terminal` (e.g. after `restartLimit`).
 */
export async function listPendingOps(
	host: PendingOpsReader,
	conversationId: ConversationId,
	context: Context,
): Promise<readonly PendingOp[]> {
	const state = await host.snapshot(PendingOpsDoc, conversationId, context);
	if (state === undefined) {
		return [];
	}
	checkPendingEntries(state, conversationId);
	const live: PendingOp[] = [];
	for (const op of Object.values(state.ops)) {
		if (await isTaskLive(host, op, context)) {
			live.push(clonePendingOp(op));
		}
	}
	return live.sort(comparePendingOps);
}

/** Lists every active pending operation linked to an external agent `agentConversationId`, in deterministic order. */
export async function findPendingOpsByConversation(
	host: PendingOpsReader,
	conversationId: ConversationId,
	agentConversationId: ExternalConversationId,
	context: Context,
): Promise<readonly PendingOp[]> {
	const ops = await listPendingOps(host, conversationId, context);
	return ops.filter((op) => op.conversationId === agentConversationId);
}

/**
 * Finds the unique active pending operation linked to `agentConversationId`.
 * Returns `undefined` when no operation matches or when multiple concurrent operations share `agentConversationId`;
 * use `findPendingOpsByConversation` when shared conversations are expected.
 */
export async function findPendingOpByConversation(
	host: PendingOpsReader,
	conversationId: ConversationId,
	agentConversationId: ExternalConversationId,
	context: Context,
): Promise<PendingOp | undefined> {
	const matches = await findPendingOpsByConversation(host, conversationId, agentConversationId, context);
	return matches.length === 1 ? matches[0] : undefined;
}

const worker = compile(obj({ id: str(), transition: str() }, { open: true }));

type IndexedOp = PendingOp & { readonly workerKind?: string };

function matchesWorker(op: IndexedOp, input: unknown): boolean {
	const parsed = worker.validate(input);
	return parsed.ok && parsed.value.id === op.operationId && parsed.value.transition === op.transition;
}

export function checkPendingWorker(
	op: IndexedOp,
	task: { readonly conversationId: ConversationId; readonly input: unknown; readonly kind: string },
): void {
	if (task.conversationId !== op.instanceId)
		throw new BrokenNetInstance("pending operation references a task in another instance");
	if (op.workerKind === undefined) return;
	if (op.workerKind !== task.kind || !matchesWorker(op, task.input)) {
		throw new BrokenNetInstance("pending operation references another firing");
	}
}

async function isTaskLive(host: PendingOpsReader, op: PendingOp, context: Context): Promise<boolean> {
	const task = await host.getTask(op.taskId, context);
	if (task === undefined) {
		return false;
	}
	checkPendingWorker(op, task);
	return task.state.status !== "terminal" && task.state.status !== "completing";
}

function comparePendingOps(left: PendingOp, right: PendingOp): number {
	const timeDiff = left.createdAt - right.createdAt;
	return timeDiff !== 0 ? timeDiff : left.operationId.localeCompare(right.operationId);
}

function clonePendingOp(op: Readonly<PendingOp>): StoredPendingOp {
	return {
		operationId: op.operationId,
		taskId: op.taskId,
		instanceId: op.instanceId,
		transition: op.transition,
		kind: op.kind,
		allowedVariants: [...op.allowedVariants],
		createdAt: op.createdAt,
		...optionalPendingOpFields(op),
	};
}

function optionalPendingOpFields(
	op: Readonly<PendingOp>,
): Pick<
	StoredPendingOp,
	| "prompt"
	| "options"
	| "nullAcceptedVariants"
	| "variantColourNames"
	| "variantSchemas"
	| "binding"
	| "delivered"
	| "dispatched"
	| "dispatchFailed"
	| "conversationId"
	| "targetConversationId"
	| "profile"
	| "deadlineAt"
> {
	return {
		...optionalPromptFields(op),
		...optionalAgentFields(op),
		...optionalFlagFields(op),
		...optionalSchemaFields(op),
		...optionalMetaFields(op),
	};
}

function optionalPromptFields(op: Readonly<PendingOp>): Pick<StoredPendingOp, "prompt" | "options"> {
	return {
		...(op.prompt !== undefined ? { prompt: op.prompt } : {}),
		...(op.options !== undefined ? { options: op.options.map(cloneOption) } : {}),
	};
}

function optionalAgentFields(
	op: Readonly<PendingOp>,
): Pick<PendingOp, "conversationId" | "targetConversationId" | "profile"> {
	return {
		...(op.conversationId !== undefined ? { conversationId: op.conversationId } : {}),
		...(op.targetConversationId !== undefined ? { targetConversationId: op.targetConversationId } : {}),
		...(op.profile !== undefined ? { profile: op.profile } : {}),
	};
}

function optionalFlagFields(op: Readonly<PendingOp>): Pick<PendingOp, "delivered" | "dispatched" | "dispatchFailed"> {
	return {
		...(op.delivered === true ? { delivered: true } : {}),
		...(op.dispatched === true ? { dispatched: true } : {}),
		...(op.dispatchFailed === true ? { dispatchFailed: true } : {}),
	};
}

function optionalSchemaFields(op: Readonly<PendingOp>): Pick<PendingOp, "variantSchemas" | "binding"> {
	return {
		...(op.variantSchemas !== undefined ? { variantSchemas: copyVariantSchemas(op.variantSchemas) } : {}),
		...(op.binding !== undefined ? { binding: copyJsonObject(op.binding) } : {}),
	};
}

function copyVariantSchemas(schemas: Readonly<Record<string, Readonly<JsonObject>>>): Record<string, JsonObject> {
	return Object.fromEntries(Object.entries(schemas).map(([key, value]) => [key, copyJsonObject(value)]));
}

function copyJsonObject(obj: Readonly<JsonObject>): JsonObject {
	return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, copyJson(value)]));
}

function copyStringRecord(record: Readonly<Record<string, string>>): Record<string, string> {
	return Object.fromEntries(Object.entries(record));
}

function optionalMetaFields(
	op: Readonly<PendingOp>,
): Pick<StoredPendingOp, "nullAcceptedVariants" | "variantColourNames" | "deadlineAt"> {
	return {
		...(op.nullAcceptedVariants !== undefined ? { nullAcceptedVariants: [...op.nullAcceptedVariants] } : {}),
		...(op.variantColourNames !== undefined ? { variantColourNames: copyStringRecord(op.variantColourNames) } : {}),
		...(op.deadlineAt !== undefined ? { deadlineAt: op.deadlineAt } : {}),
	};
}

function cloneOption(option: Readonly<DecisionOption>): DecisionOption {
	return {
		variant: option.variant,
		label: option.label,
		...(option.description !== undefined ? { description: option.description } : {}),
	};
}
