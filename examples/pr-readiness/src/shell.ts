import type { ConversationId } from "@earendil-works/pi-durable";
import type { ShellCommand, ShellCommandResult, ShellRunner } from "@petrus/drivers";
import { createNodeShellRunner } from "@petrus/host";
import { runSnapshotCi } from "./ci-snapshot.ts";
import type { CommitMetadata } from "./ingress.ts";
import { publishReportIdempotently } from "./publish.ts";

/** Result of evaluating local CI for one commit sequence. */
type LocalCiOutcome = {
	readonly pass: boolean;
	readonly output: string;
};

/** Input passed to an injected offline CI evaluator seam. */
type LocalCiInput = {
	readonly seq: number;
	readonly sha?: string;
	readonly operationId: string;
	readonly repoPath?: string;
	readonly signal: AbortSignal;
};

/** Injected offline CI evaluator seam (replaces spawning a child command in deterministic tests). */
export type LocalCiEvaluator = (input: LocalCiInput) => Promise<LocalCiOutcome>;

/** Hook invoked right before `publish` writes the report on disk (for post-decide crash tests). */
export type BeforePublishWriteHook = (info: {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly seq: number;
}) => Promise<void> | void;

/** Hook invoked right after `publish` writes the report on disk, before returning to the driver. */
export type BeforePublishCommitHook = (info: {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly seq: number;
	readonly written: boolean;
	readonly path: string;
}) => Promise<void> | void;

/** Options configuring the local offline shell runner for `ci-cli.ts` and `publish-cli.ts`. */
export type ReadinessShellOptions = {
	readonly reportPath: string;
	readonly repoPath?: string;
	readonly ciCommand?: readonly [string, ...string[]];
	readonly evaluateCi?: LocalCiEvaluator;
	readonly resolveCommit?: (instanceId: ConversationId, seq: number) => Promise<CommitMetadata | undefined>;
	readonly now?: () => number;
	readonly staleLockMs?: number;
	readonly onBeforePublishWrite?: BeforePublishWriteHook;
	readonly onBeforePublishCommit?: BeforePublishCommitHook;
};

/**
 * Creates a fail-closed `ShellRunner` implementing offline CI snapshot checks and idempotent publication.
 * CI fails explicitly when unconfigured and runs against an isolated Git worktree for the exact commit `sha`.
 * Publication checks `<!-- petrus-op=<instanceId>:<opId> -->` so crash retries never duplicate reports.
 */
export function createReadinessShellRunner(options: ReadinessShellOptions): ShellRunner {
	const nodeRunner = createNodeShellRunner(options.repoPath !== undefined ? { defaultCwd: options.repoPath } : {});
	return {
		run: (command) => dispatchShellCommand(command, options, nodeRunner),
	};
}

function isCiInvocation(command: ShellCommand): boolean {
	return (
		command.command === "ci.local" ||
		(command.command === "node" && (command.args[0]?.endsWith("ci-cli.ts") ?? false))
	);
}

function isPublishInvocation(command: ShellCommand): boolean {
	return (
		command.command === "publish.local" ||
		(command.command === "node" && (command.args[0]?.endsWith("publish-cli.ts") ?? false))
	);
}

function dispatchShellCommand(
	command: ShellCommand,
	options: ReadinessShellOptions,
	nodeRunner: ShellRunner,
): Promise<ShellCommandResult> {
	if (isCiInvocation(command)) {
		return runLocalCi(command, options, nodeRunner);
	}
	if (isPublishInvocation(command)) {
		return runLocalPublish(command, options);
	}
	return Promise.resolve({
		exitCode: 127,
		stdout: "",
		stderr: `unsupported offline command: ${command.command}`,
	});
}

async function runLocalCi(
	command: ShellCommand,
	options: ReadinessShellOptions,
	nodeRunner: ShellRunner,
): Promise<ShellCommandResult> {
	const seq = parseSeqArg(command.args);
	const commit = await resolveCommitMeta(options, command.instanceId, seq);
	if (options.evaluateCi === undefined) {
		return runSnapshotCi({
			command,
			ciCommand: options.ciCommand,
			repoPath: options.repoPath,
			sha: commit?.sha,
			nodeRunner,
		});
	}
	const outcome = await options.evaluateCi(buildCiInput(seq, commit, command, options.repoPath));
	return formatCiOutcome(outcome);
}

function buildCiInput(
	seq: number,
	commit: CommitMetadata | undefined,
	command: ShellCommand,
	repoPath: string | undefined,
): LocalCiInput {
	return {
		seq,
		operationId: command.operationId,
		signal: command.signal,
		...(commit !== undefined ? { sha: commit.sha } : {}),
		...(repoPath !== undefined ? { repoPath } : {}),
	};
}

function formatCiOutcome(outcome: LocalCiOutcome): ShellCommandResult {
	return {
		exitCode: outcome.pass ? 0 : 1,
		stdout: outcome.pass ? outcome.output : "",
		stderr: outcome.pass ? "" : outcome.output,
	};
}

async function runLocalPublish(command: ShellCommand, options: ReadinessShellOptions): Promise<ShellCommandResult> {
	const seq = parseSeqArg(command.args);
	const commit = await resolveCommitMeta(options, command.instanceId, seq);
	await options.onBeforePublishWrite?.({
		instanceId: command.instanceId,
		operationId: command.operationId,
		seq,
	});
	const published = publishReportIdempotently(options.reportPath, buildPublishInput(command, seq, commit, options));
	await options.onBeforePublishCommit?.({
		instanceId: command.instanceId,
		operationId: command.operationId,
		seq,
		written: published.written,
		path: published.path,
	});
	return {
		exitCode: 0,
		stdout: `${JSON.stringify(published)}\n`,
		stderr: "",
	};
}

function buildPublishInput(
	command: ShellCommand,
	seq: number,
	commit: CommitMetadata | undefined,
	options: ReadinessShellOptions,
): Parameters<typeof publishReportIdempotently>[1] {
	return {
		instanceId: command.instanceId,
		operationId: command.operationId,
		seq,
		...(commit !== undefined ? { sha: commit.sha } : {}),
		...(options.now !== undefined ? { now: options.now } : {}),
		...(options.staleLockMs !== undefined ? { staleLockMs: options.staleLockMs } : {}),
		summary: `Approved readiness report for commit seq ${String(seq)}.`,
	};
}

function resolveCommitMeta(
	options: ReadinessShellOptions,
	instanceId: ConversationId,
	seq: number,
): Promise<CommitMetadata | undefined> {
	return options.resolveCommit === undefined ? Promise.resolve(undefined) : options.resolveCommit(instanceId, seq);
}

function parseSeqArg(args: readonly string[]): number {
	const idx = args.indexOf("--seq");
	const raw = idx >= 0 ? args[idx + 1] : undefined;
	const value = raw !== undefined ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`expected --seq <non-negative integer>, got: ${args.join(" ")}`);
	}
	return value;
}
