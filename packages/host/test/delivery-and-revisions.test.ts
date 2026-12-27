import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { SourceEvent } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { PetrusHost, RevisionEntry } from "../src/index.ts";
import {
	commitScopedDelivery,
	DeliveryReceiptsDoc,
	hostIntegrationScope,
	scopedCursorKey,
	scopedReceiptKey,
	SensorCursorsDoc,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, makeTempDir, openTestHost, pureOrderPnet } from "./helpers.ts";

const multiSourcePnet = `
net multi_source

colour Item = "a" | "b"

place (first): Item
place (second): Item
place (done): Item

handler [src_first]
  variant ok(x: Item): -x-> (first)

handler [src_second]
  variant ok(x: Item): -x-> (second)

(first) -x-> [finish_first] -x-> (done)
`;

async function collectAllRevisions(
	host: PetrusHost,
	instanceId: Parameters<PetrusHost["listRevisions"]>[0],
): Promise<RevisionEntry[]> {
	const page1 = await host.listRevisions(instanceId, { limit: 2 }, ctx);
	expect(page1.entries).toHaveLength(2);
	expect(page1.nextAfterSeq).toBeDefined();
	const all = [...page1.entries];
	let cursor = page1.nextAfterSeq;
	while (cursor !== undefined) {
		const next = await host.listRevisions(instanceId, { afterSeq: cursor, limit: 10 }, ctx);
		all.push(...next.entries);
		cursor = next.nextAfterSeq;
	}
	return all;
}

function findGapSeq(entries: readonly RevisionEntry[]): number | undefined {
	const first = entries[0];
	const last = entries.at(-1);
	if (first === undefined || last === undefined) {
		return undefined;
	}
	const existing = new Set(entries.map((entry) => entry.seq));
	return Array.from({ length: last.seq - first.seq - 1 }, (_, i) => first.seq + 1 + i).find(
		(seq) => !existing.has(seq),
	);
}

async function assertColdSeek(
	host: PetrusHost,
	instanceId: Parameters<PetrusHost["readRevision"]>[0],
	versionId: string,
	allEntries: readonly RevisionEntry[],
): Promise<void> {
	const lastEntry = allEntries.at(-1);
	if (lastEntry === undefined) {
		throw new Error("missing last revision");
	}
	const materialized = await host.readRevision(instanceId, lastEntry.seq, ctx);
	expect(materialized.seq).toBe(lastEntry.seq);
	expect(materialized.snapshot.graphVersion).toBe(versionId);
	expect(materialized.snapshot.marking[placeId("done")]).toStrictEqual(["a", "b"]);
	assertCompletedFinishChange(materialized.snapshot.lastChange);
	await assertMissingRevisionsRejected(host, instanceId, lastEntry.seq, allEntries);
}

function assertCompletedFinishChange(
	lastChange: Awaited<ReturnType<PetrusHost["readRevision"]>>["snapshot"]["lastChange"],
): void {
	if (lastChange === null) {
		throw new Error("expected completed lastChange");
	}
	expect(lastChange.kind).toBe("complete");
	const completed = lastChange.completed[0];
	if (completed === undefined) {
		throw new Error("expected completed firing");
	}
	expect(completed.transition).toBe(transitionId("finish"));
	expect(completed.inputs).toHaveLength(1);
	expect(completed.outputs).toHaveLength(1);
}

async function assertMissingRevisionsRejected(
	host: PetrusHost,
	instanceId: Parameters<PetrusHost["readRevision"]>[0],
	lastSeq: number,
	allEntries: readonly RevisionEntry[],
): Promise<void> {
	await expect(host.readRevision(instanceId, lastSeq + 50, ctx)).rejects.toThrow("does not exist");
	const gapSeq = findGapSeq(allEntries);
	expect(gapSeq).toBeDefined();
	if (gapSeq !== undefined) {
		await expect(host.readRevision(instanceId, gapSeq, ctx)).rejects.toThrow("does not exist");
	}
}

async function assertLiveFollowSince(
	host: PetrusHost,
	instanceId: Parameters<PetrusHost["readRevision"]>[0],
): Promise<void> {
	const liveMessages: LiveMessage[] = [];
	const stopLive = host.liveFrames(instanceId, (msg) => {
		liveMessages.push(msg);
	});
	try {
		await host.deliver({
			instanceId,
			deliveryKey: "third-item",
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "a" } }],
		});
		await host.waitUntilQuiescent(ctx);
		await new Promise((r) => setTimeout(r, 30));
		expect(liveMessages.some((m) => m.type === "recording")).toBe(true);
		expect(liveMessages.some((m) => m.type === "frames")).toBe(true);
	} finally {
		stopLive();
	}
}

function requireFaultedTaskId(
	faults: Awaited<ReturnType<PetrusHost["inbox"]>>["schedulingFaults"],
	instanceId: Parameters<PetrusHost["archive"]>[0],
): number {
	expect(faults).toHaveLength(1);
	const fault = faults[0];
	expect(fault?.instanceId).toBe(instanceId);
	if (fault?.status.status !== "faulted") {
		throw new Error("expected faulted scheduling status");
	}
	return fault.status.taskId;
}

describe("Host scoped delivery, scheduler faults, and SQLite revision paging", () => {
	test("deduplicates by (integration, deliveryKey) before enablement, rejects payload/order conflicts, and rolls back failed batches atomically", async () => {
		const clock = createTestClock(10_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("deliv") },
			ctx,
		);
		try {
			await host.deploy({ workflowId: "multi", pnetSource: multiSourcePnet, bindings: {} });
			const inst = await host.start({ workflowId: "multi" });

			const eventA: SourceEvent = { transition: transitionId("src_first"), result: { variant: "ok", value: "a" } };
			const eventB: SourceEvent = { transition: transitionId("src_second"), result: { variant: "ok", value: "b" } };
			const batchAB: readonly SourceEvent[] = [eventA, eventB];
			const first = await host.deliver({
				instanceId: inst.instanceId,
				integration: "int-a",
				deliveryKey: "key-1",
				events: batchAB,
			});
			expect(first.kind).toBe("applied");
			expect(first.firingIds).toHaveLength(2);
			await host.waitUntilQuiescent(ctx);

			// Exact replay under same (integration, deliveryKey) deduplicates without re-firing.
			const replay = await host.deliver({
				instanceId: inst.instanceId,
				integration: "int-a",
				deliveryKey: "key-1",
				events: batchAB,
			});
			expect(replay.kind).toBe("repeated");
			expect(replay.firingIds).toStrictEqual(first.firingIds);

			// Reordered multi-event batch under the same (integration, deliveryKey) is a conflict.
			await expect(
				host.deliver({
					instanceId: inst.instanceId,
					integration: "int-a",
					deliveryKey: "key-1",
					events: [eventB, eventA],
				}),
			).rejects.toThrow("conflicting delivery payload or order");

			// Different payload under the same (integration, deliveryKey) is a conflict.
			await expect(
				host.deliver({
					instanceId: inst.instanceId,
					integration: "int-a",
					deliveryKey: "key-1",
					events: [{ transition: transitionId("src_first"), result: { variant: "ok", value: "b" } }],
				}),
			).rejects.toThrow("conflicting delivery payload or order");

			// A different integration can reuse the exact same deliveryKey independently.
			const otherInt = await host.deliver({
				instanceId: inst.instanceId,
				integration: "int-b",
				deliveryKey: "key-1",
				events: [{ transition: transitionId("src_second"), result: { variant: "ok", value: "a" } }],
			});
			expect(otherInt.kind).toBe("applied");
			await host.waitUntilQuiescent(ctx);

			// Atomic rollback: failed batch leaves zero tokens, zero receipt, and zero cursor.
			await expect(
				commitScopedDelivery(
					host.harness,
					inst.instanceId,
					{
						conversationId: inst.instanceId,
						deliverInTx: () => Promise.reject(new Error("boom-on-second-event")),
					},
					{
						integration: "int-a",
						deliveryKey: "key-fail",
						events: batchAB,
						cursor: { key: "cursor-fail", value: 99 },
					},
					ctx,
				),
			).rejects.toThrow("boom-on-second-event");

			const receipts = await host.harness.snapshot(DeliveryReceiptsDoc, inst.instanceId, ctx);
			expect(receipts?.receipts[scopedReceiptKey("int-a", "key-fail")]).toBeUndefined();
			const cursors = await host.harness.snapshot(SensorCursorsDoc, inst.instanceId, ctx);
			expect(cursors?.cursors[scopedCursorKey("int-a", "cursor-fail")]).toBeUndefined();

			// Receipt deduplication is checked BEFORE enablement / deliverInTx.
			let deliverCalled = false;
			const dedupBeforeEnablement = await commitScopedDelivery(
				host.harness,
				inst.instanceId,
				{
					conversationId: inst.instanceId,
					deliverInTx: () => {
						deliverCalled = true;
						return Promise.reject(new Error("must not check enablement on duplicate"));
					},
				},
				{
					integration: hostIntegrationScope("int-a"),
					deliveryKey: "key-1",
					events: batchAB,
				},
				ctx,
			);
			expect(dedupBeforeEnablement.kind).toBe("repeated");
			expect(deliverCalled).toBe(false);

			const snap = await host.snapshot(inst.instanceId);
			expect(snap?.state.marking[placeId("done")]).toStrictEqual(["a"]);
			expect(snap?.state.marking[placeId("second")]).toStrictEqual(["b", "a"]);
		} finally {
			await host.close(ctx);
		}
	});

	test("surfaces scheduler faults in inbox, blocks archival, and requires expectedTaskId on retryScheduling", async () => {
		const clock = createTestClock(20_000);
		let failFirstSelection = true;
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("sched"),
				policy: (candidates) => {
					if (failFirstSelection) {
						failFirstSelection = false;
						throw new Error("simulated scheduler policy crash");
					}
					return definitionOrder(candidates);
				},
			},
			ctx,
		);
		try {
			await host.deploy({ workflowId: "pure", pnetSource: pureOrderPnet, bindings: {} });
			const inst = await host.start({ workflowId: "pure" });
			await host.waitUntilQuiescent(ctx);

			const faultedTaskId = requireFaultedTaskId((await host.inbox(ctx)).schedulingFaults, inst.instanceId);
			expect(faultedTaskId).toBeGreaterThan(0);

			// Archival is blocked while scheduling is faulted.
			await expect(host.archive(inst.instanceId)).rejects.toThrow("while scheduling is faulted");

			// Stale expectedTaskId is rejected.
			await expect(
				host.retryScheduling({ instanceId: inst.instanceId, expectedTaskId: faultedTaskId + 999 }),
			).rejects.toThrow("expected scheduling task");

			// Matching expectedTaskId recovers scheduling and drains the net.
			const retriedTaskId = await host.retryScheduling({
				instanceId: inst.instanceId,
				expectedTaskId: faultedTaskId,
			});
			expect(retriedTaskId).toBeGreaterThan(faultedTaskId);
			await host.waitUntilQuiescent(ctx);

			expect((await host.inbox(ctx)).schedulingFaults).toStrictEqual([]);
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("done")]).toStrictEqual(["a"]);
			expect((await host.archive(inst.instanceId)).archivedAt).toBe(20_000);
		} finally {
			await host.close(ctx);
		}
	});

	test("pages exact SQLite revisions across restart, rejects non-existent/gapped seqs, cold-seeks self-contained completions, and streams live via readSince", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-rev-");
		const sqlitePath = join(dir, "revisions.sqlite");
		const clock = createTestClock(30_000);

		const host1 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("rev1") },
			ctx,
			scope,
		);
		const deployed = await host1.deploy({ workflowId: "pure", pnetSource: pureOrderPnet, bindings: {} });
		const inst = await host1.start({ workflowId: "pure" });
		await host1.waitUntilQuiescent(ctx);

		// Commit an unrelated document on the same conversation to create a genuine seq gap in chord_revisions.
		await host1.harness.commit(async (tx) => {
			const cursors = await tx.doc(SensorCursorsDoc, inst.instanceId);
			cursors.cursors["gap-marker"] = "gap";
		}, ctx);

		// Deliver a second item after the gap so there is a revision strictly after the gap seq.
		await host1.deliver({
			instanceId: inst.instanceId,
			deliveryKey: "second-item",
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "b" } }],
		});
		await host1.waitUntilQuiescent(ctx);
		await host1.close(ctx);

		// Reopen fresh host from disk and inspect revisions cold.
		const host2 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("rev2") },
			ctx,
			scope,
		);
		try {
			const allEntries = await collectAllRevisions(host2, inst.instanceId);
			expect(allEntries.length).toBeGreaterThanOrEqual(6);
			expect(allEntries[0]?.kind).toBe("base");
			await assertColdSeek(host2, inst.instanceId, deployed.versionId, allEntries);
			await assertLiveFollowSince(host2, inst.instanceId);
		} finally {
			await host2.close(ctx);
		}
	});
});
