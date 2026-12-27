import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listPendingOps, scriptedAgentPort } from "@petrus/drivers";
import { placeId, tokensAt } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { deployAndStartReadiness, openReadinessHost } from "../src/harness.ts";
import { publicationMarker } from "../src/publish.ts";
import { readReviewFindings } from "../src/review-memory.ts";
import type { LocalCiEvaluator } from "../src/shell.ts";
import {
	assertReplayMatchesState,
	commitLocalFiles,
	createNonceSource,
	createTestClock,
	ctx,
	deliverCommit,
	initLocalGitRepo,
	makeTempDir,
	waitForCondition,
	waitForPendingTransition,
} from "./helpers.ts";

function createDeferredCi(): {
	readonly evaluateCi: LocalCiEvaluator;
	readonly startedSeqs: number[];
	readonly resolveSeq: (seq: number, pass: boolean) => void;
} {
	const startedSeqs: number[] = [];
	const waiters = new Map<number, (outcome: { readonly pass: boolean; readonly output: string }) => void>();
	return {
		startedSeqs,
		evaluateCi: ({ seq }) => {
			startedSeqs.push(seq);
			return new Promise((resolveOutcome) => {
				waiters.set(seq, resolveOutcome);
			});
		},
		resolveSeq: (seq, pass) => {
			const done = waiters.get(seq);
			if (done === undefined) {
				throw new Error(`no pending CI run for seq ${String(seq)}`);
			}
			waiters.delete(seq);
			done({ pass, output: pass ? `ci seq ${String(seq)} ok` : `ci seq ${String(seq)} failed` });
		},
	};
}

function assertSingleCommitMarker(report: string, instanceId: string | number, sha: string): void {
	const markers = report.match(/<!-- petrus-op=[^\s]+ -->/g) ?? [];
	expect(markers).toHaveLength(1);
	const onlyMarker = markers[0] ?? "";
	const prefix = `<!-- petrus-op=${String(instanceId)}:`;
	const suffix = `:${sha} -->`;
	expect(onlyMarker.startsWith(prefix)).toBe(true);
	expect(onlyMarker.endsWith(suffix)).toBe(true);
	expect(onlyMarker).toBe(publicationMarker(instanceId, onlyMarker.slice(prefix.length, -suffix.length), sha));
}

function requireSnapshot<T>(snap: T | undefined, label = "snapshot"): T {
	if (snap === undefined) {
		throw new Error(`expected ${label}`);
	}
	return snap;
}

describe("pr-readiness composed workflow scenarios and pr-review parity", () => {
	test("skip-b and arrival-first parity: commits 2 and 3 arrive during commit 1 review, skipping 2 and carrying findings from 1 into review 3", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(1_000);
		const port = scriptedAgentPort({ prefix: "skip-b" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("skip-b"),
			agentPort: port,
			evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");
			expect(rev1.profile).toBe("pr-reviewer");
			expect(rev1.prompt).toContain("commit seq 1 (prior reviewed seq 0)");

			// Commits 2 and 3 arrive while commit 1's review is still running (arrival-first + skip-b).
			await deliverCommit(host, started.instanceId, 2);
			await deliverCommit(host, started.instanceId, 3);
			await waitForCondition(async () => {
				const snap = await host.snapshot(started.instanceId, ctx);
				return tokensAt(snap?.state.marking ?? {}, placeId("review.current"))[0] === 3;
			});

			// Commit 1 review settles with a concrete finding -> withheld, commit 2 skipped, commit 3 receives commit 1's finding!
			const findingFromA = "finding: cross-tenant OR condition in auth.ts";
			const settled1 = await host.settle(
				{
					instanceId: started.instanceId,
					operationId: rev1.operationId,
					result: { variant: "reviewed", summary: findingFromA },
				},
				ctx,
			);
			expect(settled1).toStrictEqual({ accepted: true, status: "delivered" });

			const rev3 = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
			expect(rev3.prompt).toContain("commit seq 3 (prior reviewed seq 1)");
			expect(port.dispatches.map((d) => d.binding)).toStrictEqual([{ w: { c: 1, m: 0 } }, { w: { c: 3, m: 1 } }]);
			expect(port.dispatches[1]?.prompt).toContain(`Prior findings from commit seq 1:\n- ${findingFromA}`);
			expect(await readReviewFindings(host.harness, started.instanceId, 1, ctx)).toStrictEqual({
				seq: 1,
				findings: [findingFromA],
			});

			await host.settle(
				{ instanceId: started.instanceId, operationId: rev3.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			const gateOp = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
			expect(gateOp.prompt).toContain("commit seq 3");

			await host.decide(
				{ instanceId: started.instanceId, operationId: gateOp.operationId, decision: { variant: "hold" } },
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(tokensAt(finalSnap.state.marking, placeId("review.current"))).toStrictEqual([3]);
			expect(tokensAt(finalSnap.state.marking, placeId("review.memory"))).toStrictEqual([3]);
			expect(tokensAt(finalSnap.state.marking, placeId("review.review_ready"))).toStrictEqual([3]);
			expect(tokensAt(finalSnap.state.marking, placeId("gate.decided"))).toStrictEqual([3]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("selection-first and withhold parity: commit 2 selected before commit 3 arrives, then withheld while commit 3 carries memory 2", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(2_000);
		const port = scriptedAgentPort({ prefix: "sel-first" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("sel"),
			agentPort: port,
			evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			const gate1 = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
			await host.decide(
				{
					instanceId: started.instanceId,
					operationId: gate1.operationId,
					decision: { variant: "request_changes", note: "needs follow-up" },
				},
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			// Commit 2 arrives and is selected before commit 3 arrives (selection-first).
			await deliverCommit(host, started.instanceId, 2);
			const rev2 = await waitForPendingTransition(host, started.instanceId, "review.review");
			expect(rev2.prompt).toContain("commit seq 2 (prior reviewed seq 1)");

			// Commit 3 arrives while commit 2 is in flight -> commit 2's report is withheld without changing review_ready (still 1).
			await deliverCommit(host, started.instanceId, 3);
			await waitForCondition(async () => {
				const snap = await host.snapshot(started.instanceId, ctx);
				return tokensAt(snap?.state.marking ?? {}, placeId("review.current"))[0] === 3;
			});
			await host.settle(
				{
					instanceId: started.instanceId,
					operationId: rev2.operationId,
					result: { variant: "reviewed", summary: "finding from B" },
				},
				ctx,
			);

			const rev3 = await waitForPendingTransition(host, started.instanceId, "review.review", rev2.operationId);
			expect(rev3.prompt).toContain("commit seq 3 (prior reviewed seq 2)");
			expect(port.dispatches[2]?.prompt).toContain("Prior findings from commit seq 2:\n- finding from B");
			const midSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(tokensAt(midSnap.state.marking, placeId("review.review_ready"))).toStrictEqual([1]);

			await host.settle(
				{ instanceId: started.instanceId, operationId: rev3.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			const gate3 = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
			await host.decide(
				{ instanceId: started.instanceId, operationId: gate3.operationId, decision: { variant: "hold" } },
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(port.dispatches.map((d) => d.binding)).toStrictEqual([
				{ w: { c: 1, m: 0 } },
				{ w: { c: 2, m: 1 } },
				{ w: { c: 3, m: 2 } },
			]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("stale CI failure is discarded cleanly without contaminating Current or consuming fix_budget", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(3_000);
		const port = scriptedAgentPort({ prefix: "stale-ci" });
		const ci = createDeferredCi();
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("stale"),
			agentPort: port,
			evaluateCi: ci.evaluateCi,
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			await waitForCondition(() => Promise.resolve(ci.startedSeqs.includes(1)));
			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");

			// Commit 2 is adopted BEFORE commit 1's CI finishes.
			await deliverCommit(host, started.instanceId, 2);
			await waitForCondition(async () => {
				const snap = await host.snapshot(started.instanceId, ctx);
				return tokensAt(snap?.state.marking ?? {}, placeId("review.current"))[0] === 2;
			});

			// Commit 1's stale CI fails -> discard_stale_ci drops it, preserving fix_budget == 1 and starting CI for commit 2.
			ci.resolveSeq(1, false);
			await waitForCondition(() => Promise.resolve(ci.startedSeqs.includes(2)));

			const afterStale = requireSnapshot(await host.snapshot(started.instanceId, ctx), "afterStale");
			expect(tokensAt(afterStale.state.marking, placeId("review.current"))).toStrictEqual([2]);
			expect(tokensAt(afterStale.state.marking, placeId("ci.fix_budget"))).toStrictEqual([1]);
			expect(tokensAt(afterStale.state.marking, placeId("ci.needs_human"))).toStrictEqual([]);

			// Finish commit 2 cleanly.
			ci.resolveSeq(2, true);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			const rev2 = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev2.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			const gate = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
			await host.decide(
				{ instanceId: started.instanceId, operationId: gate.operationId, decision: { variant: "hold" } },
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(tokensAt(finalSnap.state.marking, placeId("ci.fix_budget"))).toStrictEqual([1]);
			expect(tokensAt(finalSnap.state.marking, placeId("ci.ci_green"))).toStrictEqual([2]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("end-to-end local Git repo: CI fail consumes fix_budget, ci-fixer commits fix, CI passes, human publishes once with instance-scoped petrus-op marker", async () => {
		const tmp = makeTempDir();
		const reportPath = join(tmp.dir, "report.md");
		const clock = createTestClock(4_000);
		const port = scriptedAgentPort({ prefix: "e2e-git" });
		try {
			const repoTmp = makeTempDir("petrus-git-repo-");
			try {
				initLocalGitRepo(repoTmp.dir);
				commitLocalFiles(
					repoTmp.dir,
					{ "check.mjs": 'process.stderr.write("broken test\\n"); process.exit(1);\n' },
					"commit 1: broken test",
				);

				const host = await openReadinessHost({
					sqlitePath: join(tmp.dir, "readiness.sqlite"),
					reportPath,
					repoPath: repoTmp.dir,
					clock,
					setTimer: clock.setTimer,
					nonce: createNonceSource("e2e"),
					agentPort: port,
					ciCommand: [process.execPath, "check.mjs"],
				});
				try {
					const { started } = await deployAndStartReadiness(host, {
						repoPath: repoTmp.dir,
						pollIntervalMs: 500,
						emitInitial: true,
					});

					// Commit 1 fails check.mjs -> consumes fix_budget -> parks on ci.diagnose_and_fix (profile: ci-fixer).
					const fixOp = await waitForPendingTransition(host, started.instanceId, "ci.diagnose_and_fix");
					expect(fixOp.profile).toBe("ci-fixer");
					expect(fixOp.prompt).toContain("commit seq 1 (0 fix budget remaining");

					const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");

					// ci-fixer commits a real fix into the local Git repo and settles `fixed`.
					const sha2 = commitLocalFiles(
						repoTmp.dir,
						{ "check.mjs": 'process.stdout.write("all tests green\\n"); process.exit(0);\n' },
						"commit 2: fix broken test",
					);
					await host.settle(
						{ instanceId: started.instanceId, operationId: fixOp.operationId, result: { variant: "fixed" } },
						ctx,
					);

					// Advance clock so git.local sensor polls and adopts Commit 2.
					clock.advance(600);
					await waitForCondition(async () => {
						const snap = await host.snapshot(started.instanceId, ctx);
						return tokensAt(snap?.state.marking ?? {}, placeId("review.current"))[0] === 2;
					});

					// Settle commit 1's review (withheld) -> commit 2's review runs and classifies -> CI 2 passes -> human gate!
					await host.settle(
						{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
						ctx,
					);
					const rev2 = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
					await host.settle(
						{ instanceId: started.instanceId, operationId: rev2.operationId, result: { variant: "reviewed" } },
						ctx,
					);

					const gateOp = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
					expect(gateOp.kind).toBe("human");
					expect(gateOp.options?.map((o) => o.variant)).toStrictEqual(["publish", "request_changes", "hold"]);

					const decided = await host.decide(
						{
							instanceId: started.instanceId,
							operationId: gateOp.operationId,
							decision: { variant: "publish", note: "LGTM" },
						},
						ctx,
					);
					expect(decided).toStrictEqual({ accepted: true, status: "delivered" });
					await host.waitUntilQuiescent(ctx);

					const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
					expect(tokensAt(finalSnap.state.marking, placeId("ci.fix_budget"))).toStrictEqual([0]);
					expect(tokensAt(finalSnap.state.marking, placeId("ci.ci_green"))).toStrictEqual([2]);
					expect(tokensAt(finalSnap.state.marking, placeId("gate.decided"))).toStrictEqual([2]);
					expect(await listPendingOps(host.harness, started.instanceId, ctx)).toStrictEqual([]);

					const report = readFileSync(reportPath, "utf8");
					expect(report).toContain(`Commit: \`${sha2}\``);
					expect(report).toContain("## PR Readiness Report (seq 2)");
					assertSingleCommitMarker(report, started.instanceId, sha2);
					await assertReplayMatchesState(host, finalSnap);
				} finally {
					await host.close(ctx);
				}
			} finally {
				repoTmp.cleanup();
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("two independent workflow instances publish to the same report file without colliding on operationId", async () => {
		const tmp = makeTempDir();
		const reportPath = join(tmp.dir, "shared-report.md");
		const clock = createTestClock(4_500);
		const port = scriptedAgentPort({ prefix: "two-inst" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("two"),
			agentPort: port,
			evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
		});
		try {
			const first = await deployAndStartReadiness(host, { includeGitIngress: false });
			const second = await host.start(
				{ workflowId: first.deployed.workflowId, versionId: first.deployed.versionId },
				ctx,
			);
			for (const instId of [first.started.instanceId, second.instanceId]) {
				await deliverCommit(host, instId, 1);
				const rev = await waitForPendingTransition(host, instId, "review.review");
				await host.settle(
					{ instanceId: instId, operationId: rev.operationId, result: { variant: "reviewed" } },
					ctx,
				);
				const gate = await waitForPendingTransition(host, instId, "gate.approve_action");
				await host.decide(
					{ instanceId: instId, operationId: gate.operationId, decision: { variant: "publish" } },
					ctx,
				);
			}
			await host.waitUntilQuiescent(ctx);

			const report = readFileSync(reportPath, "utf8");
			const markers = report.match(/<!-- petrus-op=[^\s]+ -->/g) ?? [];
			expect(markers).toHaveLength(2);
			expect(report).toContain(`<!-- petrus-op=${String(first.started.instanceId)}:`);
			expect(report).toContain(`<!-- petrus-op=${String(second.instanceId)}:`);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("CI failure exhausting fix_budget surfaces a live human escalation op in host.inbox() and settles cleanly", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(5_000);
		const port = scriptedAgentPort({ prefix: "exhaust" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("exhaust"),
			agentPort: port,
			evaluateCi: () => Promise.resolve({ pass: false, output: "still failing" }),
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			const fixOp = await waitForPendingTransition(host, started.instanceId, "ci.diagnose_and_fix");
			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");
			await host.settle(
				{ instanceId: started.instanceId, operationId: fixOp.operationId, result: { variant: "fixed" } },
				ctx,
			);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
				ctx,
			);

			// Commit 2 arrives and fails CI with fix_budget == 0 -> budget_spent routes 2 to gate.escalate_ci in host.inbox()!
			await deliverCommit(host, started.instanceId, 2);
			const rev2 = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev2.operationId, result: { variant: "reviewed" } },
				ctx,
			);

			const escOp = await waitForPendingTransition(host, started.instanceId, "gate.escalate_ci");
			expect(escOp.kind).toBe("human");
			expect(escOp.options?.map((o) => o.variant)).toStrictEqual(["acknowledge", "abort_pr"]);
			const inbox = await host.inbox(ctx);
			expect(inbox.pendingOps.some((op) => op.operationId === escOp.operationId && op.kind === "human")).toBe(true);

			await host.decide(
				{
					instanceId: started.instanceId,
					operationId: escOp.operationId,
					decision: { variant: "acknowledge", note: "taking over locally" },
				},
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(tokensAt(finalSnap.state.marking, placeId("ci.fix_budget"))).toStrictEqual([0]);
			expect(tokensAt(finalSnap.state.marking, placeId("ci.needs_human"))).toStrictEqual([]);
			expect(tokensAt(finalSnap.state.marking, placeId("ci.ci_green"))).toStrictEqual([0]);
			expect(tokensAt(finalSnap.state.marking, placeId("gate.decided"))).toStrictEqual([2]);
			expect(finalSnap.pendingOps).toStrictEqual([]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("choosing abort_pr on CI escalation permanently halts the human gate so later commits never trigger approval or publish", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(5_500);
		const port = scriptedAgentPort({ prefix: "abort-pr" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("abort-pr"),
			agentPort: port,
			// Commits 1 and 2 fail CI (exhausting budget); commit 3 passes CI after abort_pr.
			evaluateCi: ({ seq }) => Promise.resolve({ pass: seq === 3, output: seq === 3 ? "green" : "fail" }),
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			const fixOp = await waitForPendingTransition(host, started.instanceId, "ci.diagnose_and_fix");
			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");
			await host.settle(
				{ instanceId: started.instanceId, operationId: fixOp.operationId, result: { variant: "fixed" } },
				ctx,
			);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
				ctx,
			);

			await deliverCommit(host, started.instanceId, 2);
			const rev2 = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev2.operationId, result: { variant: "reviewed" } },
				ctx,
			);

			const escOp = await waitForPendingTransition(host, started.instanceId, "gate.escalate_ci");
			await host.decide(
				{ instanceId: started.instanceId, operationId: escOp.operationId, decision: { variant: "abort_pr" } },
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			// Submit commit 3 with passing CI and completed review: gate MUST stay permanently halted (no approve_action!).
			await deliverCommit(host, started.instanceId, 3);
			const rev3 = await waitForPendingTransition(host, started.instanceId, "review.review", rev2.operationId);
			await host.settle(
				{ instanceId: started.instanceId, operationId: rev3.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(tokensAt(finalSnap.state.marking, placeId("review.review_ready"))).toStrictEqual([3]);
			expect(tokensAt(finalSnap.state.marking, placeId("ci.ci_green"))).toStrictEqual([3]);
			expect(tokensAt(finalSnap.state.marking, placeId("gate.pr_aborted"))).toStrictEqual([2]);
			expect(tokensAt(finalSnap.state.marking, placeId("gate.decided"))).toStrictEqual([]);
			expect(finalSnap.pendingOps).toStrictEqual([]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});

	test("abort vs petrus_settle race returns { accepted: false, status: 'closed' } with clean marking and matching replay", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(6_000);
		const port = scriptedAgentPort({ prefix: "abort-race" });
		const host = await openReadinessHost({
			sqlitePath: join(tmp.dir, "readiness.sqlite"),
			reportPath: join(tmp.dir, "report.md"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("abort"),
			agentPort: port,
			evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
		});
		try {
			const { started } = await deployAndStartReadiness(host, { includeGitIngress: false });
			await deliverCommit(host, started.instanceId, 1);

			const rev1 = await waitForPendingTransition(host, started.instanceId, "review.review");
			const abortStatus = await host.abort({ instanceId: started.instanceId, operationId: rev1.operationId }, ctx);
			expect(abortStatus).toBe("marked");

			// Wait for abort handler to release memory back to 0, then settle the aborted operation.
			await waitForCondition(async () => {
				const pending = await listPendingOps(host.harness, started.instanceId, ctx);
				return pending.every((op) => op.operationId !== rev1.operationId);
			});
			const lateSettle = await host.settle(
				{ instanceId: started.instanceId, operationId: rev1.operationId, result: { variant: "reviewed" } },
				ctx,
			);
			expect(lateSettle).toStrictEqual({ accepted: false, status: "closed" });

			// Because review:aborted returned memory=0 cleanly, select immediately schedules a fresh review of commit 1!
			const retryRev = await waitForPendingTransition(host, started.instanceId, "review.review", rev1.operationId);
			expect(retryRev.operationId).not.toBe(rev1.operationId);

			// Tight concurrent race between abort and settle on retryRev.
			const [raceAbort, raceSettle] = await Promise.all([
				host.abort({ instanceId: started.instanceId, operationId: retryRev.operationId }, ctx),
				host.settle(
					{ instanceId: started.instanceId, operationId: retryRev.operationId, result: { variant: "reviewed" } },
					ctx,
				),
			]);
			expect(["marked", "terminal"]).toContain(raceAbort);
			if (raceSettle.accepted) {
				const gate = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
				await host.decide(
					{ instanceId: started.instanceId, operationId: gate.operationId, decision: { variant: "hold" } },
					ctx,
				);
			} else {
				expect(raceSettle).toStrictEqual({ accepted: false, status: "closed" });
				const finalRev = await waitForPendingTransition(
					host,
					started.instanceId,
					"review.review",
					retryRev.operationId,
				);
				await host.settle(
					{ instanceId: started.instanceId, operationId: finalRev.operationId, result: { variant: "reviewed" } },
					ctx,
				);
				const gate = await waitForPendingTransition(host, started.instanceId, "gate.approve_action");
				await host.decide(
					{ instanceId: started.instanceId, operationId: gate.operationId, decision: { variant: "hold" } },
					ctx,
				);
			}
			await host.waitUntilQuiescent(ctx);

			const finalSnap = requireSnapshot(await host.snapshot(started.instanceId, ctx));
			expect(finalSnap.pendingOps).toStrictEqual([]);
			expect(tokensAt(finalSnap.state.marking, placeId("gate.decided"))).toStrictEqual([1]);
			await assertReplayMatchesState(host, finalSnap);
		} finally {
			await host.close(ctx);
			tmp.cleanup();
		}
	});
});
