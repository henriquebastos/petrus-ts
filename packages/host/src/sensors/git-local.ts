import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema } from "@earendil-works/pi-schema";
import { bool, compile, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { transitionId } from "@petrus/petri-net";
import type {
	CommandRunner,
	CommandRunResult,
	IngressEmit,
	IngressEnv,
	IngressExtension,
	IngressHandle,
} from "../ingress.ts";
import { defineIngress } from "../ingress.ts";
import { isIngressStopError } from "../instance-ingress.ts";
import type { SetTimer } from "../seams.ts";

/** In-flight commit emission reserved before `emit` so crashes never wedge on `RequestConflict`. */
export type GitPendingCommit = {
	readonly seq: number;
	readonly sha: string;
	readonly base: string;
};

/** Persisted cursor state for a `git.local` sensor so restarts never reset `seq` or collide on a crashed emit. */
export type GitCursorState = {
	readonly lastSha: string;
	readonly seq: number;
	readonly pending?: GitPendingCommit;
};

const validateGitCursor = compile(
	obj({
		lastSha: str(),
		seq: int({ minimum: 0 }),
		pending: opt(obj({ seq: int({ minimum: 1 }), sha: str({ minLength: 1 }), base: str() })),
	}),
);

/** Unambiguous scope encoding for a Git sensor's `(repoId, ref, sensorId)` tuple. */
export function gitSensorScopeKey(repoId: string, ref = "HEAD", sensorId?: string): string {
	return JSON.stringify([repoId, ref, sensorId ?? ""]);
}

/** Unambiguous cursor key for a Git sensor's `(repoId, ref, sensorId)` tuple. */
export function gitCursorKey(repoId: string, ref = "HEAD", sensorId?: string): string {
	return JSON.stringify(["git.local", repoId, ref, sensorId ?? ""]);
}

/** Scoped delivery request ID for a Git commit observation. */
export function gitCommitRequestId(scopeKey: string, seq: number): string {
	return JSON.stringify(["commit", scopeKey, seq]);
}

/** Scoped metadata key storing a Git commit observation. */
export function gitCommitMetadataKey(scopeKey: string, seq: number): string {
	return JSON.stringify(["commit-meta", scopeKey, seq]);
}

/** Configuration for the built-in `git.local` ref/commit watcher ingress sensor. */
export type GitLocalSensorConfig = {
	readonly repoPath: string;
	readonly repoId?: string;
	readonly ref?: string;
	readonly source?: string;
	readonly variant?: string;
	readonly pollIntervalMs?: number;
	readonly emitInitial?: boolean;
	readonly tokenMode?: "commit" | "seq";
};

/** Closed `pi-schema` for `git.local` sensor configuration. */
export const gitLocalConfigSchema: Schema<GitLocalSensorConfig> = obj({
	repoPath: str({ minLength: 1 }),
	repoId: opt(str({ minLength: 1 })),
	ref: opt(str({ minLength: 1 })),
	source: opt(str({ minLength: 1 })),
	variant: opt(str({ minLength: 1 })),
	pollIntervalMs: opt(int({ minimum: 1 })),
	emitInitial: opt(bool()),
	tokenMode: opt(union([lit("commit"), lit("seq")])),
});

const DEFAULT_GIT_POLL_MS = 2_000;
const ABORT_KILL_GRACE_MS = 500;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

function defaultProcessTimer(callback: () => void, delayMs: number): () => void {
	// Default wall-clock timer seam for OS child-process SIGKILL escalation (independent of workflow simulation Clock).
	const grace = AbortSignal.timeout(delayMs);
	grace.addEventListener("abort", callback, { once: true });
	return () => {
		grace.removeEventListener("abort", callback);
	};
}

/** Creates a `CommandRunner` over `node:child_process` `spawn` with an injectable process-termination timer seam. */
export function createNodeCommandRunner(
	setTerminationTimer: SetTimer = defaultProcessTimer,
	killGraceMs: number = ABORT_KILL_GRACE_MS,
): CommandRunner {
	return (command, args, options) => {
		if (options.signal?.aborted === true) {
			return Promise.reject(signalAbortError(options.signal));
		}
		return runSpawnedCommand(command, args, options, setTerminationTimer, killGraceMs);
	};
}

/** Default local command runner backed by `node:child_process` `spawn` with bounded abort termination. */
export const nodeCommandRunner: CommandRunner = createNodeCommandRunner();

function signalAbortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	return reason instanceof Error ? reason : new DOMException("The operation was aborted", "AbortError");
}

function runSpawnedCommand(
	command: string,
	args: readonly string[],
	options: { readonly cwd?: string; readonly signal?: AbortSignal },
	setTerminationTimer: SetTimer,
	killGraceMs: number,
): Promise<CommandRunResult> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, [...args], {
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
			stdio: ["ignore", "pipe", "pipe"],
		});
		wireSpawnedChild(child, options.signal, setTerminationTimer, killGraceMs, resolveRun, rejectRun);
	});
}

function captureStream(
	stream: NodeJS.ReadableStream | null,
	label: "stdout" | "stderr",
	onOverflow: (message: string) => void,
): Buffer[] {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	stream?.on("data", (chunk: Buffer) => {
		totalBytes += chunk.length;
		if (totalBytes > DEFAULT_MAX_BUFFER_BYTES) {
			onOverflow(`${label} maxBuffer length exceeded`);
			return;
		}
		chunks.push(chunk);
	});
	return chunks;
}

function wireSpawnedChild(
	child: ChildProcess,
	signal: AbortSignal | undefined,
	setTerminationTimer: SetTimer,
	killGraceMs: number,
	resolveRun: (result: CommandRunResult) => void,
	rejectRun: (error: Error) => void,
): void {
	const state: SpawnedChildState = {
		settled: false,
		exited: false,
		abortError: undefined,
		overflowMessage: undefined,
		cancelEscalation: undefined,
	};
	const onOverflow = (message: string): void => {
		if (state.settled || state.overflowMessage !== undefined) {
			return;
		}
		state.overflowMessage = message;
		destroyChildPipes(child);
		state.cancelEscalation ??= terminateChildWithFallback(
			child,
			() => state.exited,
			setTerminationTimer,
			killGraceMs,
		);
	};
	const stdoutChunks = captureStream(child.stdout, "stdout", onOverflow);
	const stderrChunks = captureStream(child.stderr, "stderr", onOverflow);
	const onAbort = (): void => {
		handleChildAbort(child, signal, state, setTerminationTimer, killGraceMs);
	};
	const cleanup = (): void => {
		signal?.removeEventListener("abort", onAbort);
		state.cancelEscalation?.();
		state.cancelEscalation = undefined;
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	attachChildListeners(child, state, stdoutChunks, stderrChunks, cleanup, resolveRun, rejectRun);
}

type SpawnedChildState = {
	settled: boolean;
	exited: boolean;
	abortError: Error | undefined;
	overflowMessage: string | undefined;
	cancelEscalation: (() => void) | undefined;
};

function handleChildAbort(
	child: ChildProcess,
	signal: AbortSignal | undefined,
	state: SpawnedChildState,
	setTerminationTimer: SetTimer,
	killGraceMs: number,
): void {
	if (state.settled || signal === undefined) {
		return;
	}
	if (state.exited) {
		// Child already exited; sever pipes so descendants holding stdout/stderr open cannot stall close.
		destroyChildPipes(child);
		return;
	}
	state.abortError = signalAbortError(signal);
	state.cancelEscalation ??= terminateChildWithFallback(child, () => state.exited, setTerminationTimer, killGraceMs);
}

function destroyChildPipes(child: ChildProcess): void {
	child.stdout?.destroy();
	child.stderr?.destroy();
}

function attachChildListeners(
	child: ChildProcess,
	state: SpawnedChildState,
	stdoutChunks: readonly Buffer[],
	stderrChunks: readonly Buffer[],
	cleanup: () => void,
	resolveRun: (result: CommandRunResult) => void,
	rejectRun: (error: Error) => void,
): void {
	child.on("exit", () => {
		state.exited = true;
		state.cancelEscalation?.();
		state.cancelEscalation = undefined;
		if (state.abortError !== undefined || state.overflowMessage !== undefined) {
			destroyChildPipes(child);
		}
	});
	child.on("error", (error) => {
		if (state.settled) {
			return;
		}
		state.settled = true;
		state.exited = true;
		cleanup();
		resolveRun({ exitCode: null, stdout: "", stderr: error.message });
	});
	child.on("close", (code) => {
		if (state.settled) {
			return;
		}
		state.settled = true;
		cleanup();
		settleChildClose(state, code, stdoutChunks, stderrChunks, resolveRun, rejectRun);
	});
}

function settleChildClose(
	state: SpawnedChildState,
	code: number | null,
	stdoutChunks: readonly Buffer[],
	stderrChunks: readonly Buffer[],
	resolveRun: (result: CommandRunResult) => void,
	rejectRun: (err: Error) => void,
): void {
	if (state.overflowMessage !== undefined) {
		resolveRun({ exitCode: null, stdout: "", stderr: state.overflowMessage });
		return;
	}
	if (state.abortError !== undefined) {
		rejectRun(state.abortError);
		return;
	}
	resolveRun({
		exitCode: code,
		stdout: Buffer.concat(stdoutChunks).toString("utf8"),
		stderr: Buffer.concat(stderrChunks).toString("utf8"),
	});
}

function terminateChildWithFallback(
	child: ChildProcess,
	hasExited: () => boolean,
	setTerminationTimer: SetTimer,
	killGraceMs: number,
): () => void {
	if (hasExited()) {
		return () => undefined;
	}
	safeKill(child, "SIGTERM");
	return setTerminationTimer(() => {
		if (!hasExited()) {
			safeKill(child, "SIGKILL");
		}
	}, killGraceMs);
}

function safeKill(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		child.kill(signal);
	} catch {
		// Child already exited before the signal was delivered.
	}
}

/**
 * Local git ref/commit watcher ingress sensor (`git.local`).
 * Polls `git rev-parse <ref>` on an injected timer seam, persists `{ lastSha, seq }` when a cursor store is
 * provided in `IngressEnv`, and emits `Commits({ seq, sha, base })` (or finite `seq` when `tokenMode: "seq"`) under
 * a request ID scoped to repository, ref, sensor ID and sequence.
 */
export const gitLocalIngress: IngressExtension = defineIngress({
	kind: "git.local",
	configSchema: gitLocalConfigSchema,
	start: (config, emit, env) => startGitLocalSensor(config, emit, env),
});

type ResolvedGitConfig = {
	readonly runner: CommandRunner;
	readonly repoPath: string;
	readonly repoId: string;
	readonly ref: string;
	readonly scopeKey: string;
	readonly source: ReturnType<typeof transitionId>;
	readonly variant: string;
	readonly pollIntervalMs: number;
	readonly emitInitial: boolean;
	readonly tokenMode: "commit" | "seq";
	readonly cursorKey: string;
};

function resolveGitConfig(config: GitLocalSensorConfig, env: IngressEnv): ResolvedGitConfig {
	const repoId = config.repoId ?? basename(config.repoPath);
	const ref = config.ref ?? "HEAD";
	const scopeKey = gitSensorScopeKey(repoId, ref, env.sensorId);
	return {
		runner: env.runCommand ?? nodeCommandRunner,
		repoPath: config.repoPath,
		repoId,
		ref,
		scopeKey,
		cursorKey: gitCursorKey(repoId, ref, env.sensorId),
		...resolveGitPolling(config),
	};
}

function resolveGitPolling(
	config: GitLocalSensorConfig,
): Pick<ResolvedGitConfig, "source" | "variant" | "pollIntervalMs" | "emitInitial" | "tokenMode"> {
	return {
		...resolveGitTarget(config),
		pollIntervalMs: config.pollIntervalMs ?? DEFAULT_GIT_POLL_MS,
		emitInitial: config.emitInitial ?? true,
		tokenMode: config.tokenMode ?? "commit",
	};
}

function resolveGitTarget(config: GitLocalSensorConfig): Pick<ResolvedGitConfig, "source" | "variant"> {
	return {
		source: transitionId(config.source ?? "git_commit"),
		variant: config.variant ?? "ok",
	};
}

type GitCursor = {
	loaded: boolean;
	initialized: boolean;
	lastSha: string | undefined;
	seq: number;
	pending: GitPendingCommit | undefined;
	pendingWriteNeeded: boolean;
	baselineSha: string | undefined;
	baselineWriteNeeded: boolean;
};

function parseValidatedGitCursor(saved: JsonValue, cursorKey: string): GitCursorState {
	const checked = validateGitCursor.validate(saved);
	if (!checked.ok || !isConsistentGitCursor(checked.value)) {
		throw new Error(`malformed persisted git cursor for ${cursorKey}`);
	}
	return checked.value;
}

function isConsistentGitCursor(state: GitCursorState): boolean {
	if (!Number.isSafeInteger(state.seq) || state.seq < 0) {
		return false;
	}
	return state.pending === undefined || isConsistentPendingCommit(state.pending, state.seq, state.lastSha);
}

function isConsistentPendingCommit(pending: GitPendingCommit, acceptedSeq: number, lastSha: string): boolean {
	return (
		Number.isSafeInteger(pending.seq) &&
		pending.seq === acceptedSeq + 1 &&
		pending.base === lastSha &&
		pending.sha.length > 0
	);
}

function applyStoredCursor(cursor: GitCursor, state: GitCursorState): void {
	cursor.initialized = true;
	cursor.lastSha = state.lastSha;
	cursor.seq = state.seq;
	cursor.pending = state.pending;
	cursor.pendingWriteNeeded = false;
	cursor.baselineSha = undefined;
	cursor.baselineWriteNeeded = false;
}

async function hydrateCursor(resolved: ResolvedGitConfig, cursor: GitCursor, env: IngressEnv): Promise<void> {
	if (cursor.loaded) {
		return;
	}
	if (env.readCursor === undefined) {
		cursor.loaded = true;
		return;
	}
	const saved = await env.readCursor(resolved.cursorKey);
	if (saved !== undefined) {
		applyStoredCursor(cursor, parseValidatedGitCursor(saved, resolved.cursorKey));
	}
	cursor.loaded = true;
}

async function reconcileUncertainPendingWrite(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	env: IngressEnv,
): Promise<boolean> {
	if (env.readCursor === undefined) {
		return false;
	}
	const saved = await env.readCursor(resolved.cursorKey);
	if (saved === undefined) {
		return false;
	}
	const parsed = parseValidatedGitCursor(saved, resolved.cursorKey);
	if (parsed.pending !== undefined || parsed.seq > cursor.seq) {
		applyStoredCursor(cursor, parsed);
		return true;
	}
	return false;
}

async function ensurePendingPersisted(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	if (!cursor.pendingWriteNeeded || cursor.pending === undefined) {
		return;
	}
	if (await reconcileUncertainPendingWrite(resolved, cursor, env)) {
		return;
	}
	throwIfPollAborted(signal);
	const base = cursor.lastSha ?? "";
	await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: base, seq: cursor.seq, pending: cursor.pending });
	cursor.pendingWriteNeeded = false;
}

async function flushPendingBaseline(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	if (!cursor.baselineWriteNeeded || cursor.baselineSha === undefined) {
		return;
	}
	if (env.readCursor !== undefined) {
		const saved = await env.readCursor(resolved.cursorKey);
		if (saved !== undefined) {
			applyStoredCursor(cursor, parseValidatedGitCursor(saved, resolved.cursorKey));
			return;
		}
	}
	throwIfPollAborted(signal);
	const baseline = cursor.baselineSha;
	await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: baseline, seq: cursor.seq });
	cursor.initialized = true;
	cursor.lastSha = baseline;
	cursor.baselineSha = undefined;
	cursor.baselineWriteNeeded = false;
}

async function processGitSha(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	throwIfPollAborted(signal);
	if (!cursor.initialized && !resolved.emitInitial) {
		cursor.baselineSha = sha;
		cursor.baselineWriteNeeded = true;
		await flushPendingBaseline(resolved, cursor, env, signal);
		return;
	}
	if (sha !== cursor.lastSha) {
		await emitNextCommit(resolved, cursor, sha, emit, env, signal);
	}
}

async function flushPendingCommit(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	await ensurePendingPersisted(resolved, cursor, env, signal);
	const pending = cursor.pending;
	if (pending === undefined) {
		return;
	}
	await emitCommitToken(resolved, pending, emit, signal);
	cursor.initialized = true;
	cursor.seq = pending.seq;
	cursor.lastSha = pending.sha;
	cursor.pending = undefined;
	cursor.pendingWriteNeeded = false;
}

async function emitNextCommit(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	if (!Number.isSafeInteger(cursor.seq) || cursor.seq >= Number.MAX_SAFE_INTEGER) {
		throw new RangeError(`git commit sequence exhausted for ${resolved.cursorKey}`);
	}
	const nextSeq = cursor.seq + 1;
	const base = cursor.lastSha ?? "";
	cursor.pending = { seq: nextSeq, sha, base };
	cursor.pendingWriteNeeded = true;
	await flushPendingCommit(resolved, cursor, emit, env, signal);
}

async function emitCommitToken(
	resolved: ResolvedGitConfig,
	commit: GitPendingCommit,
	emit: IngressEmit,
	signal: AbortSignal,
): Promise<unknown> {
	throwIfPollAborted(signal);
	const value = resolved.tokenMode === "seq" ? commit.seq : { seq: commit.seq, sha: commit.sha, base: commit.base };
	const metadata =
		resolved.tokenMode === "seq" ? { [gitCommitMetadataKey(resolved.scopeKey, commit.seq)]: commit } : undefined;
	return emit({
		requestId: gitCommitRequestId(resolved.scopeKey, commit.seq),
		events: [{ transition: resolved.source, result: { variant: resolved.variant, value } }],
		contentKey: commit,
		cursor: {
			key: resolved.cursorKey,
			value: { lastSha: commit.sha, seq: commit.seq },
			clearPendingMatching: { lastSha: commit.base, seq: commit.seq - 1, pending: commit },
		},
		...(metadata !== undefined ? { metadata } : {}),
	});
}

async function saveCursorIfPresent(env: IngressEnv, key: string, state: GitCursorState): Promise<void> {
	if (env.writeCursor !== undefined) {
		await env.writeCursor(key, state);
	}
}

function startGitLocalSensor(config: GitLocalSensorConfig, emit: IngressEmit, env: IngressEnv): IngressHandle {
	const resolved = resolveGitConfig(config, env);
	const cursor: GitCursor = {
		loaded: false,
		initialized: false,
		lastSha: undefined,
		seq: 0,
		pending: undefined,
		pendingWriteNeeded: false,
		baselineSha: undefined,
		baselineWriteNeeded: false,
	};
	let stopped = false;
	let cancelTimer: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let pollAbort: AbortController | undefined;

	const scheduleNext = (): void => {
		if (!stopped) {
			cancelTimer = env.setTimer(triggerPoll, resolved.pollIntervalMs);
		}
	};

	const pollOnce = async (signal: AbortSignal): Promise<void> => {
		await hydrateCursor(resolved, cursor, env);
		throwIfPollAborted(signal);
		await flushPendingBaseline(resolved, cursor, env, signal);
		throwIfPollAborted(signal);
		await flushPendingCommit(resolved, cursor, emit, env, signal);
		throwIfPollAborted(signal);
		const sha = await readGitRef(resolved.runner, resolved.repoPath, resolved.ref, signal);
		if (!stopped && sha !== undefined) {
			await processGitSha(resolved, cursor, sha, emit, env, signal);
		}
	};

	const stopAbortReason = new Error("git.local sensor stopped");

	const triggerPoll = (): void => {
		if (stopped || running !== undefined) {
			return;
		}
		const controller = new AbortController();
		pollAbort = controller;
		running = pollOnce(controller.signal)
			.catch((error: unknown) => {
				if (!isPollCancellationError(error, stopAbortReason)) {
					env.onError(error);
				}
			})
			.finally(() => {
				if (pollAbort === controller) {
					pollAbort = undefined;
				}
				running = undefined;
				scheduleNext();
			});
	};

	triggerPoll();
	return {
		stop: async () => {
			stopped = true;
			const cancel = cancelTimer;
			cancelTimer = undefined;
			try {
				cancel?.();
			} finally {
				pollAbort?.abort(stopAbortReason);
				await running;
			}
		},
	};
}

async function readGitRef(
	runner: CommandRunner,
	repoPath: string,
	ref: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const result = await runner("git", ["rev-parse", ref], { cwd: repoPath, signal });
	if (result.exitCode !== 0) {
		throw new Error(`git rev-parse ${ref} failed: ${result.stderr.trim() || String(result.exitCode)}`);
	}
	throwIfPollAborted(signal);
	const sha = result.stdout.trim();
	return sha === "" ? undefined : sha;
}

function throwIfPollAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new Error("git.local sensor stopped");
	}
}

function isPollCancellationError(error: unknown, stopAbortReason: Error): boolean {
	return error === stopAbortReason || isIngressStopError(error);
}
