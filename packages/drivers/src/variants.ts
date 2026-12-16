import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { RunningTask, SignalState, SignalToken, TaskOutcome, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import { ReadOnlySession, SessionFailed, StorageRequestError } from "@earendil-works/pi-durable";
import type { Optional, Schema } from "@earendil-works/pi-schema";
import { arr, bool, int, map, nul, num, opt, recursive, str, union } from "@earendil-works/pi-schema";
import type { Token } from "@petrus/petri-net";
import type { Execution, ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import type { SettledOperationMeta } from "./pending-ops.ts";
import { operationId, PendingOpsDoc, settlePendingOp } from "./pending-ops.ts";

/** Recursive pi-schema accepting strictly valid JSON values (rejects `bigint`, `undefined`, functions, `NaN`, etc.). */
export const jsonValueSchema: Schema<JsonValue> = recursive<JsonValue>("petrus.json-value", (self) =>
	union([nul(), bool(), num(), str(), arr(self), map(self)]),
);

/** Shared schema properties for drivers supporting optional timeout and abort variant routing. */
export const timeoutAndAbortSchemaFields: {
	readonly timeoutMs: Optional<Schema<number>>;
	readonly timeoutVariant: Optional<Schema<string>>;
	readonly timeoutValue: Optional<Schema<JsonValue>>;
	readonly abortVariant: Optional<Schema<string>>;
	readonly abortValue: Optional<Schema<JsonValue>>;
} = {
	timeoutMs: opt(int({ minimum: 1 })),
	timeoutVariant: opt(str({ minLength: 1 })),
	timeoutValue: opt(jsonValueSchema),
	abortVariant: opt(str({ minLength: 1 })),
	abortValue: opt(jsonValueSchema),
};

/** Config slice carrying optional timeout routing settings. */
type TimeoutConfigSlice = {
	readonly timeoutVariant?: string;
	readonly timeoutValue?: JsonValue;
};

/** Config slice carrying optional abort routing settings. */
export type AbortConfigSlice = {
	readonly abortVariant?: string;
	readonly abortValue?: JsonValue;
};

/** Returns the sorted variant names declared on `transition`. */
export function declaredVariants(transition: HandlerTransition): readonly string[] {
	return Object.keys(transition.variants).sort();
}

/** Validated signal-driver binding metadata shared by `agent` and `human` drivers. */
export type SignalBindingMeta = {
	readonly nullAccepted: readonly string[];
	readonly variantColourNames: Readonly<Record<string, string>>;
	readonly timeoutVariant: string | undefined;
};

type ExecutionValidatorMeta = {
	readonly taskKind: string;
	readonly transition: HandlerTransition;
};

const executionValidators = new WeakMap<Execution, ExecutionValidatorMeta>();
const validatorsByHost = new WeakMap<object, Map<string, HandlerTransition>>();

/** Associates a bound driver `Execution` with its `(taskKind, transition)` validator for `attachDriverValidators`. */
export function registerExecutionValidator(
	exec: Execution,
	taskKind: string,
	transition: HandlerTransition,
): Execution {
	executionValidators.set(exec, { taskKind, transition });
	return exec;
}

/**
 * Attaches bound driver `executions` to a specific `Harness` (`host`) so `deliverAgentResult` and
 * `deliverHumanDecision` validate signal payloads strictly against that host's own `HandlerTransition`s,
 * isolating concurrent Harnesses or stores even when they share identical namespaces, task IDs, and operation IDs.
 */
export function attachDriverValidators(host: object, executions: readonly Execution[]): void {
	let map = validatorsByHost.get(host);
	if (map === undefined) {
		map = new Map();
		validatorsByHost.set(host, map);
	}
	for (const exec of executions) {
		const meta = executionValidators.get(exec);
		if (meta !== undefined) {
			map.set(meta.taskKind, meta.transition);
		}
	}
}

/** Returns the `HandlerTransition` explicitly attached to `host` for `taskKind`, if any. */
export function lookupHostValidator(host: object, taskKind: string): HandlerTransition | undefined {
	return validatorsByHost.get(host)?.get(taskKind);
}

/** Validates timeout/abort routing config and derives persisted colour-set metadata for a signal driver binding. */
export function prepareSignalDriverBinding(
	transition: HandlerTransition,
	allowed: readonly string[],
	config: TimeoutConfigSlice & AbortConfigSlice,
): SignalBindingMeta {
	const nullAccepted = nullAcceptedVariantsOf(transition, allowed);
	const variantColourNames = variantColourNamesOf(transition, allowed);
	const timeoutVariant = resolveTimeoutVariant(transition, config);
	validateOptionalVariant(transition, config.abortVariant, config.abortValue, "abort");
	return { nullAccepted, variantColourNames, timeoutVariant };
}

/** Returns the subset of `allowed` variants whose colour set accepts `null`. */
function nullAcceptedVariantsOf(transition: HandlerTransition, allowed: readonly string[]): readonly string[] {
	return allowed.filter((name) => {
		const declared = Object.hasOwn(transition.variants, name) ? transition.variants[name] : undefined;
		return declared?.value.contains(null) === true;
	});
}

/** Records each allowed variant's declared colour-set name so delivery rejects mismatched transitions. */
function variantColourNamesOf(
	transition: HandlerTransition,
	allowed: readonly string[],
): Readonly<Record<string, string>> {
	const entries: [string, string][] = [];
	for (const name of allowed) {
		const declared = Object.hasOwn(transition.variants, name) ? transition.variants[name] : undefined;
		if (declared !== undefined) {
			entries.push([name, declared.value.name]);
		}
	}
	return Object.fromEntries(entries);
}

/** Verifies that `variant` is declared on `transition` and accepts `value` in its colour set. */
function requireDeclaredVariant(transition: HandlerTransition, variant: string, value: Token, role: string): void {
	const declared = Object.hasOwn(transition.variants, variant) ? transition.variants[variant] : undefined;
	if (declared === undefined) {
		throw new TypeError(`${transition.id}: ${role} variant "${variant}" is not declared`);
	}
	if (!declared.value.contains(value)) {
		throw new TypeError(`${transition.id}: ${role} value is not in variant "${variant}" colour set`);
	}
}

/** Checks that a runtime `HandlerResult` matches one of `transition`'s declared variants and colour sets. */
export function checkedHandlerResult(transition: HandlerTransition, variant: string, value: Token): HandlerResult {
	requireDeclaredVariant(transition, variant, value, "result");
	return { variant, value };
}

/** Builds the terminal outcome for an aborted driver task, with an optional declared abort result. */
function abortedOutcome(
	transition: HandlerTransition,
	abortVariant: string | undefined,
	abortValue: JsonValue | undefined,
): TaskOutcome<HandlerResult> {
	if (abortVariant === undefined) {
		return { status: "aborted" };
	}
	const value = normalizeValue(abortValue);
	return { status: "aborted", result: checkedHandlerResult(transition, abortVariant, value) };
}

/** Validates an optional abort or timeout variant and value at driver bind time. */
export function validateOptionalVariant(
	transition: HandlerTransition,
	variant: string | undefined,
	value: JsonValue | undefined,
	role: string,
): void {
	if (variant !== undefined) {
		requireDeclaredVariant(transition, variant, normalizeValue(value), role);
	}
}

/** Resolves an explicit timeout variant or falls back to a declared `"timeout"` variant if compatible. */
function resolveTimeoutVariant(transition: HandlerTransition, config: TimeoutConfigSlice): string | undefined {
	if (config.timeoutVariant !== undefined) {
		validateOptionalVariant(transition, config.timeoutVariant, config.timeoutValue, "timeout");
		return config.timeoutVariant;
	}
	const fallback = Object.hasOwn(transition.variants, "timeout") ? transition.variants.timeout : undefined;
	return fallback?.value.contains(normalizeValue(config.timeoutValue)) === true ? "timeout" : undefined;
}

/** Builds the terminal outcome for a timed-out signal driver operation. */
function expiredOutcome(
	transition: HandlerTransition,
	label: string,
	timeoutVariant: string | undefined,
	timeoutValue: JsonValue | undefined,
): TaskOutcome<HandlerResult> {
	if (timeoutVariant !== undefined) {
		return {
			status: "completed",
			result: checkedHandlerResult(transition, timeoutVariant, normalizeValue(timeoutValue)),
		};
	}
	return { status: "failed", error: { message: `${label} timed out` } };
}

type TerminalCommitRuntime<S extends { readonly phase: string }> = Pick<
	TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	"commit" | "conversationId"
>;

type SignalReadRuntime<S extends { readonly phase: string }> = Pick<
	TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	"readSignal" | "signal"
>;

/** Result of reading a signal memo while separating decode/version failures from infrastructure errors. */
export type SafeSignalRead<TValue> =
	| { readonly kind: "absent" }
	| { readonly kind: "expired" }
	| { readonly kind: "value"; readonly value: TValue }
	| { readonly kind: "decode_error"; readonly message: string };

/**
 * Reads `token` for `operationId`, catching signal decode/version/migration errors so callers can settle
 * cleanly and clear `PendingOpsDoc`, while rethrowing storage/session/abort infrastructure errors.
 */
export async function safeReadSignal<S extends { readonly phase: string }, TValue>(
	runtime: SignalReadRuntime<S>,
	token: SignalToken<TValue>,
	operationId: string,
	context: Context,
): Promise<SafeSignalRead<TValue>> {
	try {
		const read = await runtime.readSignal(token, operationId, context);
		return classifySignalState(read);
	} catch (error: unknown) {
		if (isInfrastructureSignalError(error, runtime.signal.aborted, context.abortSignal?.aborted === true)) {
			throw error;
		}
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "decode_error", message };
	}
}

function classifySignalState<TValue>(state: SignalState<TValue> | undefined): SafeSignalRead<TValue> {
	if (state === undefined) {
		return { kind: "absent" };
	}
	return state.kind === "value" ? { kind: "value", value: state.value } : { kind: "expired" };
}

function isInfrastructureSignalError(error: unknown, runtimeAborted: boolean, contextAborted: boolean): boolean {
	if (runtimeAborted || contextAborted) {
		return true;
	}
	return isDurableInfraError(error) || (error instanceof Error && error.name === "AbortError");
}

/** Returns whether `error` is a Pi Durable storage/session infrastructure error rather than a domain fault. */
export function isDurableInfraError(error: unknown): boolean {
	return error instanceof SessionFailed || error instanceof StorageRequestError || error instanceof ReadOnlySession;
}

/** Shared secret-value redaction marker and credential token regexes for shell & agent error/output hygiene. */
export const REDACTED_MARKER = "[REDACTED]";
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\bgh[pousr]_[A-Za-z0-9]{10,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{10,}/g,
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	/\bAIza[A-Za-z0-9_-]{16,}/g,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
];

/** Redacts well-known credential/token patterns (Bearer, GitHub, API keys, Slack) from persisted text. */
export function redactSecretPatterns(text: string): string {
	let redacted = text;
	for (const pattern of SECRET_VALUE_PATTERNS) {
		redacted = redacted.replace(pattern, REDACTED_MARKER);
	}
	return redacted;
}

/** Shared bounded durable-retry parameters for transient Pi Durable storage/session failures. */
export const MAX_INFRA_RETRIES = 5;
export const BASE_INFRA_RETRY_MS = 10;
const MAX_IN_TURN_STORAGE_RETRIES = 3;
const MAX_ABORT_COMMIT_RETRIES = 6;
const MAX_INFRA_BACKOFF_DELAY_MS = BASE_INFRA_RETRY_MS * 2 ** MAX_INFRA_RETRIES;

/** Persisted timeout outcome slice carried inside a sleeping checkpoint across reopen. */
export type PersistedTimeout = {
	readonly timeoutVariant?: string;
	readonly timeoutValue: JsonValue;
};

/** Extracts the persisted timeout fields from a checkpoint carrying `PersistedTimeout`. */
export function persistedTimeoutFrom(source: PersistedTimeout): PersistedTimeout {
	return {
		...(source.timeoutVariant !== undefined ? { timeoutVariant: source.timeoutVariant } : {}),
		timeoutValue: source.timeoutValue,
	};
}

/** Abort routing config snapshotted into a sleeping task checkpoint so reopen preserves original abort handling. */
export type PersistedAbort = {
	readonly abortVariant?: string;
	readonly abortValue: JsonValue;
};

/** Extracts the persisted abort fields from a checkpoint carrying `PersistedAbort`. */
export function persistedAbortFrom(source: PersistedAbort): PersistedAbort {
	return {
		...(source.abortVariant !== undefined ? { abortVariant: source.abortVariant } : {}),
		abortValue: source.abortValue,
	};
}

/** Resolves normalized timeout and abort fallback payloads from signal-driver config. */
export function signalRoutingDefaults(
	timeoutVariant: string | undefined,
	config: TimeoutConfigSlice & AbortConfigSlice,
): { readonly defaultTimeout: PersistedTimeout; readonly defaultAbort: PersistedAbort } {
	const timeoutValue = normalizeValue(config.timeoutValue);
	const abortValue = normalizeValue(config.abortValue);
	return {
		defaultTimeout: { ...(timeoutVariant !== undefined ? { timeoutVariant } : {}), timeoutValue },
		defaultAbort: { ...(config.abortVariant !== undefined ? { abortVariant: config.abortVariant } : {}), abortValue },
	};
}

/** Returns whether `value` is a non-null non-array plain object (`Object.prototype` or null prototype). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

const MAX_BOUNDED_JSON_DEPTH = 64;

type JsonCloneFrame =
	| {
			readonly kind: "array";
			readonly source: readonly unknown[];
			readonly target: JsonValue[];
			readonly depth: number;
			index: number;
	  }
	| {
			readonly kind: "object";
			readonly source: Readonly<Record<string, unknown>>;
			readonly target: Record<string, JsonValue>;
			readonly keys: readonly string[];
			readonly depth: number;
			index: number;
	  };

/**
 * Validates and deep-clones untrusted JSON iteratively with a bounded nesting depth (default 64)
 * so arbitrarily deep payloads fail cleanly instead of overflowing the JavaScript call stack.
 */
export function cloneJsonIterative(
	root: unknown,
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly reason: string } {
	if (root === undefined) {
		return { ok: true, value: null };
	}
	if (isJsonPrimitive(root)) {
		return { ok: true, value: root };
	}
	const rootFrame = createJsonCloneFrame(root, 1);
	return rootFrame === undefined ? { ok: false, reason: "value must be valid JSON" } : drainJsonCloneStack(rootFrame);
}

function drainJsonCloneStack(
	rootFrame: JsonCloneFrame,
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly reason: string } {
	const stack: JsonCloneFrame[] = [rootFrame];
	while (stack.length > 0) {
		const top = stack[stack.length - 1];
		const failure = top === undefined ? undefined : stepJsonCloneFrame(top, stack);
		if (failure !== undefined) {
			return { ok: false, reason: failure };
		}
	}
	return { ok: true, value: rootFrame.target };
}

function stepJsonCloneFrame(frame: JsonCloneFrame, stack: JsonCloneFrame[]): string | undefined {
	if (frame.kind === "array") {
		return stepArrayCloneFrame(frame, stack);
	}
	return stepObjectCloneFrame(frame, stack);
}

/** Returns whether `descriptor` is an enumerable own data descriptor (rejecting accessors and hidden properties). */
export function isEnumerableDataDescriptor(
	descriptor: PropertyDescriptor | undefined,
): descriptor is PropertyDescriptor {
	return descriptor?.enumerable === true && descriptor.get === undefined && descriptor.set === undefined;
}

/** Returns whether `items` is a dense `Array.prototype` array with no extra or symbol properties. */
export function isPlainDenseArray(items: readonly unknown[]): boolean {
	return (
		Object.getPrototypeOf(items) === Array.prototype &&
		Object.getOwnPropertySymbols(items).length === 0 &&
		Object.getOwnPropertyNames(items).length === items.length + 1
	);
}

function stepArrayCloneFrame(
	frame: Extract<JsonCloneFrame, { readonly kind: "array" }>,
	stack: JsonCloneFrame[],
): string | undefined {
	if (frame.index >= frame.source.length) {
		stack.pop();
		return undefined;
	}
	const index = frame.index;
	frame.index += 1;
	const descriptor = Object.getOwnPropertyDescriptor(frame.source, String(index));
	if (!isEnumerableDataDescriptor(descriptor)) {
		return "value must be valid JSON";
	}
	return appendClonedValue(descriptor.value, frame.depth, stack, (cloned) => {
		frame.target.push(cloned);
	});
}

function stepObjectCloneFrame(
	frame: Extract<JsonCloneFrame, { readonly kind: "object" }>,
	stack: JsonCloneFrame[],
): string | undefined {
	if (frame.index >= frame.keys.length) {
		stack.pop();
		return undefined;
	}
	const key = frame.keys[frame.index];
	frame.index += 1;
	if (key === undefined) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
	if (!isEnumerableDataDescriptor(descriptor)) {
		return "value must be valid JSON";
	}
	return appendClonedValue(descriptor.value, frame.depth, stack, (cloned) => {
		Object.defineProperty(frame.target, key, { value: cloned, enumerable: true, writable: true, configurable: true });
	});
}

function appendClonedValue(
	value: unknown,
	parentDepth: number,
	stack: JsonCloneFrame[],
	assign: (cloned: JsonValue) => void,
): string | undefined {
	if (isJsonPrimitive(value)) {
		assign(value);
		return undefined;
	}
	if (parentDepth >= MAX_BOUNDED_JSON_DEPTH) {
		return `value exceeds maximum nesting depth (${String(MAX_BOUNDED_JSON_DEPTH)})`;
	}
	const childFrame = createJsonCloneFrame(value, parentDepth + 1);
	if (childFrame === undefined) {
		return "value must be valid JSON";
	}
	assign(childFrame.target);
	stack.push(childFrame);
	return undefined;
}

function createJsonCloneFrame(value: unknown, depth: number): JsonCloneFrame | undefined {
	if (Array.isArray(value)) {
		return isPlainDenseArray(value) ? { kind: "array", source: value, target: [], depth, index: 0 } : undefined;
	}
	if (isPlainRecord(value) && Object.getOwnPropertySymbols(value).length === 0) {
		return { kind: "object", source: value, target: {}, keys: Object.getOwnPropertyNames(value), depth, index: 0 };
	}
	return undefined;
}

function isJsonPrimitive(value: unknown): value is null | boolean | number | string {
	return (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

type SignalLifecycleOptions<S extends { readonly phase: string }, TValue> = {
	readonly token: SignalToken<TValue>;
	readonly transition: HandlerTransition;
	readonly allowedVariantsFor: (checkpoint: S) => readonly string[];
	readonly timeoutFor: (checkpoint: S) => PersistedTimeout;
	readonly abortFor: (checkpoint: S) => PersistedAbort;
	readonly labelPrefix: string;
	readonly parse: (raw: unknown) => { readonly variant: string; readonly value: Token };
	readonly extractMeta?: (payload: TValue) => Omit<SettledOperationMeta, "settledAt">;
	readonly beforeTerminal?: (
		running: RunningTask<ExecutionInput, S, HandlerResult>,
		runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
		context: Context,
	) => Promise<void>;
	readonly prioritizedFallback?: (
		running: RunningTask<ExecutionInput, S, HandlerResult>,
		runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
		context: Context,
	) => Promise<TaskOutcome<HandlerResult> | undefined>;
	readonly fallbackOutcome?: (
		running: RunningTask<ExecutionInput, S, HandlerResult>,
		runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
		context: Context,
	) => Promise<TaskOutcome<HandlerResult> | undefined>;
	readonly now: () => number;
};

/** Shared settlement and abort phase handlers for signal-based drivers (`agent` and `human`). */
export type SignalLifecycle<S extends { readonly phase: string }> = {
	readonly settle: (
		running: RunningTask<ExecutionInput, S, HandlerResult>,
		runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
		context: Context,
	) => Promise<void>;
	readonly abort: (
		running: RunningTask<ExecutionInput, S, HandlerResult>,
		runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
		context: Context,
	) => Promise<void>;
};

type SignalRetryCheckpoint = { readonly phase: string; readonly retryCount?: number };

/** Builds the shared signal settlement and abort handlers for a signal-based driver task. */
export function createSignalLifecycle<S extends SignalRetryCheckpoint, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
): SignalLifecycle<S> {
	return {
		settle: (running, runtime, context) =>
			finalizeSignalOperation(
				options,
				running,
				runtime,
				() => resolveFallbackOutcome(options, running, runtime, context),
				true,
				context,
			),
		abort: (running, runtime, context) =>
			finalizeSignalOperation(
				options,
				running,
				runtime,
				() => {
					const abort = options.abortFor(running.state.checkpoint);
					return Promise.resolve(abortedOutcome(options.transition, abort.abortVariant, abort.abortValue));
				},
				false,
				context,
			),
	};
}

async function finalizeSignalOperation<S extends SignalRetryCheckpoint, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	resolveFallback: () => Promise<TaskOutcome<HandlerResult>>,
	allowDurableBackoff: boolean,
	context: Context,
): Promise<void> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			await runSignalSettlementOnce(options, running, runtime, resolveFallback, allowDurableBackoff, context);
			return;
		} catch (error: unknown) {
			const retryInTurn = await handleSignalSettlementError({
				options,
				running,
				runtime,
				resolveFallback,
				error,
				attempt,
				allowDurableBackoff,
				context,
			});
			if (!retryInTurn) {
				return;
			}
		}
	}
}

async function runSignalSettlementOnce<S extends SignalRetryCheckpoint, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	resolveFallback: () => Promise<TaskOutcome<HandlerResult>>,
	allowDurableBackoff: boolean,
	context: Context,
): Promise<void> {
	await runBeforeTerminal(options, running, runtime, allowDurableBackoff, context);
	const forced = await options.prioritizedFallback?.(running, runtime, context);
	if (forced !== undefined) {
		await commitSettledOutcome(runtime, running.input.id, forced, options.now(), context);
		return;
	}
	await settleSignalOrFallbackOutcome(options, running, runtime, resolveFallback, context);
}

async function runBeforeTerminal<S extends SignalRetryCheckpoint, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	allowDurableBackoff: boolean,
	context: Context,
): Promise<void> {
	if (options.beforeTerminal === undefined) {
		return;
	}
	if (allowDurableBackoff) {
		await options.beforeTerminal(running, runtime, context);
		return;
	}
	await runBestEffortBeforeTerminal(options.beforeTerminal, running, runtime, context);
}

async function runBestEffortBeforeTerminal<S extends SignalRetryCheckpoint>(
	beforeTerminal: NonNullable<SignalLifecycleOptions<S, unknown>["beforeTerminal"]>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	context: Context,
): Promise<void> {
	try {
		await beforeTerminal(running, runtime, context);
	} catch (error: unknown) {
		if (!isTransientStorageError(error, isAbortedInvocation(runtime, context))) {
			throw error;
		}
	}
}

type SignalSettlementErrorArgs<S extends SignalRetryCheckpoint, TValue> = {
	readonly options: SignalLifecycleOptions<S, TValue>;
	readonly running: RunningTask<ExecutionInput, S, HandlerResult>;
	readonly runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>;
	readonly resolveFallback: () => Promise<TaskOutcome<HandlerResult>>;
	readonly error: unknown;
	readonly attempt: number;
	readonly allowDurableBackoff: boolean;
	readonly context: Context;
};

async function handleSignalSettlementError<S extends SignalRetryCheckpoint, TValue>(
	args: SignalSettlementErrorArgs<S, TValue>,
): Promise<boolean> {
	const { options, running, runtime, error, context } = args;
	const contextAborted = context.abortSignal?.aborted === true;
	if (isTransientStorageError(error, runtime.signal.aborted || contextAborted)) {
		return handleTransientStorageError(args);
	}
	if (!isInfrastructureSignalError(error, runtime.signal.aborted, contextAborted)) {
		await clearPendingOpBeforeFault(runtime, running.input.id, options.now(), context);
	}
	throw error;
}

function isAbortedInvocation(runtime: { readonly signal: AbortSignal }, context: Context): boolean {
	return runtime.signal.aborted || context.abortSignal?.aborted === true;
}

function isTransientStorageError(error: unknown, aborted: boolean): boolean {
	return !aborted && error instanceof StorageRequestError;
}

async function handleTransientStorageError<S extends SignalRetryCheckpoint, TValue>(
	args: SignalSettlementErrorArgs<S, TValue>,
): Promise<boolean> {
	const { options, running, runtime, resolveFallback, error, attempt, allowDurableBackoff, context } = args;
	if (attempt < MAX_IN_TURN_STORAGE_RETRIES) {
		return true;
	}
	if (!allowDurableBackoff) {
		await commitAbortFallbackAfterStorageRetries(options, running, runtime, resolveFallback, error, context);
		return false;
	}
	await commitSettlementBackoff(running, runtime, error, options.now, context);
	return false;
}

async function commitAbortFallbackAfterStorageRetries<S extends SignalRetryCheckpoint, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	resolveFallback: () => Promise<TaskOutcome<HandlerResult>>,
	originalError: unknown,
	context: Context,
): Promise<void> {
	const fallback = await resolveFallback();
	const committed = await tryWithTransientStorageRetries(
		() => settleSignalOrFallbackOutcome(options, running, runtime, () => Promise.resolve(fallback), context),
		runtime,
		MAX_ABORT_COMMIT_RETRIES,
		context,
	);
	if (!committed) {
		throw originalError;
	}
}

async function commitSettlementBackoff<S extends SignalRetryCheckpoint>(
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	error: unknown,
	now: () => number,
	context: Context,
): Promise<void> {
	const retryCount = running.state.checkpoint.retryCount ?? 0;
	if (retryCount >= MAX_INFRA_RETRIES) {
		await settleOrParkExhaustedSettlement(running, runtime, error, now, context);
		return;
	}
	const delayMs = BASE_INFRA_RETRY_MS * 2 ** retryCount;
	await runtime.sleepUntil(now() + delayMs, { ...running.state.checkpoint, retryCount: retryCount + 1 }, context);
}

async function settleOrParkExhaustedSettlement<S extends SignalRetryCheckpoint>(
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	error: unknown,
	now: () => number,
	context: Context,
): Promise<void> {
	const message = redactSecretPatterns(error instanceof Error ? error.message : String(error));
	const outcome: TaskOutcome<HandlerResult> = {
		status: "failed",
		error: { message: `settlement failed after storage retries: ${message}` },
	};
	const committed = await tryWithTransientStorageRetries(
		() => commitSettledOutcome(runtime, running.input.id, outcome, now(), context),
		runtime,
		MAX_IN_TURN_STORAGE_RETRIES,
		context,
	);
	if (!committed) {
		await runtime.sleepUntil(now() + MAX_INFRA_BACKOFF_DELAY_MS, running.state.checkpoint, context);
	}
}

async function tryWithTransientStorageRetries(
	operation: () => Promise<void>,
	runtime: { readonly signal: AbortSignal },
	maxAttempts: number,
	context: Context,
): Promise<boolean> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			await operation();
			return true;
		} catch (error: unknown) {
			rethrowUnlessTransientStorageError(error, runtime, context);
			if (attempt >= maxAttempts) {
				return false;
			}
		}
	}
}

function rethrowUnlessTransientStorageError(
	error: unknown,
	runtime: { readonly signal: AbortSignal },
	context: Context,
): void {
	if (!isTransientStorageError(error, isAbortedInvocation(runtime, context))) {
		throw error;
	}
}

async function clearPendingOpBeforeFault<S extends { readonly phase: string }>(
	runtime: TerminalCommitRuntime<S>,
	opId: string,
	settledAt: number,
	context: Context,
): Promise<void> {
	try {
		await runtime.commit(async (tx: Tx) => {
			await settlePendingOp(tx, runtime.conversationId, operationId(opId), settledAt);
			return undefined;
		}, context);
	} catch {
		// Best-effort cleanup: never mask the original fault if the Session/invocation is already closed or abort-marked.
	}
}

async function settleSignalOrFallbackOutcome<S extends { readonly phase: string }, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	resolveFallback: () => Promise<TaskOutcome<HandlerResult>>,
	context: Context,
): Promise<void> {
	const signal = await safeReadSignal(runtime, options.token, running.input.id, context);
	if (signal.kind === "value" || signal.kind === "decode_error") {
		await commitSignalOutcome(options, running, runtime, signal, context);
		return;
	}
	await commitFallbackOrConcurrentSignal(options, running, runtime, await resolveFallback(), context);
}

function extractSignalMeta<S extends { readonly phase: string }, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	signal: SafeSignalRead<TValue>,
	outcome: TaskOutcome<HandlerResult>,
): Omit<SettledOperationMeta, "settledAt"> | undefined {
	return signal.kind === "value" && outcome.status === "completed" ? options.extractMeta?.(signal.value) : undefined;
}

function commitSignalOutcome<S extends { readonly phase: string }, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	signal: Extract<SafeSignalRead<TValue>, { readonly kind: "value" | "decode_error" }>,
	context: Context,
): Promise<void> {
	const allowed = options.allowedVariantsFor(running.state.checkpoint);
	const outcome = outcomeFromSignal(options.transition, allowed, options.parse, signal, {
		status: "failed",
		error: { message: `${options.labelPrefix} ${running.input.id} missing signal` },
	});
	const meta = extractSignalMeta(options, signal, outcome);
	return commitSettledOutcome(runtime, running.input.id, outcome, options.now(), context, meta);
}

async function commitFallbackOrConcurrentSignal<S extends { readonly phase: string }, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	fallback: TaskOutcome<HandlerResult>,
	context: Context,
): Promise<void> {
	const committed = await commitFallbackUnlessDelivered(runtime, running.input.id, fallback, options.now(), context);
	if (!committed) {
		const delivered = await safeReadSignal(runtime, options.token, running.input.id, context);
		const outcome = outcomeFromSignal(
			options.transition,
			options.allowedVariantsFor(running.state.checkpoint),
			options.parse,
			delivered,
			fallback,
		);
		const meta = extractSignalMeta(options, delivered, outcome);
		await commitSettledOutcome(runtime, running.input.id, outcome, options.now(), context, meta);
	}
}

async function resolveFallbackOutcome<S extends { readonly phase: string }, TValue>(
	options: SignalLifecycleOptions<S, TValue>,
	running: RunningTask<ExecutionInput, S, HandlerResult>,
	runtime: TaskRuntime<ExecutionInput, S, HandlerResult, object>,
	context: Context,
): Promise<TaskOutcome<HandlerResult>> {
	const custom = await options.fallbackOutcome?.(running, runtime, context);
	if (custom !== undefined) {
		return custom;
	}
	const timeout = options.timeoutFor(running.state.checkpoint);
	return expiredOutcome(
		options.transition,
		`${options.labelPrefix} ${running.input.id}`,
		timeout.timeoutVariant,
		timeout.timeoutValue,
	);
}

function outcomeFromSignal<TValue>(
	transition: HandlerTransition,
	allowedVariants: readonly string[],
	parse: (raw: unknown) => { readonly variant: string; readonly value: Token },
	signal: SafeSignalRead<TValue>,
	fallback: TaskOutcome<HandlerResult>,
): TaskOutcome<HandlerResult> {
	if (signal.kind === "decode_error") {
		return { status: "failed", error: { message: signal.message } };
	}
	if (signal.kind === "value") {
		return safeSignalOutcome(transition, allowedVariants, parse, signal.value);
	}
	return fallback;
}

/**
 * Atomically commits a fallback outcome (`failed` or `timeout`) ONLY if no concurrent delivery marked
 * `PendingOpsDoc.ops[operationId].delivered === true`; returns `false` without mutating state otherwise.
 */
async function commitFallbackUnlessDelivered<S extends { readonly phase: string }>(
	runtime: TerminalCommitRuntime<S>,
	opId: string,
	outcome: TaskOutcome<HandlerResult>,
	settledAt: number,
	context: Context,
): Promise<boolean> {
	let committed = false;
	await runtime.commit(async (tx: Tx) => {
		const draft = await tx.doc(PendingOpsDoc, runtime.conversationId);
		if (draft.ops[opId]?.delivered === true) {
			return undefined;
		}
		await settlePendingOp(tx, runtime.conversationId, operationId(opId), settledAt);
		committed = true;
		return { status: "terminal", outcome };
	}, context);
	return committed;
}

/**
 * Validates a woken signal payload against `parse`, `allowedVariants`, and the target variant's colour set.
 * Returns a terminal `failed` outcome for invalid payloads/variants so `PendingOpsDoc` clears atomically,
 * while letting `ColourSet.contains(...)` exceptions propagate as task faults with diagnostic reports.
 */
function safeSignalOutcome(
	transition: HandlerTransition,
	allowedVariants: readonly string[],
	parse: (raw: unknown) => { readonly variant: string; readonly value: Token },
	raw: unknown,
): TaskOutcome<HandlerResult> {
	let payload: { readonly variant: string; readonly value: Token };
	try {
		payload = parse(raw);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		return { status: "failed", error: { message } };
	}
	if (!allowedVariants.includes(payload.variant)) {
		return {
			status: "failed",
			error: { message: `${transition.id}: variant "${payload.variant}" is not allowed for this operation` },
		};
	}
	return validateSignalVariantOutcome(transition, payload.variant, payload.value);
}

function validateSignalVariantOutcome(
	transition: HandlerTransition,
	variant: string,
	value: Token,
): TaskOutcome<HandlerResult> {
	const declared = Object.hasOwn(transition.variants, variant) ? transition.variants[variant] : undefined;
	if (declared === undefined) {
		return { status: "failed", error: { message: `${transition.id}: result variant "${variant}" is not declared` } };
	}
	if (!declared.value.contains(value)) {
		return {
			status: "failed",
			error: { message: `${transition.id}: result value is not in variant "${variant}" colour set` },
		};
	}
	return { status: "completed", result: { variant, value } };
}

/** Commits a terminal outcome while clearing the operation from `PendingOpsDoc` in the same transaction. */
function commitSettledOutcome<S extends { readonly phase: string }>(
	runtime: TerminalCommitRuntime<S>,
	opId: string,
	outcome: TaskOutcome<HandlerResult>,
	settledAt: number,
	context: Context,
	meta?: Omit<SettledOperationMeta, "settledAt">,
): Promise<void> {
	return runtime.commit(async (tx: Tx) => {
		await settlePendingOp(tx, runtime.conversationId, operationId(opId), settledAt, meta);
		return { status: "terminal", outcome };
	}, context);
}

/** Commits a terminal abort outcome without touching `PendingOpsDoc` (for non-signal drivers). */
export function commitDirectAbort<S extends { readonly phase: string }>(
	runtime: Pick<TaskRuntime<ExecutionInput, S, HandlerResult, object>, "commit">,
	transition: HandlerTransition,
	config: AbortConfigSlice,
	context: Context,
): Promise<void> {
	return runtime.commit(
		() => ({
			status: "terminal",
			outcome: abortedOutcome(transition, config.abortVariant, config.abortValue),
		}),
		context,
	);
}

/** Returns a safe JSON copy of `value`, defaulting `undefined` to `null`. */
export function normalizeValue(value: JsonValue | undefined): JsonValue {
	const candidate = value === undefined ? null : value;
	if (!isJsonValue(candidate)) {
		throw new TypeError("driver result value must be valid JSON");
	}
	return copyJson(candidate);
}

/** Builds an injective Pi Durable task name scoped to driver kind, namespace, and transition. */
export function driverTaskName(namespace: string, kind: string, transitionId: string): string {
	return JSON.stringify(["petrus.driver", kind, namespace, transitionId]);
}

/** Shared timer seam surface from Pi Durable's `TaskRuntime`. */
type TimerSeam = {
	readonly setTimer: (callback: () => void, delayMs: number) => () => void;
};

const MAX_DEADLINE_TIMER_ATTEMPTS = 32;
const MAX_TIMER_SLICE_MS = 2_147_483_647;

type DeadlineTimerState = {
	attemptsLeft: number;
	disarm: () => void;
	sliceTargetAt: number;
	isSliced: boolean;
};

/**
 * Arms a bounded deadline timer sharing one attempt budget across initial arming and early-fire re-arms.
 * Clamps individual timer slices to `2_147_483_647` ms (32-bit timer limit), refreshes the attempt budget
 * when a full slice elapses cleanly, re-arms only when drift exceeds 1ms, and never leaves an overshooting timer armed.
 */
export function armManagedDeadlineTimer(
	runtime: TimerSeam,
	deadlineAt: number,
	now: () => number,
	onExpired: () => void,
): { readonly disarm: () => void; readonly expired: boolean } {
	let active = true;
	const state: DeadlineTimerState = {
		attemptsLeft: MAX_DEADLINE_TIMER_ATTEMPTS,
		disarm: () => undefined,
		sliceTargetAt: deadlineAt,
		isSliced: false,
	};
	const onTimer = (): void => {
		if (!active) {
			return;
		}
		const current = now();
		refreshSlicedBudget(state, current);
		if (current >= deadlineAt || !armUntilSettled(runtime, onTimer, deadlineAt, now, state)) {
			active = false;
			onExpired();
		}
	};
	const armed = armUntilSettled(runtime, onTimer, deadlineAt, now, state);
	return {
		disarm: () => {
			active = false;
			state.disarm();
		},
		expired: !armed,
	};
}

function refreshSlicedBudget(state: DeadlineTimerState, current: number): void {
	if (state.isSliced && current >= state.sliceTargetAt) {
		state.attemptsLeft = MAX_DEADLINE_TIMER_ATTEMPTS;
	}
}

function armUntilSettled(
	runtime: TimerSeam,
	onTimer: () => void,
	deadlineAt: number,
	now: () => number,
	state: DeadlineTimerState,
): boolean {
	while (state.attemptsLeft > 0) {
		const outcome = tryArmOnce(runtime, onTimer, deadlineAt, now, state);
		if (outcome !== "retry") {
			return outcome === "armed";
		}
	}
	return false;
}

function tryArmOnce(
	runtime: TimerSeam,
	onTimer: () => void,
	deadlineAt: number,
	now: () => number,
	state: DeadlineTimerState,
): "armed" | "expired" | "retry" {
	const before = now();
	const remaining = deadlineAt - before;
	if (remaining <= 0) {
		return "expired";
	}
	const slice = Math.min(remaining, MAX_TIMER_SLICE_MS);
	state.attemptsLeft -= 1;
	state.isSliced = slice < remaining;
	state.sliceTargetAt = before + slice;
	const disarm = runtime.setTimer(onTimer, slice);
	return settleArmAttempt(runtime, onTimer, disarm, before, slice, deadlineAt, now, state);
}

function settleArmAttempt(
	runtime: TimerSeam,
	onTimer: () => void,
	disarm: () => void,
	before: number,
	delay: number,
	deadlineAt: number,
	now: () => number,
	state: DeadlineTimerState,
): "armed" | "expired" | "retry" {
	const after = now();
	if (after >= deadlineAt) {
		disarm();
		return "expired";
	}
	if (after + delay - deadlineAt < 1) {
		state.disarm = disarm;
		return "armed";
	}
	disarm();
	if (state.attemptsLeft > 0) {
		return "retry";
	}
	return armFinalCompensatedTimer(runtime, onTimer, deadlineAt, after, Math.max(0, after - before), now, state);
}

function armFinalCompensatedTimer(
	runtime: TimerSeam,
	onTimer: () => void,
	deadlineAt: number,
	after: number,
	drift: number,
	now: () => number,
	state: DeadlineTimerState,
): "armed" | "expired" {
	const remaining = deadlineAt - after;
	const finalDelay = Math.min(Math.max(0, remaining - drift), MAX_TIMER_SLICE_MS);
	state.isSliced = finalDelay < remaining;
	state.sliceTargetAt = after + finalDelay;
	const disarm = runtime.setTimer(onTimer, finalDelay);
	const settledAt = now();
	if (settledAt >= deadlineAt || settledAt + finalDelay > deadlineAt) {
		disarm();
		return "expired";
	}
	state.disarm = disarm;
	return "armed";
}
