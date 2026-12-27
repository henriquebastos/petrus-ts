import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listPendingOps } from "@petrus/drivers";
import { asConversationId } from "@petrus/host";
import { placeId, tokensAt } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { openReadinessHost } from "../src/harness.ts";
import { publicationMarker } from "../src/publish.ts";
import { createFileAgentPort, readSpawnLog } from "./file-agent-port.ts";
import {
	assertReplayMatchesState,
	createNonceSource,
	createTestClock,
	ctx,
	makeTempDir,
	waitForCondition,
	waitForPendingTransition,
} from "./helpers.ts";
import type { SigkillBoundaryMode } from "./sigkill-worker.ts";
import { SIGKILL_WORKER_PATH } from "./sigkill-worker.ts";

type SpawnedWorkerResult = {
	readonly readyLine: string;
	readonly killAndWait: () => Promise<void>;
};

function spawnWorkerUntilReady(
	mode: SigkillBoundaryMode,
	sqlitePath: string,
	reportPath: string,
	agentStorePath: string,
): Promise<SpawnedWorkerResult> {
	const prefix = `READY:${mode}:`;
	return new Promise((resolveReady, rejectReady) => {
		const child = spawn(process.execPath, [SIGKILL_WORKER_PATH, mode, sqlitePath, reportPath, agentStorePath], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		let settled = false;

		const killAndWait = (): Promise<void> =>
			new Promise((resolveExit, rejectExit) => {
				if (child.exitCode !== null || child.signalCode !== null) {
					rejectExit(
						new Error(
							`worker (${mode}) exited before SIGKILL (code=${String(child.exitCode)}, signal=${String(child.signalCode)}): ${stderr}`,
						),
					);
					return;
				}
				child.once("exit", (code, signal) => {
					if (code !== null || signal !== "SIGKILL") {
						rejectExit(
							new Error(
								`worker (${mode}) did not terminate via SIGKILL (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
							),
						);
						return;
					}
					resolveExit();
				});
				child.kill("SIGKILL");
			});

		child.stdout.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split("\n")) {
				const trimmed = line.trim();
				if (!settled && trimmed.startsWith(prefix)) {
					settled = true;
					resolveReady({ readyLine: trimmed, killAndWait });
				}
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.once("exit", (code, signal) => {
			if (!settled) {
				settled = true;
				rejectReady(new Error(`worker (${mode}) exited early (${String(code)}/${String(signal)}): ${stderr}`));
			}
		});
	});
}

function parseReadyFields(line: string): readonly string[] {
	return line.split(":");
}

describe("pr-readiness real OS SIGKILL crash recovery across all five durability boundaries", () => {
	test("1. real SIGKILL at allocation boundary reopens SQLite with zero missing_task, single spawn, and matching replay", async () => {
		const tmp = makeTempDir();
		const sqlitePath = join(tmp.dir, "alloc.db");
		const reportPath = join(tmp.dir, "report.md");
		const agentStore = join(tmp.dir, "agents.json");
		const clock = createTestClock(20_000);
		try {
			const worker = await spawnWorkerUntilReady("allocation", sqlitePath, reportPath, agentStore);
			const instanceId = asConversationId(Number(parseReadyFields(worker.readyLine)[2]));
			expect(readSpawnLog(agentStore)).toHaveLength(0);
			await worker.killAndWait();

			const host = await openReadinessHost({
				sqlitePath,
				reportPath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("re-alloc"),
				agentPort: createFileAgentPort(agentStore),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				expect(host.rehydratedVersions).toHaveLength(1);
				expect((await host.inbox(ctx)).faultedOps).toStrictEqual([]);
				const revOp = await waitForPendingTransition(host, instanceId, "review.review");
				await host.waitUntilQuiescent(ctx);
				expect(readSpawnLog(agentStore)).toHaveLength(1);

				await host.settle({ instanceId, operationId: revOp.operationId, result: { variant: "reviewed" } }, ctx);
				const gateOp = await waitForPendingTransition(host, instanceId, "gate.approve_action");
				await host.decide({ instanceId, operationId: gateOp.operationId, decision: { variant: "publish" } }, ctx);
				await host.waitUntilQuiescent(ctx);

				const snap = await host.snapshot(instanceId, ctx);
				if (snap === undefined) {
					throw new Error("expected snapshot after allocation SIGKILL");
				}
				expect(tokensAt(snap.state.marking, placeId("gate.decided"))).toStrictEqual([1]);
				expect(readSpawnLog(agentStore)).toHaveLength(1);
				expect(readFileSync(reportPath, "utf8").match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(1);
				await assertReplayMatchesState(host, snap);
			} finally {
				await host.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("2. real SIGKILL post-dispatch / pre-checkpoint proves lookup-first deduplication on a NON-idempotent AgentPort", async () => {
		const tmp = makeTempDir();
		const sqlitePath = join(tmp.dir, "post-dispatch.db");
		const reportPath = join(tmp.dir, "report.md");
		const agentStore = join(tmp.dir, "agents.json");
		const clock = createTestClock(30_000);
		try {
			const worker = await spawnWorkerUntilReady("post-dispatch", sqlitePath, reportPath, agentStore);
			const fields = parseReadyFields(worker.readyLine);
			const instanceId = asConversationId(Number(fields[2]));
			const spawnedOpId = fields[3];
			// External conversation ext-conv-1 was already created BEFORE SQLite checkpointed it!
			expect(readSpawnLog(agentStore)).toStrictEqual([
				{ instanceId: Number(instanceId), operationId: spawnedOpId, conversationId: "ext-conv-1" },
			]);
			await worker.killAndWait();

			// Reopen with the SAME strictly NON-idempotent file AgentPort: if findByOperationId were skipped, spawnCount would be 2!
			const host = await openReadinessHost({
				sqlitePath,
				reportPath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("re-disp"),
				agentPort: createFileAgentPort(agentStore),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				await host.waitUntilQuiescent(ctx);
				const revOp = await waitForPendingTransition(host, instanceId, "review.review");
				expect(revOp.operationId).toBe(spawnedOpId);
				expect(revOp.conversationId).toBe("ext-conv-1");
				expect(readSpawnLog(agentStore)).toHaveLength(1);

				await host.settle({ instanceId, operationId: revOp.operationId, result: { variant: "reviewed" } }, ctx);
				const gateOp = await waitForPendingTransition(host, instanceId, "gate.approve_action");
				await host.decide({ instanceId, operationId: gateOp.operationId, decision: { variant: "hold" } }, ctx);
				await host.waitUntilQuiescent(ctx);

				const snap = await host.snapshot(instanceId, ctx);
				if (snap === undefined) {
					throw new Error("expected snapshot after post-dispatch SIGKILL");
				}
				expect(readSpawnLog(agentStore)).toHaveLength(1);
				expect(await listPendingOps(host.harness, instanceId, ctx)).toStrictEqual([]);
				await assertReplayMatchesState(host, snap);
			} finally {
				await host.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("3. real SIGKILL during sleeping (review.review and gate.approve_action) recovers SQLite lock with zero missing_task and single spawn", async () => {
		const tmp = makeTempDir();
		const clock = createTestClock(40_000);
		try {
			// Case A: SIGKILL while sleeping on review.review
			const sqliteA = join(tmp.dir, "sleep-review.db");
			const reportA = join(tmp.dir, "report-a.md");
			const agentsA = join(tmp.dir, "agents-a.json");
			const workerA = await spawnWorkerUntilReady("sleep-review", sqliteA, reportA, agentsA);
			const fieldsA = parseReadyFields(workerA.readyLine);
			const instA = asConversationId(Number(fieldsA[2]));
			const opIdA = fieldsA[3];
			expect(readSpawnLog(agentsA)).toHaveLength(1);
			await workerA.killAndWait();

			const hostA = await openReadinessHost({
				sqlitePath: sqliteA,
				reportPath: reportA,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("sig-a"),
				agentPort: createFileAgentPort(agentsA),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				expect(hostA.rehydratedVersions).toHaveLength(1);
				expect((await hostA.inbox(ctx)).faultedOps).toStrictEqual([]);
				const revAfterKill = await waitForPendingTransition(hostA, instA, "review.review");
				expect(revAfterKill.operationId).toBe(opIdA);
				expect(readSpawnLog(agentsA)).toHaveLength(1);

				await hostA.settle(
					{ instanceId: instA, operationId: revAfterKill.operationId, result: { variant: "reviewed" } },
					ctx,
				);
				const gateA = await waitForPendingTransition(hostA, instA, "gate.approve_action");
				await hostA.decide(
					{ instanceId: instA, operationId: gateA.operationId, decision: { variant: "publish" } },
					ctx,
				);
				await hostA.waitUntilQuiescent(ctx);

				const snapA = await hostA.snapshot(instA, ctx);
				if (snapA === undefined) {
					throw new Error("expected snapshot A");
				}
				expect(tokensAt(snapA.state.marking, placeId("gate.decided"))).toStrictEqual([1]);
				expect(readSpawnLog(agentsA)).toHaveLength(1);
				expect(readFileSync(reportA, "utf8").match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(1);
				await assertReplayMatchesState(hostA, snapA);
			} finally {
				await hostA.close(ctx);
			}

			// Case B: SIGKILL while sleeping on gate.approve_action
			const sqliteB = join(tmp.dir, "sleep-human.db");
			const reportB = join(tmp.dir, "report-b.md");
			const agentsB = join(tmp.dir, "agents-b.json");
			const workerB = await spawnWorkerUntilReady("sleep-human", sqliteB, reportB, agentsB);
			const fieldsB = parseReadyFields(workerB.readyLine);
			const instB = asConversationId(Number(fieldsB[2]));
			const opIdB = fieldsB[3];
			await workerB.killAndWait();

			const hostB = await openReadinessHost({
				sqlitePath: sqliteB,
				reportPath: reportB,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("sig-b"),
				agentPort: createFileAgentPort(agentsB),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				expect(hostB.rehydratedVersions).toHaveLength(1);
				expect((await hostB.inbox(ctx)).faultedOps).toStrictEqual([]);
				const gateB = await waitForPendingTransition(hostB, instB, "gate.approve_action");
				expect(gateB.operationId).toBe(opIdB);
				await hostB.decide(
					{ instanceId: instB, operationId: gateB.operationId, decision: { variant: "publish" } },
					ctx,
				);
				await hostB.waitUntilQuiescent(ctx);

				const snapB = await hostB.snapshot(instB, ctx);
				if (snapB === undefined) {
					throw new Error("expected snapshot B");
				}
				expect(tokensAt(snapB.state.marking, placeId("gate.decided"))).toStrictEqual([1]);
				expect(readSpawnLog(agentsB)).toHaveLength(1);
				expect(readFileSync(reportB, "utf8").match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(1);
				await assertReplayMatchesState(hostB, snapB);
			} finally {
				await hostB.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("4. real SIGKILL post-decide (before report write) completes publish on reopen without re-asking human", async () => {
		const tmp = makeTempDir();
		const sqlitePath = join(tmp.dir, "post-decide.db");
		const reportPath = join(tmp.dir, "report.md");
		const agentStore = join(tmp.dir, "agents.json");
		const clock = createTestClock(45_000);
		try {
			const worker = await spawnWorkerUntilReady("post-decide", sqlitePath, reportPath, agentStore);
			const fields = parseReadyFields(worker.readyLine);
			const instanceId = asConversationId(Number(fields[2]));
			const publishOpId = fields[3] ?? "";
			expect(existsSync(reportPath)).toBe(false);
			await worker.killAndWait();

			const host = await openReadinessHost({
				sqlitePath,
				reportPath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("re-dec"),
				agentPort: createFileAgentPort(agentStore),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
			});
			try {
				await waitForCondition(async () => {
					const snap = await host.snapshot(instanceId, ctx);
					return tokensAt(snap?.state.marking ?? {}, placeId("gate.decided"))[0] === 1;
				});
				await host.waitUntilQuiescent(ctx);

				const report = readFileSync(reportPath, "utf8");
				expect(report).toContain(publicationMarker(instanceId, publishOpId));
				expect(report.match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(1);

				const snap = await host.snapshot(instanceId, ctx);
				if (snap === undefined) {
					throw new Error("expected snapshot after post-decide SIGKILL");
				}
				expect(snap.pendingOps).toStrictEqual([]);
				expect((await host.inbox(ctx)).faultedOps).toStrictEqual([]);
				expect(readSpawnLog(agentStore)).toHaveLength(1);
				await assertReplayMatchesState(host, snap);
			} finally {
				await host.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});

	test("5. real SIGKILL after external report write (before Durable commit) retries idempotently with zero duplicate publication", async () => {
		const tmp = makeTempDir();
		const sqlitePath = join(tmp.dir, "post-publish.db");
		const reportPath = join(tmp.dir, "report.md");
		const agentStore = join(tmp.dir, "agents.json");
		const clock = createTestClock(50_000);
		try {
			const worker = await spawnWorkerUntilReady("post-publish", sqlitePath, reportPath, agentStore);
			const fields = parseReadyFields(worker.readyLine);
			const instanceId = asConversationId(Number(fields[2]));
			const publishOpId = fields[3] ?? "";
			const writtenFlag = fields[4];
			expect(writtenFlag).toBe("true");
			expect(publishOpId).not.toBe("");

			// External report file is ALREADY on disk BEFORE we kill the worker with SIGKILL!
			const beforeKillReport = readFileSync(reportPath, "utf8");
			expect(beforeKillReport).toContain(publicationMarker(instanceId, publishOpId));
			await worker.killAndWait();

			// Reopen SAME SQLite DB: Durable retries gate.publish with the SAME (instanceId, opId) -> finds marker -> written: false!
			const retryEvents: { readonly operationId: string; readonly written: boolean }[] = [];
			const host = await openReadinessHost({
				sqlitePath,
				reportPath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("post-pub"),
				agentPort: createFileAgentPort(agentStore),
				evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
				onBeforePublishCommit: ({ operationId, written }) => {
					retryEvents.push({ operationId, written });
				},
			});
			try {
				await waitForCondition(async () => {
					const snap = await host.snapshot(instanceId, ctx);
					return tokensAt(snap?.state.marking ?? {}, placeId("gate.decided"))[0] === 1;
				});
				await host.waitUntilQuiescent(ctx);

				expect(retryEvents).toStrictEqual([{ operationId: publishOpId, written: false }]);
				const afterReopenReport = readFileSync(reportPath, "utf8");
				expect(afterReopenReport).toBe(beforeKillReport);
				expect(afterReopenReport.match(/<!-- petrus-op=\d+:[^\s]+ -->/g)).toHaveLength(1);

				const snap = await host.snapshot(instanceId, ctx);
				if (snap === undefined) {
					throw new Error("expected snapshot");
				}
				expect(snap.pendingOps).toStrictEqual([]);
				expect((await host.inbox(ctx)).faultedOps).toStrictEqual([]);
				expect(readSpawnLog(agentStore)).toHaveLength(1);
				await assertReplayMatchesState(host, snap);
			} finally {
				await host.close(ctx);
			}
		} finally {
			tmp.cleanup();
		}
	});
});
