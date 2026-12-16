import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellCommand, ShellCommandResult, ShellRunner } from "@petrus/drivers";

/** Parameters for running a CI command against an exact immutable Git commit snapshot. */
export type SnapshotCiOptions = {
	readonly command: ShellCommand;
	readonly ciCommand: readonly [string, ...string[]] | undefined;
	readonly repoPath: string | undefined;
	readonly sha: string | undefined;
	readonly nodeRunner: ShellRunner;
};

/**
 * Splits a whitespace-separated CI command string into `[bin, ...args]`, or `undefined` when empty.
 */
export function parseCommandSpec(raw: string | undefined): readonly [string, ...string[]] | undefined {
	if (raw === undefined || raw.trim() === "") {
		return undefined;
	}
	const [bin, ...args] = raw.trim().split(/\s+/);
	return bin === undefined ? undefined : [bin, ...args];
}

/**
 * Runs `ciCommand` strictly against an isolated detached Git worktree for `sha`.
 * Fails closed whenever `ciCommand`, `repoPath`, or `sha` is missing — NEVER executes CI in the live working tree.
 */
export async function runSnapshotCi(options: SnapshotCiOptions): Promise<ShellCommandResult> {
	if (options.ciCommand === undefined) {
		return failResult("ci.local failed: no CI command configured (pass ciCommand or PETRUS_CI_CMD)\n");
	}
	if (!options.repoPath || !options.sha?.trim()) {
		return failResult(
			"ci.local failed: missing commit sha or repository path — refusing to test live working tree\n",
		);
	}
	return runInDetachedWorktree(
		options.repoPath,
		options.sha.trim(),
		options.ciCommand,
		options.command,
		options.nodeRunner,
	);
}

function failResult(stderr: string): ShellCommandResult {
	return { exitCode: 1, stdout: "", stderr };
}

async function runInDetachedWorktree(
	repoPath: string,
	sha: string,
	ciCommand: readonly [string, ...string[]],
	baseCommand: ShellCommand,
	nodeRunner: ShellRunner,
): Promise<ShellCommandResult> {
	const tempRoot = mkdtempSync(join(tmpdir(), "petrus-ci-worktree-"));
	const worktreeDir = join(tempRoot, "tree");
	try {
		const added = await execGit(["worktree", "add", "--detach", worktreeDir, sha], repoPath, baseCommand.signal);
		if (added.exitCode !== 0) {
			return {
				exitCode: added.exitCode ?? 1,
				stdout: added.stdout,
				stderr: `failed to checkout commit ${sha}: ${added.stderr.trim()}\n`,
			};
		}
		return await runCommandInDir(ciCommand, worktreeDir, baseCommand, nodeRunner);
	} finally {
		await execGit(["worktree", "remove", "--force", worktreeDir], repoPath).catch(() => undefined);
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

function runCommandInDir(
	ciCommand: readonly [string, ...string[]],
	cwd: string,
	baseCommand: ShellCommand,
	nodeRunner: ShellRunner,
): Promise<ShellCommandResult> {
	const [bin, ...args] = ciCommand;
	return nodeRunner.run({
		...baseCommand,
		command: bin,
		args,
		cwd,
	});
}

function execGit(
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
	return new Promise((resolveRun) => {
		execFile("git", [...args], { cwd, signal, encoding: "utf8" }, (error, stdout, stderr) => {
			const code = error === null ? 0 : numericExitCode(error);
			resolveRun({ exitCode: code, stdout, stderr });
		});
	});
}

function numericExitCode(error: unknown): number | null {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number") {
		return error.code;
	}
	return 1;
}
