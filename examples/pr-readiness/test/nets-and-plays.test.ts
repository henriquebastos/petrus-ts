import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { externalConversationId, operationId, scriptedAgentPort } from "@petrus/drivers";
import { asConversationId, createDefaultIngressRegistry, runCli } from "@petrus/host";
import { netCheckCommand } from "@petrus/net-check";
import { netPlayCommand } from "@petrus/net-play";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { CI_CLI_PATH } from "../src/ci-cli.ts";
import { parseCommandSpec, runSnapshotCi } from "../src/ci-snapshot.ts";
import { readApprovalNoteFromSqlite, readCommitShaFromSqlite } from "../src/commit-lookup.ts";
import { deployAndStartReadiness, openReadinessHost } from "../src/harness.ts";
import { commitMetadataKey, createReadinessIngressRegistry, readCommitMetadata } from "../src/ingress.ts";
import { loadReadinessLoweredNet, loadReadinessManifest, readinessPaths } from "../src/manifest.ts";
import {
	hasPublicationMarker,
	publicationKey,
	publicationMarker,
	publishReportIdempotently,
	renderPublicationEntry,
} from "../src/publish.ts";
import { PUBLISH_CLI_PATH } from "../src/publish-cli.ts";
import { createReviewMemoryAgentPort, readReviewFindings, reviewFindingsArtifactId } from "../src/review-memory.ts";
import { createReadinessShellRunner } from "../src/shell.ts";
import {
	commitLocalFiles,
	createNonceSource,
	createTestClock,
	ctx,
	initLocalGitRepo,
	makeTempDir,
	waitForCondition,
} from "./helpers.ts";

const readTextFile = (file: string): string | undefined => {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
};

function runNodeAsync(
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
	return new Promise((resolveRun) => {
		execFile(process.execPath, [...args], { env, encoding: "utf8" }, (error, stdout, stderr) => {
			const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
			resolveRun({ exitCode: code, stdout, stderr });
		});
	});
}

describe("pr-readiness formal .pnet checks, .play scenarios, and offline helpers", () => {
	test("all four .pnet files pass pnpm net-check cleanly under --max-states 10000 with PA301-PA304", () => {
		const files = [
			readinessPaths.reviewNet,
			readinessPaths.ciFixNet,
			readinessPaths.humanGateNet,
			readinessPaths.readinessNet,
		];
		const result = netCheckCommand(["--max-states", "10000", ...files], readTextFile);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		for (const file of files) {
			expect(result.stdout).toContain(`${file}: passed (errors: 0, warnings: 0,`);
		}
		expect(result.stdout).toContain('invariant "review.one current" holds');
		expect(result.stdout).toContain('invariant "ci.one fix budget" holds');
		expect(result.stdout).toContain("(proved structurally: each transition keeps the sum)");
	});

	test("workflow.pnet matches readiness.pnet topology identically, differing only in initial commits and final", () => {
		const workflow = loadReadinessLoweredNet(readinessPaths.workflowNet);
		const checked = loadReadinessLoweredNet(readinessPaths.readinessNet);
		expect(workflow.net.places.map((p) => p.id)).toStrictEqual(checked.net.places.map((p) => p.id));
		expect(workflow.net.transitions.map((t) => t.id)).toStrictEqual(checked.net.transitions.map((t) => t.id));
		expect(workflow.handlers.map((h) => h.id)).toStrictEqual(checked.handlers.map((h) => h.id));
		expect(workflow.invariants.map((inv) => inv.name)).toStrictEqual(checked.invariants.map((inv) => inv.name));
		expect(workflow.initial[placeId("review.commits")]).toBeUndefined();
		expect(checked.initial[placeId("review.commits")]).toStrictEqual([1, 2]);
	});

	test("all isolated and integration .play files pass pnpm net-play with exit code 0", () => {
		const plays = [
			"review.play",
			"review-selection-first.play",
			"ci-fix.play",
			"ci-fix-exhausted.play",
			"human-gate.play",
			"integration.play",
		].map((name) => join(readinessPaths.playsDir, name));

		const result = netPlayCommand(plays, readTextFile);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		for (const play of plays) {
			expect(result.stdout).toContain(`${play}: passed (`);
		}
	});

	test("workflow.toml parses cleanly and runs offline via petrus run --once", async () => {
		const input = loadReadinessManifest({ repoPath: readinessPaths.root, pollIntervalMs: 5_000 });
		expect(input.workflowId).toBe("pr-readiness");
		expect(Object.keys(input.bindings).sort()).toStrictEqual([
			"ci.diagnose_and_fix",
			"ci.run_ci",
			"gate.approve_action",
			"gate.escalate_ci",
			"gate.publish",
			"review.review",
		]);
		expect(input.ingress?.[0]?.kind).toBe("git.local");
		expect(input.ingress?.[0]?.config.tokenMode).toBe("seq");

		const clock = createTestClock(2_000);
		const cliRes = await runCli(["run", readinessPaths.workflowToml, "--once", "--adapter", "scripted"], {
			cwd: readinessPaths.root,
			defaultDbPath: join(readinessPaths.root, ".petrus.db"),
			defaultSocketPath: join(readinessPaths.root, ".petrus.sock"),
			readFile: readTextFile,
			fileExists: (p) => readTextFile(p) !== undefined,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("cli"),
			runCommand: () => Promise.resolve({ exitCode: 0, stdout: "deadbeef\n", stderr: "" }),
		});
		expect(cliRes.exitCode).toBe(0);
		expect(cliRes.stdout).toContain('"workflowId": "pr-readiness"');
	});

	test("publishReportIdempotently namespaces markers with instanceId and sha, skips retries, and preserves all concurrent writes", async () => {
		const tmp = makeTempDir();
		try {
			const reportPath = join(tmp.dir, "nested", "report.md");
			const op = "gate.publish/29";
			expect(publicationKey(1, op)).toBe("1:gate.publish/29");
			expect(publicationKey(1, op, "abc1234")).toBe("1:gate.publish/29:abc1234");
			expect(publicationMarker(1, op, "abc1234")).toBe("<!-- petrus-op=1:gate.publish/29:abc1234 -->");

			const rendered = renderPublicationEntry({
				instanceId: 1,
				operationId: op,
				seq: 2,
				sha: "abc1234",
				summary: "All checks green.",
			});
			expect(rendered).toContain("Commit: `abc1234`");
			expect(hasPublicationMarker(rendered, 1, op, "abc1234")).toBe(true);
			expect(hasPublicationMarker(rendered, 2, op, "abc1234")).toBe(false);

			const first = publishReportIdempotently(reportPath, {
				instanceId: 1,
				operationId: op,
				seq: 2,
				sha: "abc1234",
			});
			expect(first).toStrictEqual({ written: true, marker: publicationMarker(1, op, "abc1234"), path: reportPath });

			const retryFirst = publishReportIdempotently(reportPath, {
				instanceId: 1,
				operationId: op,
				seq: 2,
				sha: "abc1234",
			});
			expect(retryFirst).toStrictEqual({
				written: false,
				marker: publicationMarker(1, op, "abc1234"),
				path: reportPath,
			});

			// Independent instance OR different commit SHA publishes without colliding.
			const secondInstance = publishReportIdempotently(reportPath, { instanceId: 2, operationId: op, seq: 1 });
			expect(secondInstance).toStrictEqual({ written: true, marker: publicationMarker(2, op), path: reportPath });

			// Concurrent parallel publish-cli.ts processes writing to the SAME report file must not lose any entry!
			const parallelReport = join(tmp.dir, "parallel-report.md");
			const parallelRuns = await Promise.all(
				Array.from({ length: 8 }, (_, idx) =>
					runNodeAsync(
						[PUBLISH_CLI_PATH, "--seq", "1", "--report", parallelReport, "--sha", `sha-${String(idx)}`],
						{
							...process.env,
							PETRUS_INSTANCE_ID: String(10 + idx),
							PETRUS_OPERATION_ID: "gate.publish/1",
						},
					),
				),
			);
			for (const run of parallelRuns) {
				expect(run.exitCode).toBe(0);
			}
			const parallelContent = readFileSync(parallelReport, "utf8");
			for (let idx = 0; idx < 8; idx += 1) {
				expect(parallelContent).toContain(
					`<!-- petrus-op=${String(10 + idx)}:gate.publish/1:sha-${String(idx)} -->`,
				);
			}

			// 1a2 stale-lock recovery:
			// (a) Dead PID in owner file (e.g. publisher received SIGKILL mid-lock) is reclaimed immediately.
			const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
			const deadPid = deadChild.pid;
			expect(deadPid).toBeTypeOf("number");
			await new Promise<void>((resolveExit) => {
				deadChild.once("exit", () => {
					resolveExit();
				});
			});
			const deadPidReport = join(tmp.dir, "dead-pid-report.md");
			mkdirSync(`${deadPidReport}.lock`, { recursive: true });
			writeFileSync(join(`${deadPidReport}.lock`, "owner"), `${String(deadPid)}\n`, "utf8");
			const deadPidPublished = publishReportIdempotently(deadPidReport, {
				instanceId: 91,
				operationId: "op-dead-pid",
				seq: 1,
				maxLockAttempts: 5,
			});
			expect(deadPidPublished.written).toBe(true);
			expect(readFileSync(deadPidReport, "utf8")).toContain("<!-- petrus-op=91:op-dead-pid -->");

			// (b) Ownerless lock dir (plus stale .reclaim guard) left by SIGKILL is reclaimed once staleLockMs elapses.
			const staleMtimeReport = join(tmp.dir, "stale-mtime-report.md");
			mkdirSync(`${staleMtimeReport}.lock`, { recursive: true });
			mkdirSync(`${staleMtimeReport}.lock.reclaim`, { recursive: true });
			const staleMtimePublished = publishReportIdempotently(staleMtimeReport, {
				instanceId: 92,
				operationId: "op-stale-mtime",
				seq: 1,
				maxLockAttempts: 5,
				staleLockMs: 1_000,
				now: () => Date.now() + 60_000,
			});
			expect(staleMtimePublished.written).toBe(true);
			expect(readFileSync(staleMtimeReport, "utf8")).toContain("<!-- petrus-op=92:op-stale-mtime -->");

			// (c) 1a: Live holder is NEVER stolen even when its lock mtime is far older than staleLockMs!
			const lockedReport = join(tmp.dir, "locked-report.md");
			mkdirSync(`${lockedReport}.lock`, { recursive: true });
			writeFileSync(join(`${lockedReport}.lock`, "owner"), `${String(process.pid)}:live-token\n`, "utf8");
			try {
				expect(() =>
					publishReportIdempotently(lockedReport, {
						instanceId: 1,
						operationId: "op-locked",
						seq: 1,
						maxLockAttempts: 2,
						staleLockMs: 500,
						now: () => Date.now() + 60_000,
					}),
				).toThrow("timed out acquiring report lock");
				expect(readFileSync(join(`${lockedReport}.lock`, "owner"), "utf8").trim()).toBe(
					`${String(process.pid)}:live-token`,
				);
			} finally {
				rmSync(`${lockedReport}.lock`, { recursive: true, force: true });
			}

			// (d) 1b: Prompt CLI restart reclaims a brand-new ownerless lock within default wait (~500ms <= 2s),
			// and createReadinessShellRunner forwards `now` so shell.ts also recovers ownerless locks.
			const promptCliReport = join(tmp.dir, "prompt-cli-report.md");
			mkdirSync(`${promptCliReport}.lock`, { recursive: true });
			const promptCliRun = await runNodeAsync(
				[PUBLISH_CLI_PATH, "--seq", "1", "--report", promptCliReport, "--sha", "sha-prompt"],
				{
					...process.env,
					PETRUS_INSTANCE_ID: "93",
					PETRUS_OPERATION_ID: "op-prompt-cli",
				},
			);
			expect(promptCliRun.exitCode).toBe(0);
			expect(readFileSync(promptCliReport, "utf8")).toContain("<!-- petrus-op=93:op-prompt-cli:sha-prompt -->");

			const shellReport = join(tmp.dir, "shell-stale-report.md");
			mkdirSync(`${shellReport}.lock`, { recursive: true });
			const shellRunner = createReadinessShellRunner({
				reportPath: shellReport,
				now: () => Date.now() + 5_000,
			});
			const shellResult = await shellRunner.run({
				instanceId: asConversationId(94),
				operationId: operationId("op-shell-stale"),
				transition: transitionId("gate.publish"),
				binding: { o: 1 },
				command: "publish.local",
				args: ["--seq", "1"],
				timeoutMs: 5_000,
				signal: new AbortController().signal,
			});
			expect(shellResult.exitCode).toBe(0);
			expect(readFileSync(shellReport, "utf8")).toContain("<!-- petrus-op=94:op-shell-stale -->");

			// (e) 1c: Pre-existing regular file or directory with unrelated files at lock path throws and is untouched!
			const fileAtLockReport = join(tmp.dir, "file-at-lock-report.md");
			writeFileSync(`${fileAtLockReport}.lock`, "do-not-delete", "utf8");
			expect(() =>
				publishReportIdempotently(fileAtLockReport, {
					instanceId: 95,
					operationId: "op-file-lock",
					seq: 1,
					maxLockAttempts: 3,
					staleLockMs: 0,
					now: () => Date.now() + 60_000,
				}),
			).toThrow("refusing to touch non-directory report lock path");
			expect(readFileSync(`${fileAtLockReport}.lock`, "utf8")).toBe("do-not-delete");

			const dirtyLockReport = join(tmp.dir, "dirty-lock-report.md");
			mkdirSync(`${dirtyLockReport}.lock`, { recursive: true });
			writeFileSync(join(`${dirtyLockReport}.lock`, "important.txt"), "precious", "utf8");
			expect(() =>
				publishReportIdempotently(dirtyLockReport, {
					instanceId: 96,
					operationId: "op-dirty-lock",
					seq: 1,
					maxLockAttempts: 3,
					staleLockMs: 0,
					now: () => Date.now() + 60_000,
				}),
			).toThrow("refusing to remove report lock directory with unexpected contents");
			expect(readFileSync(join(`${dirtyLockReport}.lock`, "important.txt"), "utf8")).toBe("precious");

			const dirtyReclaimReport = join(tmp.dir, "dirty-reclaim-report.md");
			mkdirSync(`${dirtyReclaimReport}.lock`, { recursive: true });
			mkdirSync(`${dirtyReclaimReport}.lock.reclaim`, { recursive: true });
			writeFileSync(join(`${dirtyReclaimReport}.lock.reclaim`, "keep.txt"), "safe", "utf8");
			expect(() =>
				publishReportIdempotently(dirtyReclaimReport, {
					instanceId: 97,
					operationId: "op-dirty-reclaim",
					seq: 1,
					maxLockAttempts: 3,
					staleLockMs: 0,
					now: () => Date.now() + 60_000,
				}),
			).toThrow("refusing to remove report lock directory with unexpected contents");
			expect(readFileSync(join(`${dirtyReclaimReport}.lock.reclaim`, "keep.txt"), "utf8")).toBe("safe");
		} finally {
			tmp.cleanup();
		}
	});

	test("CI fails closed without ciCommand or sha, and tests exact commit sha from SQLite PETRUS_DB_PATH even after HEAD moves", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(3_500);
		try {
			const reportPath = join(tmp.dir, "report.md");
			const defaultRunner = createReadinessShellRunner({ reportPath });
			const controller = new AbortController();

			expect(parseCommandSpec("node check.mjs --flag")).toStrictEqual(["node", "check.mjs", "--flag"]);
			expect(parseCommandSpec("   ")).toBeUndefined();
			expect(parseCommandSpec(undefined)).toBeUndefined();

			// Fail closed when no CI command is configured.
			const unconfiguredCi = await defaultRunner.run({
				instanceId: asConversationId(1),
				operationId: operationId("ci-none"),
				transition: transitionId("ci.run_ci"),
				binding: { s: 1 },
				command: "node",
				args: ["examples/pr-readiness/src/ci-cli.ts", "--seq", "1"],
				timeoutMs: 5_000,
				signal: controller.signal,
			});
			expect(unconfiguredCi.exitCode).toBe(1);
			expect(unconfiguredCi.stderr).toContain("no CI command configured");

			// Fail closed when sha is missing (NEVER test live working tree!).
			const missingSha = await runSnapshotCi({
				command: {
					instanceId: asConversationId(1),
					operationId: operationId("ci-no-sha"),
					transition: transitionId("ci.run_ci"),
					binding: {},
					command: "ci.local",
					args: [],
					timeoutMs: 5_000,
					signal: controller.signal,
				},
				ciCommand: [process.execPath, "-e", "process.exit(0)"],
				repoPath: tmp.dir,
				sha: undefined,
				nodeRunner: defaultRunner,
			});
			expect(missingSha.exitCode).toBe(1);
			expect(missingSha.stderr).toContain("refusing to test live working tree");

			const unknown = await defaultRunner.run({
				instanceId: asConversationId(1),
				operationId: operationId("bad-1"),
				transition: transitionId("ci.run_ci"),
				binding: {},
				command: "rm",
				args: ["-rf", "/"],
				timeoutMs: 5_000,
				signal: controller.signal,
			});
			expect(unknown.exitCode).toBe(127);

			// Commit 1 fails check.mjs, then Commit 2 fixes check.mjs so HEAD passes.
			// Reading seq=1 from SQLite PETRUS_DB_PATH via ci-cli.ts MUST still test Commit 1 and FAIL!
			initLocalGitRepo(tmp.dir);
			const sha1 = commitLocalFiles(
				tmp.dir,
				{ "check.mjs": 'process.stderr.write("commit-1-broken\\n"); process.exit(1);\n' },
				"commit 1 broken",
			);
			const sqlitePath = join(tmp.dir, "ci-lookup.db");
			const host = await openReadinessHost({
				sqlitePath,
				reportPath,
				repoPath: tmp.dir,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("sql-sha"),
				agentPort: scriptedAgentPort({ prefix: "sql-sha" }),
				evaluateCi: () => Promise.resolve({ pass: true, output: "stub" }),
			});
			let instanceId: ReturnType<typeof asConversationId>;
			try {
				const { started } = await deployAndStartReadiness(host, {
					repoPath: tmp.dir,
					pollIntervalMs: 500,
					emitInitial: true,
				});
				instanceId = started.instanceId;
				await waitForCondition(
					async () => (await readCommitMetadata(host.harness, instanceId, 1, ctx))?.sha === sha1,
				);
				// Now advance HEAD to passing Commit 2 and wait for delta commit-meta:2 to persist!
				const sha2 = commitLocalFiles(
					tmp.dir,
					{ "check.mjs": 'process.stdout.write("commit-2-green\\n"); process.exit(0);\n' },
					"commit 2 green",
				);
				clock.advance(600);
				await waitForCondition(
					async () => (await readCommitMetadata(host.harness, instanceId, 2, ctx))?.sha === sha2,
				);

				// Read-only SQLite lookup reads both base (seq=1) and delta (seq=2) while host holds writer lock!
				expect(readCommitShaFromSqlite(sqlitePath, instanceId, 1)).toBe(sha1);
				expect(readCommitShaFromSqlite(sqlitePath, instanceId, 2)).toBe(sha2);
				expect(readCommitShaFromSqlite(sqlitePath, instanceId, 3)).toBeUndefined();
				expect(readCommitShaFromSqlite(undefined, instanceId, 1)).toBeUndefined();
				expect(readCommitShaFromSqlite(sqlitePath, 9999, 1)).toBeUndefined();

				// ci-cli.ts without --sha reads sha1 from PETRUS_DB_PATH for --seq 1 and FAILS even though HEAD is green sha2!
				const cliFail = await runNodeAsync([CI_CLI_PATH, "--seq", "1", "--repo", tmp.dir], {
					...process.env,
					PETRUS_DB_PATH: sqlitePath,
					PETRUS_INSTANCE_ID: String(instanceId),
					PETRUS_OPERATION_ID: "ci.run_ci/1",
					PETRUS_CI_CMD: `${process.execPath} check.mjs`,
				});
				expect(cliFail.exitCode).toBe(1);
				expect(cliFail.stderr).toContain("commit-1-broken");

				// ci-cli.ts for --seq 2 reads sha2 from PETRUS_DB_PATH and PASSES!
				const cliPass = await runNodeAsync([CI_CLI_PATH, "--seq", "2", "--repo", tmp.dir], {
					...process.env,
					PETRUS_DB_PATH: sqlitePath,
					PETRUS_INSTANCE_ID: String(instanceId),
					PETRUS_OPERATION_ID: "ci.run_ci/2",
					PETRUS_CI_CMD: `${process.execPath} check.mjs`,
				});
				expect(cliPass.exitCode).toBe(0);
				expect(cliPass.stdout).toContain("commit-2-green");

				// ci-cli.ts without --sha and without PETRUS_DB_PATH MUST fail closed (never fall back to mutable HEAD!).
				const cliNoDb = await runNodeAsync([CI_CLI_PATH, "--seq", "2", "--repo", tmp.dir], {
					PATH: process.env.PATH ?? "",
					PETRUS_CI_CMD: `${process.execPath} check.mjs`,
				});
				expect(cliNoDb.exitCode).toBe(1);
				expect(cliNoDb.stderr).toContain("refusing to test live working tree");
			} finally {
				await host.close(ctx);
			}

			// Bad SHA checkout failure path.
			const badSha = await runSnapshotCi({
				command: {
					instanceId: asConversationId(1),
					operationId: operationId("ci-bad-sha"),
					transition: transitionId("ci.run_ci"),
					binding: {},
					command: "ci.local",
					args: [],
					timeoutMs: 5_000,
					signal: controller.signal,
				},
				ciCommand: [process.execPath, "-e", "process.exit(0)"],
				repoPath: tmp.dir,
				sha: "0000000000000000000000000000000000000000",
				nodeRunner: defaultRunner,
			});
			expect(badSha.exitCode).not.toBe(0);
			expect(badSha.stderr).toContain("failed to checkout commit");

			await expect(
				defaultRunner.run({
					instanceId: asConversationId(1),
					operationId: operationId("pub-bad"),
					transition: transitionId("gate.publish"),
					binding: {},
					command: "node",
					args: ["examples/pr-readiness/src/publish-cli.ts", "--seq", "not-a-number"],
					timeoutMs: 5_000,
					signal: controller.signal,
				}),
			).rejects.toThrow("expected --seq");

			await expect(
				defaultRunner.run({
					instanceId: asConversationId(1),
					operationId: operationId("pub-missing"),
					transition: transitionId("gate.publish"),
					binding: {},
					command: "publish.local",
					args: [],
					timeoutMs: 5_000,
					signal: controller.signal,
				}),
			).rejects.toThrow("expected --seq");
		} finally {
			tmp.cleanup();
		}
	});

	test("main.ts --once handles >3s CI without timing out and preserves reports across independent ephemeral runs", async () => {
		const tmp = makeTempDir();
		try {
			const mainReportPath = join(tmp.dir, "main-report.md");
			const mainPath = join(readinessPaths.root, "src", "main.ts");
			initLocalGitRepo(tmp.dir);
			// Commit 1 uses a 3.3-second CI check (longer than the old 3s polling cap!).
			const sha1 = commitLocalFiles(
				tmp.dir,
				{
					"check.mjs": 'setTimeout(() => { process.stdout.write("slow-ci-ok\\n"); process.exit(0); }, 3300);\n',
				},
				"commit 1 slow ci",
			);

			const run1 = await runNodeAsync([
				mainPath,
				"--repo",
				tmp.dir,
				"--report",
				mainReportPath,
				"--ci-cmd",
				`${process.execPath} check.mjs`,
				"--once",
			]);
			expect(run1.exitCode).toBe(0);
			expect(run1.stdout).toContain('"workflowId": "pr-readiness"');

			// Second independent ephemeral run (no --db, same in-memory instanceId!) on Commit 2 MUST NOT collide!
			const sha2 = commitLocalFiles(
				tmp.dir,
				{ "check.mjs": 'process.stdout.write("fast-ci-ok\\n"); process.exit(0);\n' },
				"commit 2 fast ci",
			);
			const run2 = execFileSync(
				process.execPath,
				[
					mainPath,
					"--repo",
					tmp.dir,
					"--report",
					mainReportPath,
					"--ci-cmd",
					`${process.execPath} check.mjs`,
					"--once",
				],
				{ encoding: "utf8" },
			);
			expect(run2).toContain('"workflowId": "pr-readiness"');

			const report = readFileSync(mainReportPath, "utf8");
			expect(report).toContain(`Commit: \`${sha1}\``);
			expect(report).toContain(`Commit: \`${sha2}\``);
			expect(report.match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(2);
		} finally {
			tmp.cleanup();
		}
	}, 20_000);

	test("loadReadinessManifest overrides and openReadinessHost custom runner/callbacks work cleanly", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(7_000);
		try {
			const manifest = loadReadinessManifest({
				workflowId: "custom-wf",
				repoPath: tmp.dir,
				ref: "main",
				pollIntervalMs: 1_000,
				emitInitial: true,
				startLimit: 100,
			});
			expect(manifest.workflowId).toBe("custom-wf");
			expect(manifest.startLimit).toBe(100);
			expect(manifest.ingress?.[0]?.config).toMatchObject({
				repoPath: tmp.dir,
				ref: "main",
				pollIntervalMs: 1_000,
				emitInitial: true,
				tokenMode: "seq",
			});

			const badNet = join(tmp.dir, "bad.pnet");
			writeFileSync(badNet, "not valid pnet syntax !!!\n", "utf8");
			expect(() => loadReadinessLoweredNet(badNet)).toThrow();

			const customShellCalls: string[] = [];
			const ingressErrors: unknown[] = [];
			const host = await openReadinessHost({
				storage: new MemoryStorage(),
				reportPath: join(tmp.dir, "report.md"),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("custom"),
				agentPort: scriptedAgentPort({ prefix: "custom" }),
				shellRunner: {
					run: (cmd) => {
						customShellCalls.push(cmd.command);
						return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
					},
				},
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "abcd1234\n", stderr: "" }),
				onIngressError: (err) => {
					ingressErrors.push(err);
				},
				autoResume: true,
			});
			try {
				await deployAndStartReadiness(host, { includeGitIngress: false });
				expect(ingressErrors).toStrictEqual([]);
				expect(customShellCalls).toStrictEqual([]);
			} finally {
				await host.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("createReadinessIngressRegistry maps real local Git commits to finite Seq and persists SHA in SensorCursorsDoc", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(3_000);
		try {
			initLocalGitRepo(tmp.dir);
			const sha1 = commitLocalFiles(tmp.dir, { "a.txt": "v1\n" }, "commit 1");
			expect(sha1).toHaveLength(40);

			const port = scriptedAgentPort({ prefix: "git-meta" });
			const host = await openReadinessHost({
				storage: new MemoryStorage(),
				reportPath: join(tmp.dir, "report.md"),
				repoPath: tmp.dir,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("git"),
				agentPort: port,
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				const { started } = await deployAndStartReadiness(host, {
					repoPath: tmp.dir,
					pollIntervalMs: 500,
					emitInitial: true,
				});
				await waitForCondition(async () => {
					const meta = await readCommitMetadata(host.harness, started.instanceId, 1, ctx);
					return meta?.sha === sha1;
				});
				const meta = await readCommitMetadata(host.harness, started.instanceId, 1, ctx);
				expect(meta).toStrictEqual({ seq: 1, sha: sha1, base: "" });
				expect(commitMetadataKey(1)).toBe("commit-meta:1");
				expect(await readCommitMetadata(host.harness, started.instanceId, 2, ctx)).toBeUndefined();
			} finally {
				await host.close(ctx);
			}

			// Verify maxSeq boundary rejection directly on the wrapped ingress extension.
			const reg = createReadinessIngressRegistry(1);
			const gitSensor = reg.get("git.local");
			expect(gitSensor).toBeDefined();
			expect(createDefaultIngressRegistry().get("git.local")).toBeDefined();
			const errors: unknown[] = [];
			let pollCount = 0;
			let emittedCount = 0;
			const handle = await gitSensor?.start(
				{
					repoPath: tmp.dir,
					ref: "HEAD",
					place: "review.commits",
					pollIntervalMs: 100,
					emitInitial: true,
					tokenMode: "seq",
				},
				() => {
					emittedCount += 1;
					return Promise.resolve({
						ingress: { kind: "ingress", requestId: "r", tokens: {}, at: 0 },
						fired: [],
						reserved: [],
					});
				},
				{
					clock,
					setTimer: clock.setTimer,
					bootId: "b1",
					runCommand: () => {
						pollCount += 1;
						return Promise.resolve({ exitCode: 0, stdout: `sha-${String(pollCount)}\n`, stderr: "" });
					},
					onError: (err) => {
						errors.push(err);
					},
				},
			);
			await waitForCondition(() => Promise.resolve(emittedCount >= 1));
			await new Promise<void>((r) => {
				setTimeout(r, 15);
			});
			clock.advance(200);
			await waitForCondition(() => Promise.resolve(errors.length >= 1));
			expect(String(errors[0])).toContain("exceeds finite net Seq domain");
			await handle?.stop();

			// Verify legacy commit-object normalization and review-memory send/missing-artifact passthrough.
			const commitTokens: unknown[] = [];
			const cursors: Record<string, unknown> = {};
			const handleCommit = await gitSensor?.start(
				{
					repoPath: tmp.dir,
					ref: "HEAD",
					place: "review.commits",
					pollIntervalMs: 100,
					emitInitial: true,
					tokenMode: "commit",
				},
				(event) => {
					commitTokens.push(event.tokens);
					return Promise.resolve({
						ingress: { kind: "ingress", requestId: event.requestId, tokens: {}, at: 0 },
						fired: [],
						reserved: [],
					});
				},
				{
					clock,
					setTimer: clock.setTimer,
					bootId: "b2",
					runCommand: () => Promise.resolve({ exitCode: 0, stdout: "legacysha\n", stderr: "" }),
					writeCursor: (k, v) => {
						cursors[k] = v;
						return Promise.resolve();
					},
					onError: () => undefined,
				},
			);
			await waitForCondition(() => Promise.resolve(commitTokens.length >= 1));
			expect(commitTokens[0]).toStrictEqual({ [placeId("review.commits")]: [1] });
			expect(cursors["commit-meta:1"]).toStrictEqual({ seq: 1, sha: "legacysha", base: "" });
			await handleCommit?.stop();

			const basePort = scriptedAgentPort({ prefix: "mem-send" });
			const wrappedPort = createReviewMemoryAgentPort(basePort, () => undefined);
			const sent = await wrappedPort.send(
				{
					instanceId: asConversationId(1),
					operationId: operationId("op-send"),
					transition: transitionId("review.review"),
					binding: { w: { c: 2, m: 1 } },
					prompt: "continue",
					allowedVariants: ["reviewed"],
					conversationId: externalConversationId("conv-1"),
				},
				new AbortController().signal,
			);
			expect(sent.conversationId).toBe("conv-1");
			expect(reviewFindingsArtifactId(1)).toBe("review-findings:1");
			const memHost = await openReadinessHost({
				storage: new MemoryStorage(),
				reportPath: join(tmp.dir, "mem-report.md"),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("mem"),
				agentPort: basePort,
				evaluateCi: () => Promise.resolve({ pass: true, output: "ok" }),
			});
			try {
				const { started: memStarted } = await deployAndStartReadiness(memHost, { includeGitIngress: false });
				expect(await readReviewFindings(memHost.harness, memStarted.instanceId, 1, ctx)).toBeUndefined();
				await memHost.artifacts.put(
					memStarted.instanceId,
					{ id: reviewFindingsArtifactId(1), kind: "review-findings", content: "{bad json", createdAt: 1 },
					ctx,
				);
				expect(await readReviewFindings(memHost.harness, memStarted.instanceId, 1, ctx)).toBeUndefined();
			} finally {
				await memHost.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("readApprovalNoteFromSqlite and publish-cli include the human approval note from SQLite PendingOpsDoc", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(9_000);
		try {
			await verifyApprovalNoteRoundTrip(tmp.dir, clock);
		} finally {
			tmp.cleanup();
		}
	});
});

async function waitForTransitionOp(
	host: Awaited<ReturnType<typeof openReadinessHost>>,
	id: Awaited<ReturnType<typeof deployAndStartReadiness>>["started"]["instanceId"],
	transition: string,
): Promise<string> {
	let opId = "";
	await waitForCondition(async () => {
		const found = (await host.snapshot(id, ctx))?.pendingOps.find((op) => op.transition === transition);
		opId = found?.operationId ?? "";
		return opId !== "";
	});
	return opId;
}

async function verifyApprovalNoteRoundTrip(dir: string, clock: ReturnType<typeof createTestClock>): Promise<void> {
	initLocalGitRepo(dir);
	const sha1 = commitLocalFiles(dir, { "app.txt": "ok\n" }, "commit 1");
	const sqlitePath = join(dir, "note.sqlite");
	const host = await openReadinessHost({
		sqlitePath,
		reportPath: join(dir, "note-report.md"),
		repoPath: dir,
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("note"),
		agentPort: scriptedAgentPort({ prefix: "note" }),
		evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
	});
	try {
		const { started } = await deployAndStartReadiness(host, {
			repoPath: dir,
			pollIntervalMs: 500,
			emitInitial: true,
		});
		const id = started.instanceId;
		const reviewOpId = await waitForTransitionOp(host, id, "review.review");
		await host.settle({ instanceId: id, operationId: reviewOpId, result: { variant: "reviewed" } }, ctx);
		const approveOpId = await waitForTransitionOp(host, id, "gate.approve_action");
		expect(readApprovalNoteFromSqlite(sqlitePath, id)).toBeUndefined();
		expect(readApprovalNoteFromSqlite(undefined, id)).toBeUndefined();

		await host.decide(
			{
				instanceId: id,
				operationId: approveOpId,
				decision: { variant: "publish", note: "Approved after live E2E review" },
			},
			ctx,
		);
		await host.waitUntilQuiescent(ctx);

		expect(readApprovalNoteFromSqlite(sqlitePath, id)).toBe("Approved after live E2E review");
		const cliReport = join(dir, "cli-note-report.md");
		const cliRun = await runNodeAsync([PUBLISH_CLI_PATH, "--seq", "1", "--report", cliReport], {
			...process.env,
			PETRUS_DB_PATH: sqlitePath,
			PETRUS_INSTANCE_ID: String(id),
			PETRUS_OPERATION_ID: "gate.publish/e2e",
		});
		expect(cliRun.exitCode).toBe(0);
		const reportText = readFileSync(cliReport, "utf8");
		expect(reportText).toContain(`<!-- petrus-op=${String(id)}:gate.publish/e2e:${sha1} -->`);
		expect(reportText).toContain("Decision note: Approved after live E2E review");

		// Commit 2 approved WITHOUT a note must clear the latest approval note (never inherit Commit 1's note!).
		commitLocalFiles(dir, { "app.txt": "ok-2\n" }, "commit 2");
		clock.advance(600);
		const review2Id = await waitForTransitionOp(host, id, "review.review");
		await host.settle({ instanceId: id, operationId: review2Id, result: { variant: "reviewed" } }, ctx);
		const approve2Id = await waitForTransitionOp(host, id, "gate.approve_action");
		await host.decide({ instanceId: id, operationId: approve2Id, decision: { variant: "publish" } }, ctx);
		await host.waitUntilQuiescent(ctx);
		expect(readApprovalNoteFromSqlite(sqlitePath, id)).toBeUndefined();

		// Equal-timestamp tie-break must order op sequence numerically (/10 beats /9, not lexicographical "9" > "10").
		await verifyEqualTimestampNumericApprovalTieBreak(dir, clock);
	} finally {
		await host.close(ctx);
	}
}

async function verifyEqualTimestampNumericApprovalTieBreak(
	dir: string,
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const { PendingOpsDoc, settlePendingOp } = await import("@petrus/drivers");
	const sqlitePath = join(dir, "tiebreak.sqlite");
	const host = await openReadinessHost({
		sqlitePath,
		reportPath: join(dir, "tie-report.md"),
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("tie"),
		agentPort: scriptedAgentPort({ prefix: "tie" }),
		evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
	});
	try {
		const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
		const id = started.instanceId;
		await host.harness.commit(async (tx) => {
			await settlePendingOp(tx, id, operationId("gate.approve_action/9"), 5_000, {
				variant: "publish",
				note: "older-9",
			});
			await settlePendingOp(tx, id, operationId("gate.approve_action/10"), 5_000, {
				variant: "publish",
				note: "newer-10",
			});
			const doc = await tx.doc(PendingOpsDoc, id);
			expect(Object.keys(doc.settled)).toContain("gate.approve_action/10");
		}, ctx);
		expect(readApprovalNoteFromSqlite(sqlitePath, id)).toBe("newer-10");
	} finally {
		await host.close(ctx);
	}
}
