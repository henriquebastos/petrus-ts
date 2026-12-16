import type { JsonValue } from "@earendil-works/chord/json";
import { boundOutput, utf8ByteLength } from "@earendil-works/chord/output";
import type { ConversationId, Task, TaskOutcome } from "@earendil-works/pi-durable";
import { defineTask } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import type { ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import type { ArtifactId, ArtifactStore } from "./artifacts.ts";
import { artifactId, putArtifactInTx } from "./artifacts.ts";
import type { DriverExtension } from "./contract.ts";
import { defineDriver } from "./contract.ts";
import { operationId } from "./pending-ops.ts";
import type { ShellCommand, ShellCommandResult, ShellRunner } from "./ports.ts";
import { renderTemplate } from "./template.ts";
import {
	armManagedDeadlineTimer,
	cloneJsonIterative,
	commitDirectAbort,
	driverTaskName,
	jsonValueSchema,
	REDACTED_MARKER,
	redactSecretPatterns,
	validateOptionalVariant,
} from "./variants.ts";

/** Default timeout (120 seconds) for bounded shell commands. */
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;

/** Default maximum inline output size (64 KiB); full output is stored in `ArtifactStore`. */
export const DEFAULT_SHELL_MAX_INLINE_BYTES = 65_536;

/** Default maximum inline output lines. */
export const DEFAULT_SHELL_MAX_INLINE_LINES = 1_000;

/** Default grace window (200 ms) after timeout cancellation for cooperative runners to flush output before fallback. */
export const DEFAULT_SHELL_KILL_GRACE_MS = 200;

/** Structured value produced by the `shell` driver when accepted by the target variant's colour set. */
export type ShellOutputValue = {
	readonly exitCode: number | null;
	readonly output: string;
	readonly truncated: boolean;
	readonly droppedBytes: number;
	readonly droppedLines: number;
	readonly artifactId: ArtifactId;
};

/** Configuration for the built-in `shell` driver. */
export type ShellDriverConfig = {
	readonly command: string;
	readonly args?: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly envAllowlist?: readonly string[];
	readonly timeoutMs?: number;
	readonly killGraceMs?: number;
	readonly maxInlineBytes?: number;
	readonly maxInlineLines?: number;
	readonly retain?: "head" | "tail";
	readonly parseJsonStdout?: boolean;
	readonly okVariant?: string;
	readonly failVariant?: string;
	readonly timeoutVariant?: string;
	readonly abortVariant?: string;
	readonly abortValue?: JsonValue;
};

/** Closed pi-schema validating `ShellDriverConfig`. */
export const shellConfigSchema: Schema<ShellDriverConfig> = obj({
	command: str({ minLength: 1 }),
	args: opt(arr(str())),
	cwd: opt(str({ minLength: 1 })),
	env: opt(map(str())),
	envAllowlist: opt(arr(str({ minLength: 1 }))),
	timeoutMs: opt(int({ minimum: 1 })),
	killGraceMs: opt(int({ minimum: 0 })),
	maxInlineBytes: opt(int({ minimum: 1, maximum: DEFAULT_SHELL_MAX_INLINE_BYTES })),
	maxInlineLines: opt(int({ minimum: 1 })),
	retain: opt(oneOf(["head", "tail"])),
	parseJsonStdout: opt(bool()),
	okVariant: opt(str({ minLength: 1 })),
	failVariant: opt(str({ minLength: 1 })),
	timeoutVariant: opt(str({ minLength: 1 })),
	abortVariant: opt(str({ minLength: 1 })),
	abortValue: opt(jsonValueSchema),
});

const jsonStdoutEnvelopeSchema = obj({
	variant: str({ minLength: 1 }),
	value: opt(unknown()),
});

const validateJsonStdoutEnvelope = compile(jsonStdoutEnvelopeSchema);

type ShellCheckpoint = { readonly phase: "run" };

type ShellVariants = {
	readonly ok: string;
	readonly fail: string | undefined;
	readonly timeout: string | undefined;
};

/**
 * Built-in Pi Durable `shell` driver executing commands outside transactions with cancellation,
 * timeout, `boundOutput` truncation (64 KiB inline), and full output archival in `ArtifactStore`.
 */
export const shellDriver: DriverExtension = defineDriver<ShellDriverConfig>({
	kind: "shell",
	configSchema: shellConfigSchema,
	bind: (transition, config, env) => {
		const runner = env.shellRunner;
		if (runner === undefined) {
			throw new Error(`shell driver for "${transition.id}" requires env.shellRunner`);
		}
		const variants = resolveShellVariants(transition, config);
		validateOptionalVariant(transition, config.abortVariant, config.abortValue, "abort");
		const task = buildShellTask({
			name: driverTaskName(env.namespace, "shell", transition.id),
			transition,
			config,
			runner,
			variants,
			artifacts: env.artifacts,
			now: () => env.clock.now(),
		});
		return execution(transition, task);
	},
});

type ShellTaskParams = {
	readonly name: string;
	readonly transition: HandlerTransition;
	readonly config: ShellDriverConfig;
	readonly runner: ShellRunner;
	readonly variants: ShellVariants;
	readonly artifacts: ArtifactStore | undefined;
	readonly now: () => number;
};

function resolveOutputLimits(config: ShellDriverConfig): {
	readonly maxInlineBytes: number;
	readonly maxInlineLines: number;
	readonly retain: "head" | "tail";
} {
	return {
		maxInlineBytes: Math.min(config.maxInlineBytes ?? DEFAULT_SHELL_MAX_INLINE_BYTES, DEFAULT_SHELL_MAX_INLINE_BYTES),
		maxInlineLines: config.maxInlineLines ?? DEFAULT_SHELL_MAX_INLINE_LINES,
		retain: config.retain ?? "tail",
	};
}

function buildShellTask(params: ShellTaskParams): Task<ExecutionInput, ShellCheckpoint, HandlerResult, object> {
	const { name, transition, config, runner, variants, artifacts, now } = params;
	const timeoutMs = config.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
	const killGraceMs = config.killGraceMs ?? DEFAULT_SHELL_KILL_GRACE_MS;
	const { maxInlineBytes, maxInlineLines, retain } = resolveOutputLimits(config);

	return defineTask<ExecutionInput, ShellCheckpoint, HandlerResult>({
		name,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (running, runtime, context) => {
				const execution = await runBoundedCommand(
					runner,
					config,
					running.input,
					timeoutMs,
					killGraceMs,
					now,
					runtime,
				);
				if (execution === undefined) {
					return;
				}
				const prepared = prepareRedactedShellResult(transition, config, execution, maxInlineBytes);
				const fullOutput = combineStreams(prepared.stdout, prepared.stderr);
				const slice = boundOutput(fullOutput, { maxBytes: maxInlineBytes, maxLines: maxInlineLines, retain });
				const requestedId = artifactId(`shell:${running.input.id}:output`);
				const outputAbandoned = execution.raw.outputAbandoned === true;
				const truncated = outputAbandoned || slice.droppedBytes > 0 || slice.droppedLines > 0;
				await runtime.commit(async (tx) => {
					const artifactInput = {
						id: requestedId,
						kind: "shell-output",
						content: fullOutput,
						metadata: {
							exitCode: execution.raw.exitCode,
							timedOut: execution.raw.timedOut === true,
							truncated,
							...(outputAbandoned ? { outputAbandoned: true } : {}),
							droppedBytes: slice.droppedBytes,
							droppedLines: slice.droppedLines,
						},
						createdAt: now(),
					};
					const storedId =
						artifacts !== undefined
							? await artifacts.putInTx(tx, runtime.conversationId, artifactInput)
							: await putArtifactInTx(tx, runtime.conversationId, artifactInput);
					const shellValue: ShellOutputValue = {
						exitCode: execution.raw.exitCode,
						output: slice.text,
						truncated,
						droppedBytes: slice.droppedBytes,
						droppedLines: slice.droppedLines,
						artifactId: storedId,
					};
					const outcome = classifyShellOutcome({
						transition,
						config,
						variants,
						raw: execution.raw,
						preparedJson: prepared.json,
						shellValue,
					});
					return { status: "terminal", outcome };
				}, context);
			},
		},
		abort: (_running, runtime, context) => commitDirectAbort(runtime, transition, config, context),
	});
}

type TimerAndSignal = {
	readonly conversationId: ConversationId;
	readonly signal: AbortSignal;
	readonly setTimer: (callback: () => void, delayMs: number) => () => void;
};

type BoundedShellResult = ShellCommandResult & {
	readonly outputAbandoned?: boolean;
};

type BoundedShellExecution = {
	readonly raw: BoundedShellResult;
	readonly env: Readonly<Record<string, string>> | undefined;
};

async function runBoundedCommand(
	runner: ShellRunner,
	config: ShellDriverConfig,
	input: ExecutionInput,
	timeoutMs: number,
	killGraceMs: number,
	now: () => number,
	runtime: TimerAndSignal,
): Promise<BoundedShellExecution | undefined> {
	if (runtime.signal.aborted) {
		return undefined;
	}
	const deadlineAt = now() + timeoutMs;
	const controller = new AbortController();
	const state = { timedOut: false };
	const command = buildShellCommand(config, input, runtime.conversationId, timeoutMs, controller.signal);
	const raw = await raceShellExecution(runner, command, runtime, controller, state, deadlineAt, killGraceMs, now);
	return raw === undefined ? undefined : { raw, env: command.env };
}

async function raceShellExecution(
	runner: ShellRunner,
	command: ShellCommand,
	runtime: TimerAndSignal,
	controller: AbortController,
	state: { timedOut: boolean },
	deadlineAt: number,
	killGraceMs: number,
	now: () => number,
): Promise<BoundedShellResult | undefined> {
	const raceState = {
		settled: false,
		disarmDeadline: (): void => undefined,
		disarmGrace: (): void => undefined,
		onAbort: (): void => undefined,
		expired: false,
	};
	const limit = createShellLimitPromise(runtime, controller, state, raceState, deadlineAt, killGraceMs, now);
	try {
		const preRun = checkShellPreRun(runtime.signal.aborted, raceState.expired || state.timedOut, now(), deadlineAt);
		if (preRun !== undefined) {
			return preRun.result;
		}
		const work = executeWithTimeout(runner, command, runtime.signal, state, deadlineAt, now);
		// Suppress late rejections if the runner ignores AbortSignal and fails after timeout/abort wins the race.
		work.catch(() => undefined);
		return await Promise.race([work, limit]);
	} finally {
		raceState.settled = true;
		raceState.disarmDeadline();
		raceState.disarmGrace();
		runtime.signal.removeEventListener("abort", raceState.onAbort);
	}
}

type ShellRaceState = {
	settled: boolean;
	disarmDeadline: () => void;
	disarmGrace: () => void;
	onAbort: () => void;
	expired: boolean;
};

function createShellLimitPromise(
	runtime: TimerAndSignal,
	controller: AbortController,
	state: { timedOut: boolean },
	raceState: ShellRaceState,
	deadlineAt: number,
	killGraceMs: number,
	now: () => number,
): Promise<BoundedShellResult | undefined> {
	return new Promise<BoundedShellResult | undefined>((resolve) => {
		const resolveAfterMicrotasks = (shouldResolve: () => boolean, value: BoundedShellResult | undefined): void => {
			// Yield two microtasks so a runner resolving synchronously inside controller.abort(...) always wins.
			void Promise.resolve()
				.then(() => Promise.resolve())
				.then(() => {
					if (shouldResolve()) {
						resolve(value);
					}
				});
		};
		const triggerTimeout = (): void => {
			if (raceState.settled || state.timedOut) {
				return;
			}
			state.timedOut = true;
			const graceDeadlineAt = now() + killGraceMs;
			controller.abort("timeout");
			if (!runtime.signal.aborted) {
				armShellGrace(runtime, raceState, graceDeadlineAt, now, () => {
					resolveAfterMicrotasks(() => !raceState.settled && !runtime.signal.aborted, timedOutShellResult(true));
				});
			}
		};
		raceState.onAbort = (): void => {
			if (raceState.settled) {
				return;
			}
			raceState.disarmDeadline();
			raceState.disarmGrace();
			const graceDeadlineAt = now() + killGraceMs;
			controller.abort("aborted");
			armShellGrace(runtime, raceState, graceDeadlineAt, now, () => {
				resolveAfterMicrotasks(() => !raceState.settled, undefined);
			});
		};
		runtime.signal.addEventListener("abort", raceState.onAbort, { once: true });
		const armed = armManagedDeadlineTimer(runtime, deadlineAt, now, triggerTimeout);
		raceState.disarmDeadline = armed.disarm;
		raceState.expired = armed.expired;
	});
}

function armShellGrace(
	runtime: TimerAndSignal,
	raceState: ShellRaceState,
	graceDeadlineAt: number,
	now: () => number,
	onExpired: () => void,
): void {
	const grace = armManagedDeadlineTimer(runtime, graceDeadlineAt, now, onExpired);
	raceState.disarmGrace = grace.disarm;
	if (grace.expired) {
		onExpired();
	}
}

function checkShellPreRun(
	aborted: boolean,
	timedOut: boolean,
	nowMs: number,
	deadlineAt: number,
): { readonly result: BoundedShellResult | undefined } | undefined {
	if (aborted) {
		return { result: undefined };
	}
	return timedOut || nowMs >= deadlineAt ? { result: timedOutShellResult(false) } : undefined;
}

async function executeWithTimeout(
	runner: ShellRunner,
	command: ShellCommand,
	taskSignal: AbortSignal,
	state: { readonly timedOut: boolean },
	deadlineAt: number,
	now: () => number,
): Promise<BoundedShellResult | undefined> {
	try {
		const result = await runner.run(command);
		return finalizeCommandResult(result, taskSignal.aborted, state.timedOut || now() >= deadlineAt);
	} catch (error: unknown) {
		return handleCommandError(error, command.env, taskSignal.aborted, state.timedOut || now() >= deadlineAt);
	}
}

function finalizeCommandResult(
	result: ShellCommandResult,
	aborted: boolean,
	timedOut: boolean,
): ShellCommandResult | undefined {
	if (aborted) {
		return undefined;
	}
	return {
		exitCode: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
		timedOut: result.timedOut === true || timedOut,
	};
}

function handleCommandError(
	error: unknown,
	env: Readonly<Record<string, string>> | undefined,
	aborted: boolean,
	timedOut: boolean,
): BoundedShellResult | undefined {
	if (aborted) {
		return undefined;
	}
	if (timedOut) {
		return timedOutShellResult(true);
	}
	throw sanitizeShellRunnerError(error, env);
}

function sanitizeShellRunnerError(error: unknown, env: Readonly<Record<string, string>> | undefined): Error {
	const sets = collectSecretEnvValues(env);
	const rawMessage = error instanceof Error ? error.message : String(error);
	const redactedMessage = redactTextWithJsonLiterals(rawMessage, sets);
	const sanitized = new Error(redactedMessage);
	sanitized.name = error instanceof Error ? error.name : "Error";
	sanitized.stack = `${sanitized.name}: ${redactedMessage}`;
	return sanitized;
}

function timedOutShellResult(outputAbandoned: boolean): BoundedShellResult {
	return {
		exitCode: null,
		stdout: "",
		stderr: "",
		timedOut: true,
		...(outputAbandoned ? { outputAbandoned: true } : {}),
	};
}

function buildShellCommand(
	config: ShellDriverConfig,
	input: ExecutionInput,
	instanceId: ConversationId,
	timeoutMs: number,
	signal: AbortSignal,
): ShellCommand {
	const env = filterShellEnv(config.env, config.envAllowlist);
	return {
		instanceId,
		operationId: operationId(input.id),
		transition: input.transition,
		binding: input.binding,
		command: renderTemplate(config.command, input.binding),
		args: (config.args ?? []).map((arg) => renderTemplate(arg, input.binding)),
		...(config.cwd !== undefined ? { cwd: renderTemplate(config.cwd, input.binding) } : {}),
		...(env !== undefined ? { env } : {}),
		timeoutMs,
		signal,
	};
}

function filterShellEnv(
	env: Readonly<Record<string, string>> | undefined,
	allowlist: readonly string[] | undefined,
): Record<string, string> | undefined {
	if (env === undefined) {
		return undefined;
	}
	const allowed = new Set(allowlist ?? []);
	return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key)));
}

type PreparedJsonEnvelope =
	| { readonly ok: true; readonly variant: string; readonly value: JsonValue }
	| { readonly ok: false; readonly message: string };

type PreparedRedactedShellResult = {
	readonly stdout: string;
	readonly stderr: string;
	readonly json?: PreparedJsonEnvelope;
};

type ClassifyShellArgs = {
	readonly transition: HandlerTransition;
	readonly config: ShellDriverConfig;
	readonly variants: ShellVariants;
	readonly raw: ShellCommandResult;
	readonly preparedJson: PreparedJsonEnvelope | undefined;
	readonly shellValue: ShellOutputValue;
};

function classifyShellOutcome(args: ClassifyShellArgs): TaskOutcome<HandlerResult> {
	const { transition, config, variants, raw, preparedJson, shellValue } = args;
	if (raw.timedOut === true) {
		return shellVariantOutcome(transition, variants.timeout, shellValue, "shell command timed out");
	}
	if (raw.exitCode === 0) {
		return config.parseJsonStdout === true
			? parseJsonStdoutOutcome(transition, variants.fail, preparedJson, shellValue)
			: shellVariantOutcome(transition, variants.ok, shellValue, "shell ok variant unavailable");
	}
	return shellVariantOutcome(
		transition,
		variants.fail,
		shellValue,
		`shell command failed with exit code ${String(raw.exitCode)}`,
	);
}

function shellVariantOutcome(
	transition: HandlerTransition,
	variant: string | undefined,
	shellValue: ShellOutputValue,
	fallbackMessage: string,
): TaskOutcome<HandlerResult> {
	if (variant === undefined) {
		return { status: "failed", error: { message: boundErrorText(fallbackMessage), detail: shellValue } };
	}
	return fitShellOutcome(transition, variant, shellValue);
}

function fitShellOutcome(
	transition: HandlerTransition,
	variantName: string,
	shellValue: ShellOutputValue,
): TaskOutcome<HandlerResult> {
	const declared = Object.hasOwn(transition.variants, variantName) ? transition.variants[variantName] : undefined;
	if (declared !== undefined) {
		const fitted = fitDeclaredShellValue(variantName, declared.value, shellValue);
		if (fitted !== undefined) {
			return { status: "completed", result: fitted };
		}
	}
	return {
		status: "failed",
		error: {
			message: boundErrorText(
				`${transition.id}: variant "${variantName}" accepts neither ShellOutputValue nor null`,
			),
			detail: { artifactId: shellValue.artifactId },
		},
	};
}

function fitDeclaredShellValue(
	variantName: string,
	colourSet: HandlerTransition["variants"][string]["value"],
	shellValue: ShellOutputValue,
): HandlerResult | undefined {
	if (colourSet.contains(shellValue)) {
		return { variant: variantName, value: shellValue };
	}
	return colourSet.contains(null) ? { variant: variantName, value: null } : undefined;
}

function boundErrorText(text: string, maxChars = 128): string {
	return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

function parseJsonStdoutOutcome(
	transition: HandlerTransition,
	failVariant: string | undefined,
	preparedJson: PreparedJsonEnvelope | undefined,
	shellValue: ShellOutputValue,
): TaskOutcome<HandlerResult> {
	if (preparedJson === undefined) {
		return shellVariantOutcome(transition, failVariant, shellValue, `${transition.id}: missing shell JSON stdout`);
	}
	if (!preparedJson.ok) {
		return shellVariantOutcome(transition, failVariant, shellValue, preparedJson.message);
	}
	const matched = matchJsonStdoutVariant(transition, preparedJson.variant, preparedJson.value);
	return matched.ok
		? { status: "completed", result: matched.result }
		: shellVariantOutcome(transition, failVariant, shellValue, matched.message);
}

type JsonStdoutExtraction =
	| { readonly ok: true; readonly result: HandlerResult }
	| { readonly ok: false; readonly message: string };

function extractRawJsonEnvelope(
	transition: HandlerTransition,
	stdout: string,
	maxInlineBytes: number,
): PreparedJsonEnvelope {
	const stdoutBytes = utf8ByteLength(stdout);
	if (stdoutBytes > maxInlineBytes) {
		return {
			ok: false,
			message: `${transition.id}: shell JSON stdout (${String(stdoutBytes)} bytes) exceeds maxInlineBytes (${String(maxInlineBytes)})`,
		};
	}
	const parsed = parseJsonText(transition.id, stdout);
	if (!parsed.ok) {
		return parsed;
	}
	return validateRawJsonEnvelope(transition, parsed.value);
}

function validateRawJsonEnvelope(transition: HandlerTransition, raw: unknown): PreparedJsonEnvelope {
	const checked = validateJsonStdoutEnvelope.validate(raw);
	if (!checked.ok) {
		const details = checked.errors.map((error) => `${error.path || "<root>"}: ${error.message}`).join("; ");
		return { ok: false, message: `${transition.id}: shell JSON stdout mismatch: ${details}` };
	}
	if (!Object.hasOwn(transition.variants, checked.value.variant)) {
		return { ok: false, message: `${transition.id}: result variant "${checked.value.variant}" is not declared` };
	}
	const cloned = cloneJsonIterative(checked.value.value);
	return cloned.ok
		? { ok: true, variant: checked.value.variant, value: cloned.value }
		: { ok: false, message: `${transition.id}: shell JSON stdout ${cloned.reason}` };
}

function parseJsonText(
	transitionId: string,
	stdout: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
	try {
		return { ok: true, value: JSON.parse(stdout) };
	} catch {
		return { ok: false, message: `${transitionId}: invalid shell JSON stdout` };
	}
}

function matchJsonStdoutVariant(
	transition: HandlerTransition,
	variant: string,
	value: JsonValue,
): JsonStdoutExtraction {
	const declared = Object.hasOwn(transition.variants, variant) ? transition.variants[variant] : undefined;
	if (declared === undefined) {
		return { ok: false, message: `${transition.id}: result variant "${variant}" is not declared` };
	}
	// Let exceptions thrown by custom colour-set predicates propagate so predicate bugs fail the task instead of routing to `fail`.
	if (!declared.value.contains(value)) {
		return { ok: false, message: `${transition.id}: result value is not in variant "${variant}" colour set` };
	}
	return { ok: true, result: { variant, value } };
}

function resolveShellVariants(transition: HandlerTransition, config: ShellDriverConfig): ShellVariants {
	const ok = config.okVariant ?? "ok";
	if (config.parseJsonStdout !== true && !Object.hasOwn(transition.variants, ok)) {
		throw new TypeError(`${transition.id}: shell ok variant "${ok}" is not declared`);
	}
	const fail = resolveNamedOrOptional(transition, config.failVariant, "fail", "fail");
	const timeout = resolveNamedOrOptional(transition, config.timeoutVariant, "timeout", "timeout") ?? fail;
	return { ok, fail, timeout };
}

function resolveNamedOrOptional(
	transition: HandlerTransition,
	explicit: string | undefined,
	defaultName: string,
	role: string,
): string | undefined {
	if (explicit !== undefined) {
		if (!Object.hasOwn(transition.variants, explicit)) {
			throw new TypeError(`${transition.id}: shell ${role} variant "${explicit}" is not declared`);
		}
		return explicit;
	}
	return Object.hasOwn(transition.variants, defaultName) ? defaultName : undefined;
}

function combineStreams(stdout: string, stderr: string): string {
	if (stdout === "") {
		return stderr;
	}
	return stderr === "" ? stdout : `${stdout}\n${stderr}`;
}

const SECRET_ENV_KEY_RE =
	/(?:^|[_-])(?:(?:api|access|private|signing|auth|session)[_-]?key|(?:client|auth|session)[_-]?secret|secret|token|password|passwd|authorization|auth[_-]?(?:token|header|pass(?:word)?|cred(?:ential)?s?)|credentials?|cookie|session[_-]?(?:token|cookie))(?:[_-]?\d+)?$/i;

type SecretRedactionSets = {
	readonly rawSecrets: readonly string[];
	readonly textSecrets: readonly string[];
};

function prepareRedactedShellResult(
	transition: HandlerTransition,
	config: ShellDriverConfig,
	execution: BoundedShellExecution,
	maxInlineBytes: number,
): PreparedRedactedShellResult {
	const sets = collectSecretEnvValues(execution.env);
	const stderr = redactTextWithJsonLiterals(execution.raw.stderr, sets);
	if (config.parseJsonStdout === true && execution.raw.timedOut !== true && execution.raw.exitCode === 0) {
		return prepareJsonStdoutAndRedaction(transition, execution.raw.stdout, stderr, sets, maxInlineBytes);
	}
	return { stdout: redactTextWithJsonLiterals(execution.raw.stdout, sets), stderr };
}

function prepareJsonStdoutAndRedaction(
	transition: HandlerTransition,
	rawStdout: string,
	stderr: string,
	sets: SecretRedactionSets,
	maxInlineBytes: number,
): PreparedRedactedShellResult {
	const extracted = extractRawJsonEnvelope(transition, rawStdout, maxInlineBytes);
	if (!extracted.ok) {
		return {
			stdout: redactTextWithJsonLiterals(rawStdout, sets),
			stderr,
			json: { ok: false, message: redactTextWithJsonLiterals(extracted.message, sets) },
		};
	}
	const state = { changed: false };
	const redactedValue = redactJsonValueIterative(extracted.value, sets.rawSecrets, state);
	const serializedBytes = utf8ByteLength(JSON.stringify(redactedValue));
	if (serializedBytes > maxInlineBytes) {
		const message = `${transition.id}: shell JSON value (${String(serializedBytes)} bytes) exceeds maxInlineBytes (${String(maxInlineBytes)})`;
		return { stdout: redactTextWithJsonLiterals(rawStdout, sets), stderr, json: { ok: false, message } };
	}
	const stdout = state.changed ? JSON.stringify({ variant: extracted.variant, value: redactedValue }) : rawStdout;
	return { stdout, stderr, json: { ok: true, variant: extracted.variant, value: redactedValue } };
}

function redactTextWithJsonLiterals(text: string, sets: SecretRedactionSets): string {
	if (text === "") {
		return text;
	}
	const parts: string[] = [];
	let plainStart = 0;
	let cursor = 0;
	while (cursor < text.length) {
		const quoteStart = text.indexOf('"', cursor);
		if (quoteStart === -1) {
			break;
		}
		const step = scanJsonLiteralStep(text, quoteStart, sets.rawSecrets);
		if (step.redacted !== undefined) {
			parts.push(redactShellText(text.slice(plainStart, quoteStart), sets.textSecrets), step.redacted);
			plainStart = step.nextCursor;
		}
		cursor = step.nextCursor;
	}
	parts.push(redactShellText(text.slice(plainStart), sets.textSecrets));
	return parts.join("");
}

function scanJsonLiteralStep(
	text: string,
	quoteStart: number,
	rawSecrets: readonly string[],
): { readonly nextCursor: number; readonly redacted?: string } {
	const found = findJsonStringLiteralEnd(text, quoteStart);
	if (found.kind !== "literal") {
		return { nextCursor: found.nextCursor };
	}
	const decoded = parseJsonStringLiteral(text.slice(quoteStart, found.end + 1));
	if (decoded === undefined) {
		return { nextCursor: found.end + 1 };
	}
	const redacted = redactShellText(decoded, rawSecrets);
	return redacted === decoded
		? { nextCursor: found.end + 1 }
		: { nextCursor: found.end + 1, redacted: JSON.stringify(redacted) };
}

function findJsonStringLiteralEnd(
	text: string,
	quoteStart: number,
): { readonly kind: "literal"; readonly end: number } | { readonly kind: "skip"; readonly nextCursor: number } {
	let index = quoteStart + 1;
	while (index < text.length) {
		const code = text.charCodeAt(index);
		if (code === 0x22) {
			return { kind: "literal", end: index };
		}
		if (code < 0x20) {
			return { kind: "skip", nextCursor: index + 1 };
		}
		index += code === 0x5c ? 2 : 1;
	}
	return { kind: "skip", nextCursor: text.length };
}

function parseJsonStringLiteral(literal: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(literal);
		return typeof parsed === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function redactStringTracked(value: string, secrets: readonly string[], state: { changed: boolean }): string {
	const redacted = redactShellText(value, secrets);
	if (redacted !== value) {
		state.changed = true;
	}
	return redacted;
}

function redactJsonValueIterative(root: JsonValue, secrets: readonly string[], state: { changed: boolean }): JsonValue {
	if (typeof root === "string") {
		return redactStringTracked(root, secrets, state);
	}
	if (root === null || typeof root !== "object") {
		return root;
	}
	return redactJsonContainerIterative(root, secrets, state);
}

function redactJsonContainerIterative(
	root: JsonValue[] | Record<string, JsonValue>,
	secrets: readonly string[],
	state: { changed: boolean },
): JsonValue {
	const stack: (JsonValue[] | Record<string, JsonValue>)[] = [root];
	for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
		if (Array.isArray(current)) {
			redactArrayInPlace(current, secrets, stack, state);
		} else {
			redactObjectInPlace(current, secrets, stack, state);
		}
	}
	return root;
}

function redactArrayInPlace(
	items: JsonValue[],
	secrets: readonly string[],
	stack: (JsonValue[] | Record<string, JsonValue>)[],
	state: { changed: boolean },
): void {
	for (let i = 0; i < items.length; i += 1) {
		const item = items[i];
		if (item !== undefined) {
			items[i] = redactChildOrPush(item, secrets, stack, state);
		}
	}
}

function redactObjectInPlace(
	record: Record<string, JsonValue>,
	secrets: readonly string[],
	stack: (JsonValue[] | Record<string, JsonValue>)[],
	state: { changed: boolean },
): void {
	const prepared = Object.entries(record).map(([key, value]) => {
		Reflect.deleteProperty(record, key);
		return { originalKey: key, redactedKey: redactStringTracked(key, secrets, state), value };
	});
	const usedKeys = new Set<string>(
		prepared.filter((entry) => entry.redactedKey === entry.originalKey).map((entry) => entry.originalKey),
	);
	for (const entry of prepared) {
		const finalKey = resolveRedactedKey(entry.originalKey, entry.redactedKey, usedKeys);
		const nextValue = redactChildOrPush(entry.value, secrets, stack, state);
		Object.defineProperty(record, finalKey, {
			value: nextValue,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
}

function resolveRedactedKey(originalKey: string, redactedKey: string, usedKeys: Set<string>): string {
	if (redactedKey === originalKey) {
		return originalKey;
	}
	const candidate = allocateUniqueKey(redactedKey, usedKeys);
	usedKeys.add(candidate);
	return candidate;
}

function allocateUniqueKey(base: string, usedKeys: ReadonlySet<string>): string {
	if (!usedKeys.has(base)) {
		return base;
	}
	let suffix = 2;
	while (usedKeys.has(`${base}#${String(suffix)}`)) {
		suffix += 1;
	}
	return `${base}#${String(suffix)}`;
}

function redactChildOrPush(
	value: JsonValue,
	secrets: readonly string[],
	stack: (JsonValue[] | Record<string, JsonValue>)[],
	state: { changed: boolean },
): JsonValue {
	if (typeof value === "string") {
		return redactStringTracked(value, secrets, state);
	}
	if (value !== null && typeof value === "object") {
		stack.push(value);
	}
	return value;
}

function collectSecretEnvValues(env: Readonly<Record<string, string>> | undefined): SecretRedactionSets {
	if (env === undefined) {
		return { rawSecrets: [], textSecrets: [] };
	}
	const raw = new Set<string>();
	const text = new Set<string>();
	for (const [key, value] of Object.entries(env)) {
		if (value !== "" && SECRET_ENV_KEY_RE.test(key)) {
			raw.add(value);
			text.add(value);
			text.add(JSON.stringify(value).slice(1, -1));
		}
	}
	return {
		rawSecrets: [...raw].sort((a, b) => b.length - a.length),
		textSecrets: [...text].sort((a, b) => b.length - a.length),
	};
}

function redactShellText(text: string, secrets: readonly string[]): string {
	if (text === "") {
		return text;
	}
	let redacted = text;
	for (const secret of secrets) {
		redacted = redacted.replaceAll(secret, REDACTED_MARKER);
	}
	return redactSecretPatterns(redacted);
}
