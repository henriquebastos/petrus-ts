import { join } from "node:path";
import { withAbortSignal } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { scriptedAgentPort } from "@petrus/drivers";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import { workflowExtensionName } from "../src/index.ts";
import {
	agentThenHumanPnet,
	createNonceSource,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	openTestHost,
	pureOrderPnet,
} from "./helpers.ts";

describe("PetrusHost engine: pre-resume rehydration, immutable versioning, tombstones, and inbox", () => {
	test("rehydrates active workflow versions BEFORE harness.resume() across SQLite restart with zero missing_task", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir();
		const sqlitePath = join(dir, "rehydrate.sqlite");
		const clock = createTestClock(10_000);
		const nonce = createNonceSource("boot1");

		const host1 = await openTestHost({ sqlitePath, clock, setTimer: clock.setTimer, nonce }, ctx, scope);
		const deployed = await host1.deploy(
			{
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: {
					approve: {
						driver: "human",
						config: {
							prompt: "Approve {{x}}?",
							options: [
								{ variant: "publish", label: "Publish" },
								{ variant: "hold", label: "Hold" },
							],
						},
					},
				},
			},
			ctx,
		);
		expect(deployed.created).toBe(true);
		expect(deployed.versionId).toBe(`gate@${deployed.hash.slice(0, 12)}`);

		const started = await host1.start(
			{
				workflowId: "gate",
				initialTokens: { [placeId("pending")]: ["ord-1"] },
			},
			ctx,
		);
		await host1.waitUntilQuiescent(ctx);
		const inboxBefore = await host1.inbox(ctx);
		expect(inboxBefore.pendingOps).toHaveLength(1);
		const opId = requireFirstOpId(inboxBefore.pendingOps);

		// Simulate daemon restart on the exact same SQLite database.
		await host1.close(ctx);

		const host2 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("boot2") },
			ctx,
			scope,
		);
		try {
			expect(host2.rehydratedVersions).toStrictEqual([deployed.versionId]);
			expect(host2.registry.snapshot().extension(workflowExtensionName(deployed.versionId))).toBeDefined();

			// Zero missing_task / blocked tasks after resume!
			const inspection = await host2.harness.inspect(ctx);
			expect(inspection.tasks.filter((t) => t.state.kind === "blocked")).toStrictEqual([]);

			// Pending human decision survives restart and settles cleanly.
			const decision = await host2.decide(
				{
					instanceId: started.instanceId,
					operationId: opId,
					decision: { variant: "publish", note: "LGTM", actor: "henrique" },
				},
				ctx,
			);
			expect(decision).toStrictEqual({ accepted: true, status: "delivered" });
			await host2.waitUntilQuiescent(ctx);

			const snap = await host2.snapshot(started.instanceId, ctx);
			expect(snap).toBeDefined();
			expect(snap?.state.marking[placeId("published")]).toStrictEqual(["ord-1"]);
			expect(snap?.pendingOps).toStrictEqual([]);
			expect(snap?.budget.ceiling).toBe(500);
		} finally {
			await host2.close(ctx);
		}
	});

	test("keeps workflow versions immutable on re-deploy so running v1 instances are untouched while new ones run v2", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("imm") },
			ctx,
		);
		try {
			const v1 = await host.deploy({
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "V1 approve {{x}}" } } },
			});
			const v1Again = await host.deploy({
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "V1 approve {{x}}" } } },
			});
			expect(v1Again.versionId).toBe(v1.versionId);
			expect(v1Again.created).toBe(false);

			const inst1 = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
			await host.waitUntilQuiescent(ctx);

			const v2 = await host.deploy({
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "V2 approve {{x}}" } } },
			});
			expect(v2.created).toBe(true);
			expect(v2.versionId).not.toBe(v1.versionId);

			const inst2 = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-2"] } });
			await host.waitUntilQuiescent(ctx);

			const inbox = await host.inbox();
			expect(inbox.pendingOps).toHaveLength(2);
			const op1 = inbox.pendingOps.find((op) => op.instanceId === inst1.instanceId);
			const op2 = inbox.pendingOps.find((op) => op.instanceId === inst2.instanceId);
			expect(op1?.versionId).toBe(v1.versionId);
			expect(op1?.prompt).toBe("V1 approve ord-1");
			expect(op2?.versionId).toBe(v2.versionId);
			expect(op2?.prompt).toBe("V2 approve ord-2");

			const versions = await host.listVersions();
			expect(versions.map((v) => v.versionId)).toStrictEqual([v1.versionId, v2.versionId]);

			// Aborting waitUntilQuiescent while work is active rejects with the abort reason.
			const inst3 = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-3"] } });
			expect(inst3.versionId).toBe(v2.versionId);
			const abortCtrl = new AbortController();
			const waiting = host.waitUntilQuiescent(withAbortSignal(abortCtrl.signal, ctx));
			abortCtrl.abort(new Error("cancelled wait"));
			await expect(waiting).rejects.toThrow("cancelled wait");
			await host.waitUntilQuiescent(ctx);
		} finally {
			await host.close();
		}
	});

	test("tombstones archived instances with archivedAt, enforces paused budget / raiseStartLimit, and supports settle/abort/subFiles", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(30_000);
		const port = scriptedAgentPort({
			steps: [{ result: { variant: "ok", summary: "reviewed" } }],
		});
		const host = await openTestHost(
			{
				storage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("ops"),
				agentPort: port,
				defaultStartLimit: 1,
			},
			ctx,
		);
		try {
			// Check + play headless commands.
			const checked = host.check({ pnetSource: pureOrderPnet });
			expect(checked.passed).toBe(true);
			const played = host.play({
				pnetSource: pureOrderPnet,
				playSource: 'play p\nnet "pure.pnet"\nfire [finish] x = "a"\nexpect (done) == "a"\n',
			});
			expect(played.passed).toBe(true);

			// Multi-file subFiles port fusion deploy.
			const subPnet = `
net sub
colour Item = "a"
place (inp): Item
place (out): Item
(inp) -x-> [step] -x-> (out)
`;
			const mainPnet = `
net composed
use s = "./sub.pnet"
colour Item = "a"
place (start): Item
fuse start = s.inp
`;
			const fused = await host.deploy({
				workflowId: "fused",
				pnetSource: mainPnet,
				subFiles: { "sub.pnet": subPnet },
				bindings: {},
			});
			expect(fused.created).toBe(true);

			// Agent + human workflow with tight startLimit = 1 to exercise pausedBudgets + raiseStartLimit.
			await host.deploy({
				workflowId: "flow",
				pnetSource: agentThenHumanPnet,
				bindings: {
					review: { driver: "agent", config: { prompt: "Review {{x}}", profile: "pr-reviewer" } },
					approve: { driver: "human", config: { prompt: "Approve {{x}}" } },
				},
			});
			const inst = await host.start({ workflowId: "flow", initialTokens: { [placeId("incoming")]: ["pr-1"] } });
			await host.waitUntilQuiescent(ctx);

			const inbox1 = await host.inbox();
			const agentOp = requireOpOfKind(inbox1.pendingOps, "agent");
			expect(agentOp.profile).toBe("pr-reviewer");

			// Settle agent op -> next transition hits startLimit = 1 and pauses budget!
			const settled = await host.settle({
				instanceId: inst.instanceId,
				operationId: agentOp.operationId,
				result: { variant: "ok", summary: "all good" },
			});
			expect(settled).toStrictEqual({ accepted: true, status: "delivered" });
			await host.waitUntilQuiescent(ctx);

			const inboxPaused = await host.inbox();
			expect(inboxPaused.pausedBudgets).toHaveLength(1);
			expect(inboxPaused.pausedBudgets[0]?.instanceId).toBe(inst.instanceId);

			// Raise start ceiling -> human approve transition starts!
			await host.raiseStartLimit({ instanceId: inst.instanceId, ceiling: 10 });
			await host.waitUntilQuiescent(ctx);

			const inboxHuman = await host.inbox();
			expect(inboxHuman.pausedBudgets).toHaveLength(0);
			const humanOp = requireOpOfKind(inboxHuman.pendingOps, "human");

			// Abort human op -> leaves operation ended without settling so operator can resolve.
			const abortResult = await host.abort({ instanceId: inst.instanceId, operationId: humanOp.operationId });
			expect(["marked", "terminal"]).toContain(abortResult);
			await host.waitUntilQuiescent(ctx);

			const inboxAfterAbort = await host.inbox();
			expect(inboxAfterAbort.faultedOps).toHaveLength(1);
			expect(inboxAfterAbort.faultedOps[0]?.operationId).toBe(humanOp.operationId);

			// Resolve the ended operation manually.
			await host.resolve({
				instanceId: inst.instanceId,
				operationId: humanOp.operationId,
				result: { variant: "publish", value: null },
			});
			await host.waitUntilQuiescent(ctx);
			const afterResolve = await host.snapshot(inst.instanceId);
			expect(afterResolve?.state.marking[placeId("done")]).toStrictEqual(["pr-1"]);

			// Tombstone archive (never physical DELETE).
			const archived = await host.archive(inst.instanceId);
			expect(archived.archivedAt).toBe(30_000);
			expect(await host.listInstances({ workflowId: "flow" })).toHaveLength(0);
			const all = await host.listInstances({ workflowId: "flow", includeArchived: true });
			expect(all).toHaveLength(1);
			expect(all[0]?.archivedAt).toBe(30_000);
			await expect(
				host.deliver({
					instanceId: inst.instanceId,
					deliveryKey: "late",
					events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "pr-2" } }],
				}),
			).rejects.toThrow("archived");
		} finally {
			await host.close();
		}
	});
});

function requireFirstOpId(ops: readonly { readonly operationId: string }[]): string {
	const op = ops[0];
	expect(op).toBeDefined();
	return op ? op.operationId : "";
}

function requireOpOfKind<T extends { readonly kind: string; readonly operationId: string }>(
	ops: readonly T[],
	kind: string,
): T {
	const found = ops.find((op) => op.kind === kind);
	if (found === undefined) {
		throw new Error(`expected pending op of kind ${kind}`);
	}
	return found;
}
