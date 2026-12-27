import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import {
	definitionOrder,
	enabledElements,
	enabledElementsIndexed,
	fireStep,
	indexMarking,
	placeId,
	stepIndexed,
	transitionId,
} from "@petrus/petri-net";
import { createRuntime, netInstanceRecord } from "@petrus/runtime";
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

describe("projection startup and receipts", () => {
	test("host facet opens after first refresh even under continuous change notifications", async () => {
		const clock = createTestClock(10_000);
		const base = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r14-1") },
			ctx,
		);
		let listener: (() => void) | undefined;
		let refreshes = 0;
		const emptyInbox: InboxSnapshot = {
			pendingOps: [],
			faultedOps: [],
			pausedBudgets: [],
			schedulingFaults: [],
			brokenInstances: [],
		};
		const busyEngine: PetrusHost = {
			...base,
			watchChanges: (fn) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			inbox: async () => {
				refreshes += 1;
				if (refreshes < 40) {
					queueMicrotask(() => {
						listener?.();
					});
				}
				await Promise.resolve();
				return emptyInbox;
			},
		};
		const [serverLink, clientLink] = memoryLinkPair();
		const serverHost = createHost({
			address: PetrusHostKind({ hostId: "main" }),
			principal: { kind: "test", id: "server" },
			onError: () => undefined,
		});
		const clientHost = createHost({ principal: { kind: "test", id: "client" }, onError: () => undefined });
		try {
			await serverHost.load([{ name: "petrus", facet: createPetrusFacet(busyEngine) }], ctx);
			await clientHost.load([], ctx);
			serverHost.accept(serverLink, { principal: { kind: "test", id: "client" }, trusted: true }, ctx);
			clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
			const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
			expect(refreshes).toBeLessThan(10);
			ref.release();
		} finally {
			await clientHost.close(ctx);
			await serverHost.close(ctx);
			await base.close(ctx);
		}
	});

	test("stepIndexed and fireStep agree on -0 normalization and single-read output getters", () => {
		const numSet: ColourSet = { name: "Num", contains: (t) => typeof t === "number" };
		const pIn = { id: placeId("in"), colourSet: unitSet };
		const pNum = { id: placeId("number"), colourSet: numSet };
		const pOut = { id: placeId("out"), colourSet: numSet };
		const negZeroNet: Net = {
			places: [pIn, pNum, pOut],
			transitions: [
				{
					id: transitionId("produce_neg0"),
					variables: { x: unitSet },
					inputs: [{ place: pIn, variables: ["x"] }],
					guard: () => true,
					outputs: [{ place: pNum, expression: () => [-0] }],
				},
				{
					id: transitionId("consume"),
					variables: { n: numSet },
					inputs: [{ place: pNum, variables: ["n"] }],
					guard: ({ n }) => Object.is(n, 0),
					outputs: [{ place: pOut, expression: ({ n }) => [n ?? 0] }],
				},
			],
		};
		const pureStep = fireStep(negZeroNet, { [pIn.id]: [null] }, definitionOrder);
		const idxStep = stepIndexed(indexMarking(negZeroNet, { [pIn.id]: [null] }), definitionOrder);
		expect(enabledElements(negZeroNet, pureStep.marking).map((e) => e.transition)).toStrictEqual([
			transitionId("consume"),
		]);
		expect(enabledElementsIndexed(idxStep.indexed).map((e) => e.transition)).toStrictEqual([transitionId("consume")]);

		const recSet: ColourSet = {
			name: "Rec1",
			contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t) && Reflect.get(t, "x") === 1,
		};
		const pRec = { id: placeId("rec"), colourSet: recSet };
		let reads = 0;
		const getterNet: Net = {
			places: [pIn, pRec],
			transitions: [
				{
					id: transitionId("emit_getter"),
					variables: { x: unitSet },
					inputs: [{ place: pIn, variables: ["x"] }],
					guard: () => true,
					outputs: [
						{
							place: pRec,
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
			],
		};
		const idxGetter = stepIndexed(indexMarking(getterNet, { [pIn.id]: [null] }), definitionOrder);
		expect(idxGetter.fired).toHaveLength(1);
		expect(reads).toBe(1);
	});

	test("rejects missing net record with surviving scheduler bookkeeping, and rejects non-consecutive receipt firingIds before clearing cursor", async () => {
		const clock = createTestClock(20_000);
		await assertMissingNetRecordRejectedWhenSchedulerExists(clock);
		await assertReorderedBatchFiringIdsRejectedBeforeCursorClear(clock);
	});
});

async function assertMissingNetRecordRejectedWhenSchedulerExists(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r14-3") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {}, startLimit: 1 });
		const inst = await host.start({ workflowId: "tc" });
		await host.deliver({
			instanceId: inst.instanceId,
			deliveryKey: "first",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		});
		await host.waitUntilQuiescent(ctx);
		expect((await host.snapshot(inst.instanceId))?.budget.used).toBe(1);

		await host.harness.commit(async (tx) => {
			await tx.retireDoc(netInstanceRecord, inst.instanceId);
		}, ctx);
		await expect(host.snapshot(inst.instanceId)).rejects.toThrow("net instance document is missing");
		await expect(
			host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "second",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		).rejects.toThrow("net instance document is missing");
		await expect(host.archive(inst.instanceId)).rejects.toThrow("net instance document is missing");
	} finally {
		await host.close(ctx);
	}
}

async function assertReorderedBatchFiringIdsRejectedBeforeCursorClear(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const parsed = readNet(tickConsumePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "reord-ids",
		graphVersion: "v1",
		nonce: "n4",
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
			nonce: createNonceSource("r14-4"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		const twoEvents = [
			{ transition: transitionId("in_tick"), result: { variant: "done", value: null } },
			{ transition: transitionId("in_tick"), result: { variant: "done", value: null } },
		];
		await host.harness.commit(
			(tx) =>
				deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "batch-2",
					events: twoEvents,
					cursor: { key: "pos", value: { pending: "next", seq: 1 } },
				}),
			ctx,
		);
		const rKey = scopedReceiptKey("ext", "batch-2");
		const cKey = scopedCursorKey("ext", "pos");
		await host.harness.commit(async (tx) => {
			const doc = await tx.doc(DeliveryReceiptsDoc, conv.id);
			const entry = doc.receipts[rKey];
			if (entry !== undefined) {
				entry.firingIds = [...entry.firingIds].reverse();
			}
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "batch-2",
					events: twoEvents,
					cursor: { key: "pos", value: { seq: 2 }, clearPendingMatching: { pending: "next", seq: 1 } },
				});
			} catch {
				// intentionally caught
			}
		}, ctx);
		expect((await host.harness.snapshot(SensorCursorsDoc, conv.id, ctx))?.cursors[cKey]).toStrictEqual({
			pending: "next",
			seq: 1,
		});
	} finally {
		await host.close(ctx);
	}
}
