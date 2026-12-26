import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import type { Schema } from "@earendil-works/pi-schema";
import { bool, compile, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { placeId } from "@petrus/petri-net";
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

/** Configuration for the built-in `git.local` ref/commit watcher ingress sensor. */
export type GitLocalSensorConfig = {
	readonly repoPath: string;
	readonly repoId?: string;
	readonly ref?: string;
	readonly place?: string;
	readonly pollIntervalMs?: number;
	readonly emitInitial?: boolean;
	readonly tokenMode?: "commit" | "seq";
};

/** Closed `pi-schema` for `git.local` sensor configuration. */
export const gitLocalConfigSchema: Schema<GitLocalSensorConfig> = obj({
	repoPath: str({ minLength: 1 }),
	repoId: opt(str({ minLength: 1 })),
	ref: opt(str({ minLength: 1 })),
	place: opt(str({ minLength: 1 })),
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
 * `requestId = commit:<scope>:<seq>`, where `<scope>` is `<repo>:<sensorId>` when `sensorId` is set, `<repo>:<ref>`
 * for non-`HEAD` refs, or `<repo>` for `HEAD`.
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
	readonly requestScope: string;
	readonly place: ReturnType<typeof placeId>;
	readonly pollIntervalMs: number;
	readonly emitInitial: boolean;
	readonly tokenMode: "commit" | "seq";
	readonly cursorKey: string;
};

function resolveGitConfig(config: GitLocalSensorConfig, env: IngressEnv): ResolvedGitConfig {
	const repoId = config.repoId ?? basename(config.repoPath);
	const ref = config.ref ?? "HEAD";
	const requestScope = resolveGitRequestScope(repoId, ref, env.sensorId);
	return {
		runner: env.runCommand ?? nodeCommandRunner,
		repoPath: config.repoPath,
		repoId,
		ref,
		requestScope,
		cursorKey: `git.local:${repoId}:${ref}`,
		...resolveGitPolling(config),
	};
}

function resolveGitRequestScope(repoId: string, ref: string, sensorId: string | undefined): string {
	if (sensorId !== undefined) {
		return `${repoId}:${sensorId}`;
	}
	return ref !== "HEAD" ? `${repoId}:${ref}` : repoId;
}

function resolveGitPolling(
	config: GitLocalSensorConfig,
): Pick<ResolvedGitConfig, "place" | "pollIntervalMs" | "emitInitial" | "tokenMode"> {
	return {
		place: placeId(config.place ?? "Commits"),
		pollIntervalMs: config.pollIntervalMs ?? DEFAULT_GIT_POLL_MS,
		emitInitial: config.emitInitial ?? true,
		tokenMode: config.tokenMode ?? "commit",
	};
}

type GitCursor = {
	loaded: boolean;
	initialized: boolean;
	lastSha: string | undefined;
	seq: number;
	pending: GitPendingCommit | undefined;
};

async function hydrateCursor(resolved: ResolvedGitConfig, cursor: GitCursor, env: IngressEnv): Promise<void> {
	if (cursor.loaded) {
		return;
	}
	cursor.loaded = true;
	if (env.readCursor === undefined) {
		return;
	}
	const saved = await env.readCursor(resolved.cursorKey);
	if (saved === undefined) {
		return;
	}
	const checked = validateGitCursor.validate(saved);
	if (checked.ok) {
		cursor.initialized = true;
		cursor.lastSha = checked.value.lastSha;
		cursor.seq = checked.value.seq;
		cursor.pending = checked.value.pending;
	}
}

async function processGitSha(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	await hydrateCursor(resolved, cursor, env);
	throwIfPollAborted(signal);
	await flushPendingCommit(resolved, cursor, emit, env, signal);
	throwIfPollAborted(signal);
	if (!cursor.initialized && !resolved.emitInitial) {
		cursor.initialized = true;
		cursor.lastSha = sha;
		await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: sha, seq: cursor.seq });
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
	const pending = cursor.pending;
	if (pending === undefined) {
		return;
	}
	await emitCommitToken(resolved, pending, emit, env, signal);
	throwIfPollAborted(signal);
	await commitCursor(resolved, cursor, pending.sha, pending.seq, env);
}

async function emitNextCommit(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<void> {
	const nextSeq = cursor.seq + 1;
	const base = cursor.lastSha ?? "";
	const pending: GitPendingCommit = { seq: nextSeq, sha, base };
	// Reserve seq + pending payload durably BEFORE emit so a crash before commit replays idempotently without RequestConflict.
	cursor.seq = nextSeq;
	cursor.pending = pending;
	throwIfPollAborted(signal);
	await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: base, seq: nextSeq, pending });
	await emitCommitToken(resolved, pending, emit, env, signal);
	throwIfPollAborted(signal);
	await commitCursor(resolved, cursor, sha, nextSeq, env);
}

async function emitCommitToken(
	resolved: ResolvedGitConfig,
	commit: GitPendingCommit,
	emit: IngressEmit,
	env: IngressEnv,
	signal: AbortSignal,
): Promise<unknown> {
	throwIfPollAborted(signal);
	if (resolved.tokenMode === "seq") {
		if (env.writeCursor !== undefined) {
			await env.writeCursor(`commit-meta:${String(commit.seq)}`, commit);
			throwIfPollAborted(signal);
		}
		return emit({
			requestId: `commit:${resolved.requestScope}:${String(commit.seq)}`,
			tokens: { [resolved.place]: [commit.seq] },
		});
	}
	return emit({
		requestId: `commit:${resolved.requestScope}:${String(commit.seq)}`,
		tokens: { [resolved.place]: [{ seq: commit.seq, sha: commit.sha, base: commit.base }] },
	});
}

async function commitCursor(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	seq: number,
	env: IngressEnv,
): Promise<void> {
	cursor.initialized = true;
	cursor.seq = seq;
	cursor.lastSha = sha;
	cursor.pending = undefined;
	await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: sha, seq });
}

async function saveCursorIfPresent(env: IngressEnv, key: string, state: GitCursorState): Promise<void> {
	if (env.writeCursor !== undefined) {
		await env.writeCursor(key, state);
	}
}

function startGitLocalSensor(config: GitLocalSensorConfig, emit: IngressEmit, env: IngressEnv): IngressHandle {
	const resolved = resolveGitConfig(config, env);
	const cursor: GitCursor = { loaded: false, initialized: false, lastSha: undefined, seq: 0, pending: undefined };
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
