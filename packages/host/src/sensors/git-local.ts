import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { Schema } from "@earendil-works/pi-schema";
import { bool, compile, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { placeId } from "@petrus/petri-net";
import type { CommandRunner, IngressEmit, IngressEnv, IngressExtension, IngressHandle } from "../ingress.ts";
import { defineIngress } from "../ingress.ts";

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

/** Default local command runner backed by `node:child_process` `execFile`. */
export const nodeCommandRunner: CommandRunner = (command, args, options) =>
	new Promise((resolveRun) => {
		execFile(
			command,
			[...args],
			{ cwd: options.cwd, signal: options.signal, encoding: "utf8" },
			(error, stdout, stderr) => {
				const exitCode = resolveExitCode(error);
				resolveRun({ exitCode, stdout, stderr });
			},
		);
	});

function resolveExitCode(error: unknown): number | null {
	if (error === null || error === undefined) {
		return 0;
	}
	return readNumericCode(error);
}

function readNumericCode(error: unknown): number | null {
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return null;
	}
	return typeof error.code === "number" ? error.code : null;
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
): Promise<void> {
	await hydrateCursor(resolved, cursor, env);
	await flushPendingCommit(resolved, cursor, emit, env);
	if (!cursor.initialized && !resolved.emitInitial) {
		cursor.initialized = true;
		cursor.lastSha = sha;
		await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: sha, seq: cursor.seq });
		return;
	}
	if (sha !== cursor.lastSha) {
		await emitNextCommit(resolved, cursor, sha, emit, env);
	}
}

async function flushPendingCommit(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	emit: IngressEmit,
	env: IngressEnv,
): Promise<void> {
	const pending = cursor.pending;
	if (pending === undefined) {
		return;
	}
	await emitCommitToken(resolved, pending, emit, env);
	await commitCursor(resolved, cursor, pending.sha, pending.seq, env);
}

async function emitNextCommit(
	resolved: ResolvedGitConfig,
	cursor: GitCursor,
	sha: string,
	emit: IngressEmit,
	env: IngressEnv,
): Promise<void> {
	const nextSeq = cursor.seq + 1;
	const base = cursor.lastSha ?? "";
	const pending: GitPendingCommit = { seq: nextSeq, sha, base };
	// Reserve seq + pending payload durably BEFORE emit so a crash before commit replays idempotently without RequestConflict.
	cursor.seq = nextSeq;
	cursor.pending = pending;
	await saveCursorIfPresent(env, resolved.cursorKey, { lastSha: base, seq: nextSeq, pending });
	await emitCommitToken(resolved, pending, emit, env);
	await commitCursor(resolved, cursor, sha, nextSeq, env);
}

async function emitCommitToken(
	resolved: ResolvedGitConfig,
	commit: GitPendingCommit,
	emit: IngressEmit,
	env: IngressEnv,
): Promise<unknown> {
	if (resolved.tokenMode === "seq") {
		if (env.writeCursor !== undefined) {
			await env.writeCursor(`commit-meta:${String(commit.seq)}`, commit);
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

	const scheduleNext = (): void => {
		if (!stopped) {
			cancelTimer = env.setTimer(triggerPoll, resolved.pollIntervalMs);
		}
	};

	const pollOnce = async (): Promise<void> => {
		const sha = await readGitRef(resolved.runner, resolved.repoPath, resolved.ref);
		if (!stopped && sha !== undefined) {
			await processGitSha(resolved, cursor, sha, emit, env);
		}
	};

	const triggerPoll = (): void => {
		if (stopped || running !== undefined) {
			return;
		}
		running = pollOnce()
			.catch(env.onError)
			.finally(() => {
				running = undefined;
				scheduleNext();
			});
	};

	triggerPoll();
	return {
		stop: async () => {
			stopped = true;
			cancelTimer?.();
			cancelTimer = undefined;
			await running;
		},
	};
}

async function readGitRef(runner: CommandRunner, repoPath: string, ref: string): Promise<string | undefined> {
	const result = await runner("git", ["rev-parse", ref], { cwd: repoPath });
	if (result.exitCode !== 0) {
		throw new Error(`git rev-parse ${ref} failed: ${result.stderr.trim() || String(result.exitCode)}`);
	}
	const sha = result.stdout.trim();
	return sha === "" ? undefined : sha;
}
