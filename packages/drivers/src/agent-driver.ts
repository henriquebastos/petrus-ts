import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type {
	ConversationId,
	JsonObject,
	RunningTask,
	Task,
	TaskId,
	TaskOutcome,
	TaskRuntime,
	Tx,
} from "@earendil-works/pi-durable";
import { defineExtension, defineSignal, defineTask, StorageRequestError } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Binding, TransitionId } from "@petrus/petri-net";
import type { ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import type { DriverExtension } from "./contract.ts";
import { defineDriver } from "./contract.ts";
import type { ExternalConversationId, OperationId, PendingOp } from "./pending-ops.ts";
import {
	externalConversationId,
	listPendingOps,
	operationId,
	PendingOpsDoc,
	recordPendingOp,
	updatePendingOpConversation,
} from "./pending-ops.ts";
import type { AgentDispatchHandle, AgentDispatchRequest, AgentPort, AgentSendRequest } from "./ports.ts";
import type { AgentResult, AgentSettledPayload, DriverSignalHost, LiveTask, SignalDelivery } from "./signals.ts";
import { AgentSettled, deliverAgentResult, hasSignalMemo, isOwnerClosed, parseAgentSettledPayload } from "./signals.ts";
import { renderTemplate } from "./template.ts";
import {
	armManagedDeadlineTimer,
	BASE_INFRA_RETRY_MS,
	createSignalLifecycle,
	declaredVariants,
	isDurableInfraError,
	MAX_INFRA_RETRIES,
	driverTaskName,
	persistedAbortFrom,
	persistedTimeoutFrom,
	prepareSignalDriverBinding,
	redactSecretPatterns,
	registerExecutionValidator,
	signalRoutingDefaults,
	safeReadSignal,
	timeoutAndAbortSchemaFields,
} from "./variants.ts";

/** Default timeout (15 minutes) before a sleeping `agent` operation expires. */
export const DEFAULT_AGENT_TIMEOUT_MS = 900_000;

/** Configuration for the built-in `agent` driver. */
export type AgentDriverConfig = {
	readonly prompt: string;
	readonly profile?: string;
	readonly conversationId?: string;
	readonly timeoutMs?: number;
	readonly timeoutVariant?: string;
	readonly timeoutValue?: JsonValue;
	readonly abortVariant?: string;
	readonly abortValue?: JsonValue;
};

/** Closed pi-schema validating `AgentDriverConfig`. */
export const agentConfigSchema: Schema<AgentDriverConfig> = obj({
	prompt: str({ minLength: 1 }),
	profile: opt(str({ minLength: 1 })),
	conversationId: opt(str({ minLength: 1 })),
	...timeoutAndAbortSchemaFields,
});

/** Recorded dispatch entry captured by `scriptedAgentPort`. */
export type ScriptedAgentRecord = {
	readonly instanceId: ConversationId;
	readonly operationId: OperationId;
	readonly conversationId: ExternalConversationId;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly prompt: string;
	readonly profile?: string;
	readonly allowedVariants: readonly string[];
	readonly kind: "spawn" | "send";
};

/** One scripted response rule for `scriptedAgentPort`. */
export type ScriptedAgentStep =
	| {
			readonly instanceId?: ConversationId;
			readonly transition?: TransitionId;
			readonly operationId?: OperationId;
			readonly result: AgentResult;
	  }
	| ((request: AgentDispatchRequest) => AgentResult | undefined);

/** Optional durable backing store allowing `scriptedAgentPort` to preserve dispatch handles across restarts. */
export type ScriptedAgentStore = {
	readonly get: (key: string) => Promise<AgentDispatchHandle | undefined> | AgentDispatchHandle | undefined;
	/**
	 * Atomically inserts `handle` when `key` is absent and returns the durable winning handle (existing or newly stored).
	 * Must not overwrite an already-stored handle for `key`.
	 */
	readonly set: (key: string, handle: AgentDispatchHandle) => Promise<AgentDispatchHandle> | AgentDispatchHandle;
	readonly nextId?: () => Promise<number> | number;
};

/** Optional transition lookup enabling `scriptedAgentPort.settlePending` to validate non-UNIT variant values. */
export type ScriptedSettleOptions = {
	readonly transitions?: Readonly<Record<string, HandlerTransition>>;
};

/** Options configuring `scriptedAgentPort`. */
export type ScriptedAgentPortOptions = {
	readonly steps?: readonly ScriptedAgentStep[];
	readonly prefix?: string;
	readonly store?: ScriptedAgentStore;
	readonly transitions?: Readonly<Record<string, HandlerTransition>>;
};

/** Result of settling one pending agent operation via `ScriptedAgentPort.settlePending`. */
export type ScriptedSettlement = {
	readonly operationId: OperationId;
	readonly delivery: SignalDelivery;
};

/** Deterministic offline `AgentPort` with `(instanceId, operationId)` dedup and scripted settlement. */
export type ScriptedAgentPort = AgentPort & {
	readonly dispatches: readonly ScriptedAgentRecord[];
	readonly lookups: readonly { readonly instanceId: ConversationId; readonly operationId: OperationId }[];
	readonly responseFor: (instanceId: ConversationId, operationId: OperationId) => AgentResult | undefined;
	readonly settlePending: (
		host: DriverSignalHost,
		conversationId: ConversationId,
		context: Context,
		options?: ScriptedSettleOptions,
	) => Promise<readonly ScriptedSettlement[]>;
};

const AgentDispatchFailed = defineSignal({
	name: "petrus.agent-dispatch-failed",
	version: 1,
	schema: obj({ message: str() }),
});

type AgentDispatchInput = {
	readonly parentTaskId: TaskId<HandlerResult>;
	readonly operationId: OperationId;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly prompt: string;
	readonly allowedVariants: readonly string[];
	readonly targetConversationId?: ExternalConversationId;
	readonly profile?: string;
	readonly deadlineAt: number;
};

type AgentDispatchCheckpoint = { readonly phase: "run"; readonly retryCount?: number };

type AgentCheckpoint =
	| { readonly phase: "prepare" }
	| {
			readonly phase: "awaitResult";
			readonly dispatchTaskId: TaskId<null>;
			readonly allowedVariants: readonly string[];
			readonly timeoutVariant?: string;
			readonly timeoutValue: JsonValue;
			readonly abortVariant?: string;
			readonly abortValue: JsonValue;
			readonly createdAt: number;
			readonly deadlineAt: number;
			readonly retryCount?: number;
	  };

/** Built-in Pi Durable `agent` driver with lookup-first dispatch, `PendingOpsDoc` indexing, and `AgentSettled`. */
export const agentDriver: DriverExtension = defineDriver<AgentDriverConfig>({
	kind: "agent",
	configSchema: agentConfigSchema,
	signals: [AgentSettled],
	bind: (transition, config, env) => {
		const port = env.agentPort;
		if (port === undefined) {
			throw new Error(`agent driver for "${transition.id}" requires env.agentPort`);
		}
		const allowed = declaredVariants(transition);
		if (allowed.length === 0) {
			throw new TypeError(`${transition.id}: agent driver requires at least one declared variant`);
		}
		const taskName = driverTaskName(env.namespace, "agent", transition.id);
		const { nullAccepted, variantColourNames, timeoutVariant } = prepareSignalDriverBinding(
			transition,
			allowed,
			config,
		);
		const timeoutMs = config.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
		const now = (): number => env.clock.now();
		const dispatchTask = buildAgentDispatchTask(
			driverTaskName(env.namespace, "agent-dispatch", transition.id),
			port,
			now,
		);
		const task = buildAgentTask({
			port,
			name: taskName,
			transition,
			config,
			dispatchTask,
			allowed,
			nullAccepted,
			variantColourNames,
			timeoutMs,
			timeoutVariant,
			now,
		});
		const base = execution(transition, task);
		return registerExecutionValidator(
			{
				...base,
				extension: defineExtension({
					name: base.extension.name,
					tasks: [task, dispatchTask],
				}),
			},
			taskName,
			transition,
		);
	},
});

type StoreWriteTracker = {
	readonly pendingWrites: Map<string, number>;
	readonly writeEpochs: Map<string, number>;
};

const storeWriteTrackers = new WeakMap<ScriptedAgentStore, StoreWriteTracker>();

function trackerForStore(store: ScriptedAgentStore | undefined): StoreWriteTracker {
	if (store === undefined) {
		return { pendingWrites: new Map(), writeEpochs: new Map() };
	}
	const existing = storeWriteTrackers.get(store);
	if (existing !== undefined) {
		return existing;
	}
	const created: StoreWriteTracker = { pendingWrites: new Map(), writeEpochs: new Map() };
	storeWriteTrackers.set(store, created);
	return created;
}

/** Creates a deterministic `AgentPort` for offline tests and classical net validation. */
export function scriptedAgentPort(options: ScriptedAgentPortOptions = {}): ScriptedAgentPort {
	const prefix = options.prefix ?? "scripted-conv";
	const steps = options.steps ?? [];
	const store = options.store;
	const defaultTransitions = options.transitions;
	const dispatches: ScriptedAgentRecord[] = [];
	const lookups: { readonly instanceId: ConversationId; readonly operationId: OperationId }[] = [];
	const handles = new Map<string, AgentDispatchHandle>();
	const { pendingWrites, writeEpochs } = trackerForStore(store);
	const scriptedResults = new Map<string, AgentResult>();

	async function rememberDispatch(
		kind: "spawn" | "send",
		request: AgentDispatchRequest,
		conversationId: ExternalConversationId,
		signal: AbortSignal | undefined,
	): Promise<AgentDispatchHandle> {
		const key = compositeKey(request.instanceId, request.operationId);
		const handle: AgentDispatchHandle = { conversationId };
		const releaseWrite = trackPendingWrite(pendingWrites, writeEpochs, key);
		let winner: AgentDispatchHandle;
		try {
			winner = (await store?.set(key, handle)) ?? handle;
		} finally {
			releaseWrite();
		}
		throwIfAborted(signal);
		handles.set(key, winner);
		dispatches.push({
			instanceId: request.instanceId,
			operationId: request.operationId,
			conversationId: winner.conversationId,
			transition: request.transition,
			binding: request.binding,
			prompt: request.prompt,
			...(request.profile !== undefined ? { profile: request.profile } : {}),
			allowedVariants: [...request.allowedVariants],
			kind,
		});
		const matched = matchScriptedStep(steps, request);
		if (matched !== undefined) {
			scriptedResults.set(key, matched);
		}
		return winner;
	}

	async function allocateConversationId(request: AgentDispatchRequest): Promise<ExternalConversationId> {
		if (store?.nextId !== undefined) {
			return externalConversationId(`${prefix}-${String(await store.nextId())}`);
		}
		return externalConversationId(`${prefix}-${String(request.instanceId)}-${request.operationId}`);
	}

	return {
		dispatches,
		lookups,
		findByOperationId: async (instanceId, operationId) => {
			lookups.push({ instanceId, operationId });
			const key = compositeKey(instanceId, operationId);
			return handles.get(key) ?? (await readCommittedStoreHandle(key, store, pendingWrites, writeEpochs));
		},
		spawn: async (request, signal) => {
			throwIfAborted(signal);
			const conversationId = await allocateConversationId(request);
			throwIfAborted(signal);
			return rememberDispatch("spawn", request, conversationId, signal);
		},
		send: (request, signal) => {
			throwIfAborted(signal);
			return rememberDispatch("send", request, request.conversationId, signal);
		},
		responseFor: (instanceId, operationId) => scriptedResults.get(compositeKey(instanceId, operationId)),
		settlePending: async (host, conversationId, context, settleOptions) => {
			const pending = await listPendingOps(host, conversationId, context);
			const settled: ScriptedSettlement[] = [];
			for (const op of pending) {
				const result = await resolveScriptedResultForOp(
					op,
					conversationId,
					handles,
					store,
					pendingWrites,
					writeEpochs,
					scriptedResults,
					steps,
				);
				if (result !== undefined) {
					const transition = transitionForOp(op.transition, settleOptions?.transitions, defaultTransitions);
					const delivery = await deliverAgentResult(
						host,
						conversationId,
						op.operationId,
						result,
						context,
						transition !== undefined ? { transition } : undefined,
					);
					settled.push({ operationId: op.operationId, delivery });
				}
			}
			return settled;
		},
	};
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) {
		throw new Error(`agent dispatch aborted: ${String(signal.reason ?? "aborted")}`);
	}
}

function trackPendingWrite(
	pendingWrites: Map<string, number>,
	writeEpochs: Map<string, number>,
	key: string,
): () => void {
	pendingWrites.set(key, (pendingWrites.get(key) ?? 0) + 1);
	writeEpochs.set(key, (writeEpochs.get(key) ?? 0) + 1);
	return () => {
		writeEpochs.set(key, (writeEpochs.get(key) ?? 0) + 1);
		const next = (pendingWrites.get(key) ?? 1) - 1;
		if (next <= 0) {
			pendingWrites.delete(key);
		} else {
			pendingWrites.set(key, next);
		}
	};
}

async function readCommittedStoreHandle(
	key: string,
	store: ScriptedAgentStore | undefined,
	pendingWrites: ReadonlyMap<string, number>,
	writeEpochs: ReadonlyMap<string, number>,
): Promise<AgentDispatchHandle | undefined> {
	if (store === undefined || pendingWrites.has(key)) {
		return undefined;
	}
	const epochBefore = writeEpochs.get(key) ?? 0;
	const found = await store.get(key);
	return isStoreReadClean(key, epochBefore, pendingWrites, writeEpochs) ? found : undefined;
}

function isStoreReadClean(
	key: string,
	epochBefore: number,
	pendingWrites: ReadonlyMap<string, number>,
	writeEpochs: ReadonlyMap<string, number>,
): boolean {
	return !pendingWrites.has(key) && (writeEpochs.get(key) ?? 0) === epochBefore;
}

function transitionForOp(
	transitionId: TransitionId,
	callTransitions: Readonly<Record<string, HandlerTransition>> | undefined,
	defaultTransitions: Readonly<Record<string, HandlerTransition>> | undefined,
): HandlerTransition | undefined {
	if (callTransitions !== undefined && Object.hasOwn(callTransitions, transitionId)) {
		return callTransitions[transitionId];
	}
	return defaultTransitions !== undefined && Object.hasOwn(defaultTransitions, transitionId)
		? defaultTransitions[transitionId]
		: undefined;
}

async function resolveScriptedResultForOp(
	op: Readonly<PendingOp>,
	conversationId: ConversationId,
	handles: ReadonlyMap<string, AgentDispatchHandle>,
	store: ScriptedAgentStore | undefined,
	pendingWrites: ReadonlyMap<string, number>,
	writeEpochs: ReadonlyMap<string, number>,
	scriptedResults: ReadonlyMap<string, AgentResult>,
	steps: readonly ScriptedAgentStep[],
): Promise<AgentResult | undefined> {
	if (op.kind !== "agent") {
		return undefined;
	}
	const key = compositeKey(conversationId, op.operationId);
	if (!(await hasDispatchEvidence(op, key, handles, store, pendingWrites, writeEpochs))) {
		return undefined;
	}
	return scriptedResults.get(key) ?? matchScriptedStep(steps, reconstructDispatchRequest(conversationId, op));
}

async function hasDispatchEvidence(
	op: Readonly<PendingOp>,
	key: string,
	handles: ReadonlyMap<string, AgentDispatchHandle>,
	store: ScriptedAgentStore | undefined,
	pendingWrites: ReadonlyMap<string, number>,
	writeEpochs: ReadonlyMap<string, number>,
): Promise<boolean> {
	if (op.dispatched === true) {
		return true;
	}
	if (pendingWrites.has(key)) {
		return false;
	}
	return handles.has(key) || (await readCommittedStoreHandle(key, store, pendingWrites, writeEpochs)) !== undefined;
}

function reconstructDispatchRequest(
	conversationId: ConversationId,
	op: Readonly<PendingOp>,
): AgentDispatchRequest | AgentSendRequest {
	return {
		instanceId: conversationId,
		operationId: op.operationId,
		transition: op.transition,
		binding: op.binding ?? {},
		prompt: op.prompt ?? "",
		...(op.profile !== undefined ? { profile: op.profile } : {}),
		...(op.targetConversationId !== undefined ? { conversationId: op.targetConversationId } : {}),
		allowedVariants: op.allowedVariants,
	};
}

function compositeKey(instanceId: ConversationId, operationId: string): string {
	return `${String(instanceId)}:${operationId}`;
}

type AgentTaskParams = {
	readonly name: string;
	readonly transition: HandlerTransition;
	readonly config: AgentDriverConfig;
	readonly port: AgentPort;
	readonly dispatchTask: Task<AgentDispatchInput, AgentDispatchCheckpoint, null, object>;
	readonly allowed: readonly string[];
	readonly nullAccepted: readonly string[];
	readonly variantColourNames: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
	readonly timeoutVariant: string | undefined;
	readonly now: () => number;
};

type AgentTaskRuntime = TaskRuntime<ExecutionInput, AgentCheckpoint, HandlerResult, object>;
type DispatchTaskRuntime = TaskRuntime<AgentDispatchInput, AgentDispatchCheckpoint, null, object>;

/** Retry a transient withdrawal failure once. A failed withdrawal must not become an abort result. */
export async function withdrawQueuedAgent(
	port: AgentPort | undefined,
	instanceId: ConversationId,
	opId: OperationId,
): Promise<void> {
	const withdraw = port?.withdrawQueued?.bind(port);
	if (withdraw === undefined) return;
	await retryWithdrawal(() => withdraw(instanceId, opId));
}

async function retryWithdrawal(withdraw: () => Promise<void>): Promise<void> {
	try {
		await withdraw();
	} catch (error) {
		if (!(error instanceof StorageRequestError)) throw error;
		try {
			await withdraw();
		} catch (cause) {
			throw new Error("Cannot withdraw queued agent submission", { cause });
		}
	}
}

function buildAgentTask(params: AgentTaskParams): Task<ExecutionInput, AgentCheckpoint, HandlerResult, object> {
	const {
		name,
		transition,
		config,
		dispatchTask,
		allowed,
		nullAccepted,
		variantColourNames,
		timeoutMs,
		timeoutVariant,
		now,
	} = params;
	const { defaultTimeout, defaultAbort } = signalRoutingDefaults(timeoutVariant, config);
	const lifecycle = createSignalLifecycle<AgentCheckpoint, AgentSettledPayload>({
		token: AgentSettled,
		transition,
		allowedVariantsFor: (checkpoint) => (checkpoint.phase === "awaitResult" ? checkpoint.allowedVariants : allowed),
		timeoutFor: (checkpoint) =>
			checkpoint.phase === "awaitResult" ? persistedTimeoutFrom(checkpoint) : defaultTimeout,
		abortFor: (checkpoint) => (checkpoint.phase === "awaitResult" ? persistedAbortFrom(checkpoint) : defaultAbort),
		labelPrefix: "agent operation",
		parse: parseAgentSettledPayload,
		extractMeta: (payload) => ({
			variant: payload.variant,
			...(payload.summary !== undefined ? { summary: payload.summary } : {}),
			...(payload.artifactId !== undefined ? { artifactId: payload.artifactId } : {}),
		}),
		beforeTerminal: async (running, runtime, context) => {
			if (running.state.checkpoint.phase === "awaitResult") {
				try {
					await runtime.abortOwned(running.state.checkpoint.dispatchTaskId, context);
				} finally {
					await withdrawQueuedAgent(params.port, runtime.conversationId, operationId(running.input.id));
				}
			}
		},
		prioritizedFallback: (running, runtime, context) => readPrioritizedDispatchFailure(running, runtime, context),
		fallbackOutcome: (running, runtime, context) => readDispatchFailureOutcome(runtime, running.input.id, context),
		now,
	});

	return defineTask<ExecutionInput, AgentCheckpoint, HandlerResult>({
		name,
		version: 1,
		initial: () => ({ phase: "prepare" }),
		phases: {
			prepare: (running, runtime, context) => {
				const prompt = renderTemplate(config.prompt, running.input.binding);
				const createdAt = now();
				const deadlineAt = createdAt + timeoutMs;
				return runtime.commit(async (tx) => {
					const dispatchTaskId = await tx.createTask(
						dispatchTask,
						buildDispatchInput(runtime.taskId, running.input, prompt, allowed, config, deadlineAt),
						{ ownership: { kind: "task", taskId: runtime.taskId } },
					);
					await recordPendingOp(
						tx,
						runtime.conversationId,
						buildAgentPendingOp({
							runtime,
							input: running.input,
							prompt,
							allowed,
							nullAccepted,
							variantColourNames,
							config,
							createdAt,
							deadlineAt,
						}),
						name,
					);
					return {
						status: "sleeping",
						signals: [AgentDispatchFailed.key(running.input.id), AgentSettled.key(running.input.id)],
						until: deadlineAt,
						checkpoint: {
							phase: "awaitResult",
							dispatchTaskId,
							allowedVariants: [...allowed],
							...defaultTimeout,
							...defaultAbort,
							createdAt,
							deadlineAt,
						},
					};
				}, context);
			},
			awaitResult: lifecycle.settle,
		},
		abort: lifecycle.abort,
	});
}

async function readPrioritizedDispatchFailure(
	running: RunningTask<ExecutionInput, AgentCheckpoint, HandlerResult>,
	runtime: AgentTaskRuntime,
	context: Context,
): Promise<TaskOutcome<HandlerResult> | undefined> {
	if (isAgentSettledWake(running)) {
		return undefined;
	}
	const wokeByFailure = isDispatchFailedWake(running);
	if (!wokeByFailure && !(await isUnansweredDispatchFailure(runtime, running.input.id, context))) {
		return undefined;
	}
	return (
		(await readDispatchFailureOutcome(runtime, running.input.id, context)) ?? {
			status: "failed",
			error: { message: "agent dispatch failed" },
		}
	);
}

function isAgentSettledWake(running: RunningTask<ExecutionInput, AgentCheckpoint, HandlerResult>): boolean {
	const wake = running.state.wake;
	return wake?.reason === "signal" && wake.signal === AgentSettled.name;
}

function isDispatchFailedWake(running: RunningTask<ExecutionInput, AgentCheckpoint, HandlerResult>): boolean {
	const wake = running.state.wake;
	return wake?.reason === "signal" && wake.signal === AgentDispatchFailed.name;
}

async function readPendingOpSnapshot(
	runtime: Pick<AgentTaskRuntime, "snapshot" | "conversationId">,
	operationId: string,
	context: Context,
): Promise<Readonly<PendingOp> | undefined> {
	const state = await runtime.snapshot(PendingOpsDoc, runtime.conversationId, context);
	return state !== undefined && Object.hasOwn(state.ops, operationId) ? state.ops[operationId] : undefined;
}

async function isUnansweredDispatchFailure(
	runtime: AgentTaskRuntime,
	operationId: string,
	context: Context,
): Promise<boolean> {
	const op = await readPendingOpSnapshot(runtime, operationId, context);
	return op?.dispatchFailed === true && op.delivered !== true;
}

async function readDispatchFailureOutcome(
	runtime: AgentTaskRuntime,
	operationId: string,
	context: Context,
): Promise<TaskOutcome<HandlerResult> | undefined> {
	const failed = await safeReadSignal(runtime, AgentDispatchFailed, operationId, context);
	return failed.kind === "value" ? { status: "failed", error: { message: failed.value.message } } : undefined;
}

function buildAgentDispatchTask(
	name: string,
	port: AgentPort,
	now: () => number,
): Task<AgentDispatchInput, AgentDispatchCheckpoint, null, object> {
	return defineTask<AgentDispatchInput, AgentDispatchCheckpoint, null>({
		name,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (running, runtime, context) => {
				try {
					const outcome = await runBoundedDispatch(port, running.input, now, runtime, context);
					await commitDispatchChildOutcome(outcome, running.input, runtime, context);
				} catch (error: unknown) {
					if (!isDurableInfraError(error)) {
						throw error;
					}
					await commitDispatchRetryAfterInfraError(running, error, now, runtime, context);
				}
			},
		},
		abort: (_running, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

async function commitDispatchRetryAfterInfraError(
	running: RunningTask<AgentDispatchInput, AgentDispatchCheckpoint, null>,
	error: unknown,
	now: () => number,
	runtime: DispatchTaskRuntime,
	context: Context,
): Promise<void> {
	const current = now();
	if (current >= running.input.deadlineAt) {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		return;
	}
	const retryCount = running.state.checkpoint.retryCount ?? 0;
	if (retryCount >= MAX_INFRA_RETRIES) {
		const message = redactSecretPatterns(error instanceof Error ? error.message : String(error));
		await commitDispatchFailure(running.input, `agent dispatch failed: ${message}`, runtime, context);
		return;
	}
	const delayMs = BASE_INFRA_RETRY_MS * 2 ** retryCount;
	const until = Math.min(current + delayMs, running.input.deadlineAt);
	await runtime.sleepUntil(until, { phase: "run", retryCount: retryCount + 1 }, context);
}

function buildDispatchInput(
	parentTaskId: TaskId<HandlerResult>,
	input: ExecutionInput,
	prompt: string,
	allowed: readonly string[],
	config: AgentDriverConfig,
	deadlineAt: number,
): AgentDispatchInput {
	return {
		parentTaskId,
		operationId: operationId(input.id),
		transition: input.transition,
		binding: input.binding,
		prompt,
		allowedVariants: [...allowed],
		...(config.conversationId !== undefined
			? { targetConversationId: externalConversationId(config.conversationId) }
			: {}),
		...(config.profile !== undefined ? { profile: config.profile } : {}),
		deadlineAt,
	};
}

type AgentPendingOpArgs = {
	readonly runtime: Pick<AgentTaskRuntime, "taskId" | "conversationId">;
	readonly input: ExecutionInput;
	readonly prompt: string;
	readonly allowed: readonly string[];
	readonly nullAccepted: readonly string[];
	readonly variantColourNames: Readonly<Record<string, string>>;
	readonly config: AgentDriverConfig;
	readonly createdAt: number;
	readonly deadlineAt: number;
};

function buildAgentPendingOp(args: AgentPendingOpArgs): PendingOp {
	return {
		operationId: operationId(args.input.id),
		taskId: args.runtime.taskId,
		instanceId: args.runtime.conversationId,
		transition: args.input.transition,
		kind: "agent",
		prompt: args.prompt,
		allowedVariants: [...args.allowed],
		nullAcceptedVariants: [...args.nullAccepted],
		variantColourNames: Object.fromEntries(Object.entries(args.variantColourNames)),
		binding: copyBindingAsJsonObject(args.input.binding),
		...(args.config.conversationId !== undefined
			? {
					conversationId: externalConversationId(args.config.conversationId),
					targetConversationId: externalConversationId(args.config.conversationId),
				}
			: {}),
		...(args.config.profile !== undefined ? { profile: args.config.profile } : {}),
		createdAt: args.createdAt,
		deadlineAt: args.deadlineAt,
	};
}

function copyBindingAsJsonObject(binding: Binding): JsonObject {
	return Object.fromEntries(Object.entries(binding).map(([key, value]) => [key, copyJson(value)]));
}

type DispatchOutcome =
	| { readonly kind: "aborted" }
	| { readonly kind: "expired" }
	| { readonly kind: "skipped" }
	| { readonly kind: "failed"; readonly message: string }
	| { readonly kind: "dispatched"; readonly handle: AgentDispatchHandle };

async function runBoundedDispatch(
	port: AgentPort,
	input: AgentDispatchInput,
	now: () => number,
	runtime: DispatchTaskRuntime,
	context: Context,
): Promise<DispatchOutcome> {
	if (runtime.signal.aborted) {
		return { kind: "aborted" };
	}
	if (input.deadlineAt <= now()) {
		return { kind: "expired" };
	}
	return raceDispatchWithDeadline(port, input, now, runtime, context);
}

async function isDispatchAlreadyResolved(
	runtime: DispatchTaskRuntime,
	operationId: string,
	context: Context,
): Promise<boolean> {
	return isOpClosedForDispatch(await readPendingOpSnapshot(runtime, operationId, context));
}

function isOpClosedForDispatch(op: Readonly<PendingOp> | undefined): boolean {
	return op === undefined || op.delivered === true || op.dispatched === true || op.dispatchFailed === true;
}

async function raceDispatchWithDeadline(
	port: AgentPort,
	input: AgentDispatchInput,
	now: () => number,
	runtime: DispatchTaskRuntime,
	context: Context,
): Promise<DispatchOutcome> {
	const controller = new AbortController();
	const timerState = { expired: false };
	const guard = createRaceGuard(runtime, controller, timerState, input.deadlineAt, now);
	if (guard.expired) {
		guard.cleanup();
		return { kind: "expired" };
	}
	const work = dispatchWithLookup(port, input, now, runtime, controller.signal, timerState, context);
	try {
		return await Promise.race([work, guard.promise]);
	} finally {
		guard.cleanup();
		work.catch(() => undefined);
	}
}

type RaceGuard = {
	readonly promise: Promise<DispatchOutcome>;
	readonly cleanup: () => void;
	readonly expired: boolean;
};

function createRaceGuard(
	runtime: DispatchTaskRuntime,
	controller: AbortController,
	timerState: { expired: boolean },
	deadlineAt: number,
	now: () => number,
): RaceGuard {
	let settled = false;
	let disarm = (): void => undefined;
	let onAbort = (): void => undefined;
	let expired = false;
	const promise = new Promise<DispatchOutcome>((resolve) => {
		const expire = (): void => {
			if (!settled) {
				settled = true;
				timerState.expired = true;
				controller.abort("timeout");
				resolve({ kind: "expired" });
			}
		};
		onAbort = (): void => {
			if (!settled) {
				settled = true;
				controller.abort("aborted");
				resolve({ kind: "aborted" });
			}
		};
		runtime.signal.addEventListener("abort", onAbort, { once: true });
		const armed = armManagedDeadlineTimer(runtime, deadlineAt, now, expire);
		disarm = armed.disarm;
		expired = armed.expired;
		if (expired) {
			expire();
		}
	});
	return {
		promise,
		expired,
		cleanup: () => {
			settled = true;
			disarm();
			runtime.signal.removeEventListener("abort", onAbort);
		},
	};
}

async function dispatchWithLookup(
	port: AgentPort,
	input: AgentDispatchInput,
	now: () => number,
	runtime: DispatchTaskRuntime,
	signal: AbortSignal,
	timerState: { readonly expired: boolean },
	context: Context,
): Promise<DispatchOutcome> {
	const beforeLookup = finalizePreStep(
		await preStepOutcome(runtime, input, timerState, now, context),
		runtime,
		timerState,
		now,
		input.deadlineAt,
	);
	if (beforeLookup !== undefined) {
		return beforeLookup;
	}
	const looked = await safePortLookup(port, runtime.conversationId, input.operationId, signal, runtime, timerState);
	if (looked.kind === "error") {
		return looked.outcome;
	}
	if (looked.handle !== undefined) {
		return dispatchHandleOutcome(runtime.signal.aborted, looked.handle);
	}
	const beforeSend = finalizePreStep(
		await preStepOutcome(runtime, input, timerState, now, context),
		runtime,
		timerState,
		now,
		input.deadlineAt,
	);
	if (beforeSend !== undefined) {
		return beforeSend;
	}
	return safePortInvoke(port, input, runtime.conversationId, signal, runtime, timerState);
}

type PortLookupResult =
	| { readonly kind: "found"; readonly handle: AgentDispatchHandle | undefined }
	| { readonly kind: "error"; readonly outcome: DispatchOutcome };

async function safePortLookup(
	port: AgentPort,
	instanceId: ConversationId,
	opId: OperationId,
	signal: AbortSignal,
	runtime: DispatchTaskRuntime,
	timerState: { readonly expired: boolean },
): Promise<PortLookupResult> {
	try {
		return { kind: "found", handle: await port.findByOperationId(instanceId, opId, signal) };
	} catch (error: unknown) {
		if (isDurableInfraError(error)) {
			throw error;
		}
		return { kind: "error", outcome: classifyDispatchError(error, runtime.signal.aborted, timerState.expired) };
	}
}

async function safePortInvoke(
	port: AgentPort,
	input: AgentDispatchInput,
	instanceId: ConversationId,
	signal: AbortSignal,
	runtime: DispatchTaskRuntime,
	timerState: { readonly expired: boolean },
): Promise<DispatchOutcome> {
	try {
		const handle = await invokeAgentPort(port, input, instanceId, signal);
		return dispatchHandleOutcome(runtime.signal.aborted, handle);
	} catch (error: unknown) {
		if (isDurableInfraError(error)) {
			throw error;
		}
		return classifyDispatchError(error, runtime.signal.aborted, timerState.expired);
	}
}

function finalizePreStep(
	outcome: DispatchOutcome | undefined,
	runtime: DispatchTaskRuntime,
	timerState: { readonly expired: boolean },
	now: () => number,
	deadlineAt: number,
): DispatchOutcome | undefined {
	return outcome ?? checkPreDispatchState(runtime.signal.aborted, timerState.expired, now(), deadlineAt);
}

async function preStepOutcome(
	runtime: DispatchTaskRuntime,
	input: AgentDispatchInput,
	timerState: { readonly expired: boolean },
	now: () => number,
	context: Context,
): Promise<DispatchOutcome | undefined> {
	const local = checkPreDispatchState(runtime.signal.aborted, timerState.expired, now(), input.deadlineAt);
	if (local !== undefined) {
		return local;
	}
	const durable = await inspectDurablePreStep(runtime, input, context);
	return durable ?? checkPreDispatchState(runtime.signal.aborted, timerState.expired, now(), input.deadlineAt);
}

async function inspectDurablePreStep(
	runtime: DispatchTaskRuntime,
	input: AgentDispatchInput,
	context: Context,
): Promise<DispatchOutcome | undefined> {
	if (await isDispatchAlreadyResolved(runtime, input.operationId, context)) {
		return { kind: "skipped" };
	}
	return inspectDispatchParent(runtime, input, context);
}

async function inspectDispatchParent(
	runtime: DispatchTaskRuntime,
	input: AgentDispatchInput,
	context: Context,
): Promise<DispatchOutcome | undefined> {
	try {
		return await readParentStateOnLine(runtime, input, context);
	} catch (error: unknown) {
		if (isDurableInfraError(error)) {
			throw error;
		}
		if (runtime.signal.aborted || (await isSelfAborted(runtime, context))) {
			return { kind: "aborted" };
		}
		throw error;
	}
}

async function readParentStateOnLine(
	runtime: DispatchTaskRuntime,
	input: AgentDispatchInput,
	context: Context,
): Promise<DispatchOutcome | undefined> {
	let outcome: DispatchOutcome | undefined;
	await runtime.commit(async (tx) => {
		outcome = await evaluateParentPreconditionInTx(tx, input);
		return undefined;
	}, context);
	return outcome;
}

async function evaluateParentPreconditionInTx(tx: Tx, input: AgentDispatchInput): Promise<DispatchOutcome | undefined> {
	const parent = await tx.task(input.parentTaskId);
	if (!isParentAwaitingSettlement(parent, input.operationId)) {
		return { kind: "skipped" };
	}
	return (await isParentCancelling(tx, parent)) ? { kind: "aborted" } : undefined;
}

async function isSelfAborted(runtime: DispatchTaskRuntime, context: Context): Promise<boolean> {
	const self = await runtime.getTask(runtime.taskId, context);
	return self === undefined || self.abortRequested;
}

function isParentAwaitingSettlement(parent: Awaited<ReturnType<Tx["task"]>>, operationId: string): parent is LiveTask {
	return parent?.state.status === "sleeping" && !hasSignalMemo(parent, AgentSettled, operationId);
}

async function isParentCancelling(tx: Tx, parent: LiveTask): Promise<boolean> {
	return parent.abortRequested || (await isOwnerClosed(tx, parent));
}

function dispatchHandleOutcome(aborted: boolean, handle: AgentDispatchHandle): DispatchOutcome {
	return aborted ? { kind: "aborted" } : { kind: "dispatched", handle };
}

function checkPreDispatchState(
	aborted: boolean,
	expired: boolean,
	nowMs: number,
	deadlineAt: number,
): DispatchOutcome | undefined {
	if (aborted) {
		return { kind: "aborted" };
	}
	return expired || nowMs >= deadlineAt ? { kind: "expired" } : undefined;
}

function invokeAgentPort(
	port: AgentPort,
	input: AgentDispatchInput,
	instanceId: ConversationId,
	signal: AbortSignal,
): Promise<AgentDispatchHandle> {
	const request: AgentDispatchRequest = {
		instanceId,
		operationId: input.operationId,
		transition: input.transition,
		binding: input.binding,
		prompt: input.prompt,
		allowedVariants: input.allowedVariants,
		...(input.profile !== undefined ? { profile: input.profile } : {}),
	};
	return input.targetConversationId !== undefined
		? port.send({ ...request, conversationId: input.targetConversationId }, signal)
		: port.spawn(request, signal);
}

function classifyDispatchError(error: unknown, aborted: boolean, expired: boolean): DispatchOutcome {
	if (aborted) {
		return { kind: "aborted" };
	}
	if (expired) {
		return { kind: "expired" };
	}
	const message = redactSecretPatterns(error instanceof Error ? error.message : String(error));
	return { kind: "failed", message: `agent dispatch failed: ${message}` };
}

async function commitDispatchChildOutcome(
	outcome: DispatchOutcome,
	input: AgentDispatchInput,
	runtime: DispatchTaskRuntime,
	context: Context,
): Promise<void> {
	if (outcome.kind === "aborted") {
		return;
	}
	if (outcome.kind === "failed") {
		await commitDispatchFailure(input, outcome.message, runtime, context);
		return;
	}
	if (outcome.kind === "dispatched") {
		await runtime.commit(async (tx) => {
			await updatePendingOpConversation(tx, runtime.conversationId, {
				operationId: input.operationId,
				agentConversationId: outcome.handle.conversationId,
			});
			return { status: "terminal", outcome: { status: "completed", result: null } };
		}, context);
		return;
	}
	await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
}

function commitDispatchFailure(
	input: AgentDispatchInput,
	message: string,
	runtime: DispatchTaskRuntime,
	context: Context,
): Promise<void> {
	return runtime.commit(async (tx) => {
		const parent = await tx.task(input.parentTaskId);
		if (await canSignalDispatchFailure(tx, parent, input.operationId)) {
			await signalDispatchFailureInTx(tx, runtime.conversationId, input, message);
		}
		return { status: "terminal", outcome: { status: "completed", result: null } };
	}, context);
}

async function canSignalDispatchFailure(
	tx: Tx,
	parent: Awaited<ReturnType<Tx["task"]>>,
	operationId: string,
): Promise<boolean> {
	return isParentAwaitingSettlement(parent, operationId) && !(await isParentCancelling(tx, parent));
}

async function signalDispatchFailureInTx(
	tx: Parameters<Parameters<DispatchTaskRuntime["commit"]>[0]>[0],
	conversationId: ConversationId,
	input: AgentDispatchInput,
	message: string,
): Promise<void> {
	const draft = await tx.doc(PendingOpsDoc, conversationId);
	const existing = Object.hasOwn(draft.ops, input.operationId) ? draft.ops[input.operationId] : undefined;
	if (existing !== undefined && existing.delivered !== true) {
		const status = await tx.signal(input.parentTaskId, AgentDispatchFailed, input.operationId, { message });
		if (status === "delivered") {
			existing.dispatchFailed = true;
		}
	}
}

function matchScriptedStep(
	steps: readonly ScriptedAgentStep[],
	request: AgentDispatchRequest,
): AgentResult | undefined {
	for (const step of steps) {
		const matched = evaluateStep(step, request);
		if (matched !== undefined) {
			return matched;
		}
	}
	return undefined;
}

function evaluateStep(step: ScriptedAgentStep, request: AgentDispatchRequest): AgentResult | undefined {
	if (typeof step === "function") {
		return step(request);
	}
	return matchesRule(step, request) ? step.result : undefined;
}

function matchesRule(
	step: Exclude<ScriptedAgentStep, (request: AgentDispatchRequest) => AgentResult | undefined>,
	request: AgentDispatchRequest,
): boolean {
	return (
		matchesField(step.instanceId, request.instanceId) &&
		matchesField(step.operationId, request.operationId) &&
		matchesField(step.transition, request.transition)
	);
}

function matchesField<T>(expected: T | undefined, actual: T): boolean {
	return expected === undefined || expected === actual;
}
