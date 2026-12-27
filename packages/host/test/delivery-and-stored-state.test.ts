import { MemoryStorage } from "@earendil-works/pi-durable";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { followInstance } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import {
	createLiveFrameManager,
	DeliveryReceiptsDoc,
	deliverScopedInTx,
	scopedCursorKey,
	scopedReceiptKey,
	SensorCursorsDoc,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, openTestHost } from "./helpers.ts";

const tickPnet = `
net tick_net

colour Unit = ()
place (ticks): Unit
place (done): Unit

handler [in_tick]
  variant done: -()-> (ticks)

(ticks) -x-> [consume] -x-> (done)
`;

const unitSet: ColourSet = { name: "Unit", contains: (t) => t === null };

describe("delivery and stored state", () => {
	test("detaches source output getters once so delivery never commits effects without its receipt", async () => {
		const clock = createTestClock(10_000);
		const recSet: ColourSet = {
			name: "Rec",
			contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t),
		};
		const pending = { id: placeId("pending"), colourSet: recSet };
		const done = { id: placeId("done"), colourSet: recSet };
		let reads = 0;
		const net: Net = {
			places: [pending, done],
			transitions: [
				{
					id: transitionId("lazy_src"),
					variables: {},
					inputs: [],
					guard: () => true,
					variants: {
						done: {
							value: unitSet,
							outputs: [
								{
									place: pending,
									expression: () => {
										const tok: Record<string, Token> = {};
										Object.defineProperty(tok, "x", {
											enumerable: true,
											get() {
												reads += 1;
												if (reads >= 6) {
													throw new Error("lazy failure");
												}
												return 10;
											},
										});
										return [tok];
									},
								},
							],
						},
					},
				},
				{
					id: transitionId("finish"),
					variables: { r: recSet },
					inputs: [{ place: pending, variables: ["r"] }],
					guard: () => true,
					outputs: [{ place: done, expression: (b) => [b.r ?? null] }],
				},
			],
		};
		const rt = createRuntime({
			name: "lazy-out",
			graphVersion: "v1",
			nonce: "n1",
			net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r12-1"),
				extraExtensions: [rt.extension],
			},
			ctx,
		);
		try {
			const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			const inst = rt.instance(host.harness, conv.id);
			const first = await host.harness.commit(
				(tx) =>
					deliverScopedInTx(tx, conv.id, inst, {
						integration: "ext",
						deliveryKey: "k1",
						events: [{ transition: transitionId("lazy_src"), result: { variant: "done", value: null } }],
					}),
				ctx,
			);
			expect(first.kind).toBe("applied");
			// Getter was detached upfront (<= 5 reads total) and receipt was committed.
			expect(reads).toBeLessThan(6);
			await host.waitUntilQuiescent(ctx);
			expect((await inst.state(ctx)).marking[placeId("done")]).toStrictEqual([{ x: 10 }]);
			const retry = await host.harness.commit(
				(tx) =>
					deliverScopedInTx(tx, conv.id, inst, {
						integration: "ext",
						deliveryKey: "k1",
						events: [{ transition: transitionId("lazy_src"), result: { variant: "done", value: null } }],
					}),
				ctx,
			);
			expect(retry.kind).toBe("repeated");
			expect((await inst.state(ctx)).marking[placeId("done")]).toStrictEqual([{ x: 10 }]);
		} finally {
			await host.close(ctx);
		}
	});

	test("rejects malformed scheduler doc, malformed receipt before cursor clear, and non-object stored marking", async () => {
		const clock = createTestClock(20_000);
		await assertMalformedSchedulerAndMarkingRejected(clock);
		await assertMalformedReceiptDoesNotAdvanceCursor(clock);
	});

	test("observes rejecting async callbacks across unknown live listener, live report, host watchChanges, and follower unsubscribe", async () => {
		const clock = createTestClock(30_000);
		await assertAllAsyncCallbacksObserved(clock);
	});
});

async function assertMalformedSchedulerAndMarkingRejected(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r12-24") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });
		const inst1 = await host.start({ workflowId: "tick" });
		await host.waitUntilQuiescent(ctx);

		// Delete taskId from schedulerDoc -> delivery, scheduling inspection, and archive all reject.
		await host.harness.commit(async (tx) => {
			const sched = await tx.doc(schedulerDoc, inst1.instanceId);
			Reflect.deleteProperty(sched, "taskId");
		}, ctx);
		await expect(
			host.deliver({
				instanceId: inst1.instanceId,
				deliveryKey: "k1",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		).rejects.toThrow("malformed");
		await expect(host.snapshot(inst1.instanceId)).rejects.toThrow("malformed");
		await expect(host.archive(inst1.instanceId)).rejects.toThrow("malformed");

		// Replace stored marking with [] -> caught delivery rejects BEFORE mutating nextFiringId or scheduling.
		const inst2 = await host.start({ workflowId: "tick" });
		await host.waitUntilQuiescent(ctx);
		await host.harness.commit(async (tx) => {
			const doc = await tx.doc(netInstanceRecord, inst2.instanceId);
			Reflect.set(doc, "marking", []);
			doc.stamp = "";
		}, ctx);
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: inst2.versionId,
			graphVersion: inst2.versionId,
			nonce: "n4",
			net: parsed.value.net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		let caughtMsg = "";
		await host.harness.commit(async (tx) => {
			try {
				await rt
					.instance(host.harness, inst2.instanceId)
					.deliverInTx(tx, [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }]);
			} catch (error) {
				caughtMsg = error instanceof Error ? error.message : String(error);
			}
		}, ctx);
		expect(caughtMsg).toContain("stored marking must be a plain object");
		const rawDoc = await host.harness.snapshot(netInstanceRecord, inst2.instanceId, ctx);
		expect(rawDoc?.nextFiringId).toBe(0);
	} finally {
		await host.close(ctx);
	}
}

async function assertMalformedReceiptDoesNotAdvanceCursor(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "bad-rcpt",
		graphVersion: "v1",
		nonce: "n3",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r12-3"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await host.harness.commit(
			(tx) =>
				deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "k1",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					cursor: { key: "pos", value: { pending: 1 } },
				}),
			ctx,
		);
		const rKey = scopedReceiptKey("ext", "k1");
		const cKey = scopedCursorKey("ext", "pos");
		await host.harness.commit(async (tx) => {
			const doc = await tx.doc(DeliveryReceiptsDoc, conv.id);
			const entry = doc.receipts[rKey];
			if (entry !== undefined) {
				Reflect.set(entry, "firingIds", null);
			}
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "k1",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					cursor: { key: "pos", value: 1, clearPendingMatching: { pending: 1 } },
				});
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect((await host.harness.snapshot(SensorCursorsDoc, conv.id, ctx))?.cursors[cKey]).toStrictEqual({
			pending: 1,
		});
	} finally {
		await host.close(ctx);
	}
}

async function assertAllAsyncCallbacksObserved(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const rejecting = (label: string): (() => void) => {
		const fn = (): unknown => Promise.reject(new Error(label));
		return fn;
	};
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r12-5") },
		ctx,
	);
	try {
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const manager = createLiveFrameManager({
			setTimer: clock.setTimer,
			idleMs: 1_000,
			report: rejecting("report rejected"),
			resolveTarget: (id) =>
				id === "known"
					? {
							net: parsed.value.net,
							instance: id,
							title: "t",
							source: tickPnet,
							graphVersion: "v1",
							read: () => Promise.reject(new Error("read failed")),
							subscribe: () => rejecting("unsub"),
						}
					: undefined,
		});
		const unsubUnknown = manager.subscribe("missing", rejecting("unknown rejected"));
		const unsubKnown = manager.subscribe("known", () => undefined);
		const stopWatch = host.watchChanges(rejecting("watch rejected"));
		await host.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });
		const follower = followInstance({
			net: parsed.value.net,
			instance: "f",
			title: "t",
			source: tickPnet,
			graphVersion: "v1",
			read: () => Promise.reject(new Error("read failed")),
			subscribe: () => rejecting("follower unsub"),
			emit: () => undefined,
			report: () => undefined,
		});
		await new Promise((r) => setTimeout(r, 25));
		follower.stop();
		unsubUnknown();
		unsubKnown();
		stopWatch();
		manager.stopAll();
		await new Promise((r) => setTimeout(r, 25));
		expect(unhandled).toStrictEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await host.close(ctx);
	}
}
