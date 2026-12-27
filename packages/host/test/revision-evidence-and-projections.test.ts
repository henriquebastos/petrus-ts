import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { InboxSnapshot, PetrusHost } from "../src/index.ts";
import {
	createPetrusFacet,
	DeliveryReceiptsDoc,
	deliverScopedInTx,
	PetrusHostContract,
	PetrusHostKind,
	scopedCursorKey,
	scopedReceiptKey,
	SensorCursorsDoc,
	workflowVersionId,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, openTestHost } from "./helpers.ts";

const tickConsumePnet = `
net tick_consume

colour Unit = ()
place (ticks): Unit
place (done): Unit

handler [in_tick]
  variant done: -()-> (ticks)

(ticks) -x-> [consume] -x-> (done)
`;

const unitSet: ColourSet = { name: "Unit", contains: (t) => t === null };

describe("revision evidence and projections", () => {
	test("materializes output tokens once before colour validation so marking, evidence, and downstream execution agree", async () => {
		const clock = createTestClock(10_000);
		const recSet: ColourSet = {
			name: "Rec1",
			contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t) && Reflect.get(t, "x") === 1,
		};
		const pending = { id: placeId("pending"), colourSet: recSet };
		const done = { id: placeId("done"), colourSet: recSet };
		let reads = 0;
		const net: Net = {
			places: [pending, done],
			transitions: [
				{
					id: transitionId("inc_src"),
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
												return reads;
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
			name: "mat-once",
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
				nonce: createNonceSource("r13-1"),
				extraExtensions: [rt.extension],
			},
			ctx,
		);
		try {
			const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			const inst = rt.instance(host.harness, conv.id);
			const delivered = await inst.deliver(
				[{ transition: transitionId("inc_src"), result: { variant: "done", value: null } }],
				ctx,
			);
			expect(reads).toBe(1);
			expect(delivered.firings[0]?.outputs[0]?.tokens).toStrictEqual([{ x: 1 }]);
			await host.waitUntilQuiescent(ctx);
			expect((await inst.state(ctx)).marking[placeId("done")]).toStrictEqual([{ x: 1 }]);
		} finally {
			await host.close(ctx);
		}
	});

	test("serializes facet inbox refreshes so older responses never erase scheduling faults", async () => {
		await assertFacetRefreshSerializedAndErrorIsolated();
	});

	test("requires scheduler doc & budget on initialized instances, validates receipt firingIds, and guards generation overflow", async () => {
		const clock = createTestClock(20_000);
		await assertMissingSchedulerNullBudgetAndGenerationOverflow(clock);
		await assertMalformedReceiptFiringIdsRejectedBeforeCursorClear(clock);
	});
});

function schedulingFaultCount(value: unknown): number {
	if (typeof value !== "object" || value === null) {
		return 0;
	}
	const faults: unknown = Reflect.get(value, "schedulingFaults");
	return Array.isArray(faults) ? faults.length : 0;
}

async function makeFaultInboxFixture(base: PetrusHost): Promise<InboxSnapshot> {
	await base.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
	const inst = await base.start({ workflowId: "tc" });
	const sched = await base.harness.snapshot(schedulerDoc, inst.instanceId, ctx);
	await base.waitUntilQuiescent(ctx);
	if (sched?.taskId == null) {
		throw new Error("expected initial scheduler taskId");
	}
	return {
		pendingOps: [],
		faultedOps: [],
		pausedBudgets: [],
		schedulingFaults: [
			{
				instanceId: inst.instanceId,
				workflowId: "tc",
				versionId: workflowVersionId("tc@1"),
				status: { status: "faulted", taskId: sched.taskId, reason: "boom" },
			},
		],
		brokenInstances: [],
	};
}

async function waitForWatchFaultCount(watch: { readonly value: unknown }, expected: number): Promise<void> {
	for (let i = 0; i < 40; i += 1) {
		if (schedulingFaultCount(watch.value) === expected) {
			return;
		}
		await new Promise((r) => setTimeout(r, 5));
	}
}

async function assertFacetRefreshSerializedAndErrorIsolated(): Promise<void> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const clock = createTestClock(15_000);
	const base = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r13-2") },
		ctx,
	);
	let changeListener: (() => void) | undefined;
	let inboxCall = 0;
	let releaseDelayed: (() => void) | undefined;
	const delayedStarted = new Promise<void>((resolve) => {
		releaseDelayed = resolve;
	});
	let releaseHold: (() => void) | undefined;
	const holdPromise = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	const emptyInbox: InboxSnapshot = {
		pendingOps: [],
		faultedOps: [],
		pausedBudgets: [],
		schedulingFaults: [],
		brokenInstances: [],
	};
	const faultInbox = await makeFaultInboxFixture(base);
	const fakeEngine: PetrusHost = {
		...base,
		watchChanges: (listener) => {
			changeListener = listener;
			return () => undefined;
		},
		inbox: async () => {
			inboxCall += 1;
			if (inboxCall === 1) return emptyInbox;
			if (inboxCall === 2) {
				releaseDelayed?.();
				await holdPromise;
				return emptyInbox;
			}
			if (inboxCall === 3) return faultInbox;
			throw new Error("simulated-refresh-error");
		},
	};
	const rejectingReporter = ((): ((err: unknown) => void) => {
		const fn = (): unknown => Promise.reject(new Error("async-refresh-reporter-boom"));
		return fn;
	})();
	const [serverLink, clientLink] = memoryLinkPair();
	const serverHost = createHost({
		address: PetrusHostKind({ hostId: "main" }),
		principal: { kind: "test", id: "server" },
		onError: () => undefined,
	});
	const clientHost = createHost({ principal: { kind: "test", id: "client" }, onError: () => undefined });
	try {
		await serverHost.load(
			[{ name: "petrus", facet: createPetrusFacet(fakeEngine, { onRefreshError: rejectingReporter }) }],
			ctx,
		);
		await clientHost.load([], ctx);
		serverHost.accept(serverLink, { principal: { kind: "test", id: "client" }, trusted: true }, ctx);
		clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
		const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
		const watch = await ref.inboxState.watch(ctx);
		watch.start(() => Promise.resolve());
		changeListener?.();
		await delayedStarted;
		changeListener?.();
		releaseHold?.();
		await waitForWatchFaultCount(watch, 1);
		expect(schedulingFaultCount(watch.value)).toBe(1);
		changeListener?.();
		await new Promise((r) => setTimeout(r, 20));
		expect(unhandled).toStrictEqual([]);
		await watch.stop();
		ref.release();
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await clientHost.close(ctx);
		await serverHost.close(ctx);
		await base.close(ctx);
	}
}

async function assertMissingSchedulerNullBudgetAndGenerationOverflow(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r13-346") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {}, startLimit: 1 });

		// Retiring schedulerDoc on an initialized instance causes snapshot & archive to reject.
		const inst3 = await host.start({ workflowId: "tc" });
		await host.waitUntilQuiescent(ctx);
		await host.harness.commit(async (tx) => {
			await tx.retireDoc(schedulerDoc, inst3.instanceId);
		}, ctx);
		await expect(host.snapshot(inst3.instanceId)).rejects.toThrow("missing scheduler");
		await expect(host.archive(inst3.instanceId)).rejects.toThrow("missing scheduler");

		// Setting budget = null on initialized instance rejects instead of restoring credit.
		const inst4 = await host.start({ workflowId: "tc" });
		await host.waitUntilQuiescent(ctx);
		await host.harness.commit(async (tx) => {
			const doc = await tx.doc(netInstanceRecord, inst4.instanceId);
			doc.budget = null;
			doc.stamp = "";
		}, ctx);
		await expect(host.snapshot(inst4.instanceId)).rejects.toThrow("missing budget");
		await expect(
			host.deliver({
				instanceId: inst4.instanceId,
				deliveryKey: "over-credit",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		).rejects.toThrow("missing budget");

		// Generation at Number.MAX_SAFE_INTEGER rejects before overflowing.
		const inst6 = await host.start({ workflowId: "tc" });
		await host.waitUntilQuiescent(ctx);
		await host.harness.commit(async (tx) => {
			const sched = await tx.doc(schedulerDoc, inst6.instanceId);
			sched.generation = Number.MAX_SAFE_INTEGER;
			sched.retiredGeneration = sched.generation;
		}, ctx);
		await expect(
			host.deliver({
				instanceId: inst6.instanceId,
				deliveryKey: "gen-max",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		).rejects.toThrow("generation counter exhausted");
	} finally {
		await host.close(ctx);
	}
}

async function assertMalformedReceiptFiringIdsRejectedBeforeCursorClear(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const parsed = readNet(tickConsumePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "rcpt-ids",
		graphVersion: "v1",
		nonce: "n5",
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
			nonce: createNonceSource("r13-5"),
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
				entry.firingIds = [];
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
				// intentionally caught
			}
		}, ctx);
		expect((await host.harness.snapshot(SensorCursorsDoc, conv.id, ctx))?.cursors[cKey]).toStrictEqual({
			pending: 1,
		});
	} finally {
		await host.close(ctx);
	}
}
