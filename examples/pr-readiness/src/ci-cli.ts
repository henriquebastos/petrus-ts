// Executable offline CI runner invoked by workflow.toml via standard createNodeShellRunner:
// node examples/pr-readiness/src/ci-cli.ts --seq <n> [--repo <dir>] [--sha <sha>] [--db <sqlite>] [--cmd "<bin> [args...]"]
import { resolve } from "node:path";
import type { ShellCommand } from "@petrus/drivers";
import { operationId } from "@petrus/drivers";
import { asConversationId, createNodeShellRunner, parseCliArgs, stringFlag } from "@petrus/host";
import { transitionId } from "@petrus/petri-net";
import { parseCommandSpec, runSnapshotCi } from "./ci-snapshot.ts";
import { readCommitShaFromSqlite } from "./commit-lookup.ts";

/** Absolute path to the executable CI CLI script referenced by `workflow.toml`. */
export const CI_CLI_PATH: string = import.meta.filename;

function parseSeqFlag(raw: string | undefined): number | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const value = Number(raw);
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function buildCliShellCommand(argv: readonly string[], signal: AbortSignal): ShellCommand {
	const instanceRaw = process.env.PETRUS_INSTANCE_ID ?? "0";
	const numericId = Number(instanceRaw);
	const opRaw = process.env.PETRUS_OPERATION_ID ?? "ci-cli";
	return {
		instanceId: asConversationId(Number.isFinite(numericId) ? numericId : instanceRaw),
		operationId: operationId(opRaw),
		transition: transitionId("ci.run_ci"),
		binding: {},
		command: "ci-cli",
		args: [...argv],
		timeoutMs: 120_000,
		signal,
	};
}

function resolveCiSha(flags: ReadonlyMap<string, string | true>): string | undefined {
	const explicit = stringFlag(flags, "sha") ?? process.env.PETRUS_COMMIT_SHA;
	if (explicit) {
		return explicit;
	}
	const seq = parseSeqFlag(stringFlag(flags, "seq"));
	const dbPath = stringFlag(flags, "db") ?? process.env.PETRUS_DB_PATH;
	return seq === undefined ? undefined : readCommitShaFromSqlite(dbPath, process.env.PETRUS_INSTANCE_ID, seq);
}

async function runCiCli(argv: readonly string[]): Promise<number> {
	const flags = parseCliArgs(["ci", ...argv]).flags;
	const repoPath = resolve(stringFlag(flags, "repo") ?? process.env.PETRUS_REPO_PATH ?? process.cwd());
	const sha = resolveCiSha(flags);
	const ciCommand = parseCommandSpec(stringFlag(flags, "cmd") ?? process.env.PETRUS_CI_CMD);
	const controller = new AbortController();
	const result = await runSnapshotCi({
		command: buildCliShellCommand(argv, controller.signal),
		ciCommand,
		repoPath,
		sha,
		nodeRunner: createNodeShellRunner({ defaultCwd: repoPath }),
	});
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	return result.exitCode ?? 1;
}

if (import.meta.main) {
	process.exit(await runCiCli(process.argv.slice(2)));
}
