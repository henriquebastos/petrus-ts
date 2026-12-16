// Executable offline idempotent publisher invoked by workflow.toml via standard createNodeShellRunner:
// node examples/pr-readiness/src/publish-cli.ts --seq <n> [--report <file>] [--instance <id>] [--op <opId>] [--sha <sha>] [--db <sqlite>]
import { resolve } from "node:path";
import { parseCliArgs, stringFlag } from "@petrus/host";
import { readApprovalNoteFromSqlite, readCommitShaFromSqlite } from "./commit-lookup.ts";
import { publishReportIdempotently } from "./publish.ts";

/** Absolute path to the executable publish CLI script referenced by `workflow.toml`. */
export const PUBLISH_CLI_PATH: string = import.meta.filename;

function parseSeq(raw: string | undefined): number {
	const value = raw !== undefined ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`expected --seq <non-negative integer>, got: ${String(raw)}`);
	}
	return value;
}

function resolveIdentity(flags: ReadonlyMap<string, string | true>):
	| {
			readonly instanceId: string;
			readonly operationId: string;
	  }
	| undefined {
	const instanceId = stringFlag(flags, "instance") ?? process.env.PETRUS_INSTANCE_ID;
	const operationId = stringFlag(flags, "op") ?? process.env.PETRUS_OPERATION_ID;
	if (!instanceId || !operationId) {
		return undefined;
	}
	return { instanceId, operationId };
}

function resolveReportPath(flags: ReadonlyMap<string, string | true>): string {
	return resolve(stringFlag(flags, "report") ?? process.env.PETRUS_REPORT_PATH ?? "pr-readiness-report.md");
}

function resolvePublishSha(
	flags: ReadonlyMap<string, string | true>,
	instanceId: string,
	seq: number,
): string | undefined {
	const explicit = stringFlag(flags, "sha") ?? process.env.PETRUS_COMMIT_SHA;
	if (explicit) {
		return explicit;
	}
	const dbPath = stringFlag(flags, "db") ?? process.env.PETRUS_DB_PATH;
	return readCommitShaFromSqlite(dbPath, instanceId, seq);
}

function resolveApprovalNote(flags: ReadonlyMap<string, string | true>, instanceId: string): string | undefined {
	const explicit = stringFlag(flags, "note")?.trim();
	if (explicit) {
		return explicit;
	}
	const dbPath = stringFlag(flags, "db") ?? process.env.PETRUS_DB_PATH;
	return readApprovalNoteFromSqlite(dbPath, instanceId);
}

function buildPublishSummary(seq: number, note: string | undefined): string {
	const base = `Approved readiness report for commit seq ${String(seq)}.`;
	return note ? `${base}\nDecision note: ${note}` : base;
}

function runPublishCli(argv: readonly string[]): number {
	const parsed = parseCliArgs(["publish", ...argv]);
	const seq = parseSeq(stringFlag(parsed.flags, "seq"));
	const identity = resolveIdentity(parsed.flags);
	if (identity === undefined) {
		process.stderr.write(
			"publish-cli failed: missing instanceId or operationId (set PETRUS_INSTANCE_ID/PETRUS_OPERATION_ID)\n",
		);
		return 1;
	}
	const sha = resolvePublishSha(parsed.flags, identity.instanceId, seq);
	const note = resolveApprovalNote(parsed.flags, identity.instanceId);
	const result = publishReportIdempotently(resolveReportPath(parsed.flags), {
		...identity,
		seq,
		...(sha ? { sha } : {}),
		summary: buildPublishSummary(seq, note),
		// eslint-disable-next-line no-restricted-properties -- CLI composition root binds wall clock for stale-lock mtime recovery
		now: () => Date.now(),
	});
	process.stdout.write(`${JSON.stringify(result)}\n`);
	return 0;
}

if (import.meta.main) {
	process.exit(runPublishCli(process.argv.slice(2)));
}
