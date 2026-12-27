import { defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import type { ColourSet, Net } from "@petrus/petri-net";
import { definitionOrder, netProblems, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { IngressEvent } from "../src/index.ts";
import {
	createDefaultIngressRegistry,
	createLiveFrameManager,
	defineIngress,
	DeliveryReceiptsDoc,
	deliverScopedInTx,
	SensorCursorsDoc,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, openTestHost } from "./helpers.ts";

const tickPnet = `
net tick_net

colour Unit = ()
place (ticks): Unit

handler [in_tick]
  variant done: -()-> (ticks)
`;

const unitSet: ColourSet = { name: "Unit", contains: (token) => token === null };

describe("transaction rollback", () => {
	test("caught doc-version mismatches and non-finite timestamps leave zero partial state", async () => {
		const clock = createTestClock(10_000);
		await assertDocVersionMismatchLeavesZeroPartialState(clock);
		await assertNonFiniteTimestampsRejectedUpfront(clock);
	});

	test("unrelated throwing source guard does not fault automatic scheduling; netProblems rejects empty variant name", async () => {
		const clock = createTestClock(20_000);
		await assertUnrelatedThrowingSourceDoesNotFaultScheduling(clock);
		assertEmptyVariantNameRejected();
	});

	test("rejects unknown fields across direct host/sensor/runtime boundaries, supports onActivated, and preserves duplicate live listeners on throw", async () => {
		const clock = createTestClock(30_000);
		await assertStrictEnvelopesAndOnActivated(clock);
		assertDuplicateLiveSubscriptionPreservedOnThrow(clock);
	});
});

async function assertDocVersionMismatchLeavesZeroPartialState(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "v-atom",
		graphVersion: "v1",
		nonce: "n1",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const cursorV2 = defineDoc<{ readonly cursors: Record<string, never> }>({
		scope: "conversation",
		kind: SensorCursorsDoc.definition.kind,
		version: 2,
		history: "latest",
		fork: "initial",
		initial: () => ({ cursors: {} }),
		checkpointWhen: () => false,
	});
	const schedV2 = defineDoc<{ readonly taskId: null; readonly generation: number }>({
		scope: "conversation",
		kind: schedulerDoc.definition.kind,
		version: 2,
		history: "latest",
		fork: "initial",
		initial: () => ({ taskId: null, generation: 0 }),
		checkpointWhen: () => false,
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r7-v2"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		// Case A: incompatible cursor doc v2 -> caught deliverScopedInTx leaves zero token & zero receipt.
		const convA = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const instA = rt.instance(host.harness, convA.id);
		await host.harness.commit(async (tx) => {
			await tx.doc(cursorV2, convA.id);
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, convA.id, instA, {
					integration: "ext",
					deliveryKey: "k1",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					cursor: { key: "pos", value: 1 },
					metadata: { tag: "m" },
				});
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		await assertZeroDeliveryEffects(host, instA, convA.id);

		// Case B: incompatible scheduler doc v2 -> caught deliverScopedInTx leaves zero token & zero receipt.
		const convB = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const instB = rt.instance(host.harness, convB.id);
		await host.harness.commit(async (tx) => {
			await tx.doc(schedV2, convB.id);
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, convB.id, instB, {
					integration: "ext",
					deliveryKey: "k2",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
				});
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, convB.id, ctx)).toBeUndefined();
		expect((await host.harness.snapshot(DeliveryReceiptsDoc, convB.id, ctx))?.receipts ?? {}).toStrictEqual({});
	} finally {
		await host.close(ctx);
	}
}

async function assertZeroDeliveryEffects(
	host: Awaited<ReturnType<typeof openTestHost>>,
	inst: ReturnType<ReturnType<typeof createRuntime>["instance"]>,
	convId: Parameters<Awaited<ReturnType<typeof openTestHost>>["snapshot"]>[0],
): Promise<void> {
	expect((await inst.state(ctx)).marking[placeId("ticks")]).toBeUndefined();
	expect((await host.harness.snapshot(DeliveryReceiptsDoc, convId, ctx))?.receipts ?? {}).toStrictEqual({});
}

async function assertNonFiniteTimestampsRejectedUpfront(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "ts-check",
		graphVersion: "v1",
		nonce: "n2",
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
			nonce: createNonceSource("r7-ts"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const c1 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i1 = rt.instance(host.harness, c1.id);
		await host.harness.commit(async (tx) => {
			try {
				await i1.initializeInTx(tx, { [placeId("ticks")]: [null] }, Number.NaN);
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, c1.id, ctx)).toBeUndefined();

		const c2 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i2 = rt.instance(host.harness, c2.id);
		await host.harness.commit(async (tx) => {
			try {
				await i2.deliverInTx(
					tx,
					[{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					Number.NaN,
				);
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, c2.id, ctx)).toBeUndefined();
	} finally {
		await host.close(ctx);
	}
}

async function assertUnrelatedThrowingSourceDoesNotFaultScheduling(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const p = { id: placeId("q"), colourSet: unitSet };
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("good_src"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
			{
				id: transitionId("bad_src"),
				variables: {},
				inputs: [],
				guard: () => {
					throw new Error("source-only failure");
				},
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
			{
				id: transitionId("sink"),
				variables: { x: unitSet },
				inputs: [{ place: p, variables: ["x"] }],
				guard: () => true,
				outputs: [],
			},
		],
	};
	const rt = createRuntime({
		name: "src-guard-iso",
		graphVersion: "v1",
		nonce: "n3",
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
			nonce: createNonceSource("r7-sg"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.deliver([{ transition: transitionId("good_src"), result: { variant: "done", value: null } }], ctx);
		await host.waitUntilQuiescent(ctx);
		const snap = await inst.state(ctx);
		expect(snap.marking).toStrictEqual({});
		expect(snap.enabled).toMatchObject({ kind: "error", message: "source-only failure" });
		expect(snap.budget.used).toBe(1);
		expect(await inst.scheduling(ctx)).toStrictEqual({ status: "idle" });
	} finally {
		await host.close(ctx);
	}
}

function assertEmptyVariantNameRejected(): void {
	const p = { id: placeId("q"), colourSet: unitSet };
	const badNet: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("bad_handler"),
				variables: { x: unitSet },
				inputs: [{ place: p, variables: ["x"] }],
				guard: () => true,
				variants: { "": { value: unitSet, outputs: [] } },
			},
		],
	};
	expect(netProblems(badNet).some((msg) => msg.includes("variant name must be non-empty"))).toBe(true);
}

async function assertStrictEnvelopesAndOnActivated(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let sensorEmit: ((ev: IngressEvent) => Promise<unknown>) | undefined;
	let activatedDelivery: Promise<unknown> | undefined;
	const sensor = defineIngress({
		kind: "test.on-act",
		configSchema: obj({ source: str() }),
		start: (_cfg, emit) => {
			sensorEmit = emit;
			return {
				onActivated: () => {
					activatedDelivery = emit({
						requestId: "post-act-1",
						events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					});
				},
				stop: () => Promise.resolve(),
			};
		},
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r7-env"),
			ingressRegistry: createDefaultIngressRegistry().register(sensor),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "tick",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [{ id: "s1", kind: "test.on-act", source: "in_tick", config: {} }],
		});
		const inst = await host.start({ workflowId: "tick" });
		await activatedDelivery;
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("ticks")]).toStrictEqual([null]);

		// Direct host.deliver rejects misspelled "integartion".
		const badDeliver = {
			instanceId: inst.instanceId,
			deliveryKey: "k1",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		};
		Reflect.set(badDeliver, "integartion", "orders");
		await expect(host.deliver(badDeliver)).rejects.toThrow('unexpected property "integartion"');

		// Sensor emission rejects unknown cursor property.
		const badCursor = { key: "pos", value: 1 };
		Reflect.set(badCursor, "extra", true);
		expect(() =>
			sensorEmit?.({
				requestId: "bad-cur",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
				cursor: badCursor,
			}),
		).toThrow('unexpected property "extra"');

		// Direct runtime deliver rejects misspelled "reslt" and array binding [].
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "rt-env",
			graphVersion: "v1",
			nonce: "n4",
			net: parsed.value.net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const rtInst = rt.instance(host.harness, inst.instanceId);
		const badReslt = { transition: transitionId("in_tick") };
		Reflect.set(badReslt, "reslt", { variant: "bad", value: 1 });
		expect(() => rtInst.deliver([badReslt], ctx)).toThrow('unexpected property "reslt"');
		const arrayBind = { transition: transitionId("in_tick") };
		Reflect.set(arrayBind, "binding", []);
		expect(() => rtInst.deliver([arrayBind], ctx)).toThrow("binding must be a plain object");
	} finally {
		await host.close(ctx);
	}
}

function assertDuplicateLiveSubscriptionPreservedOnThrow(clock: ReturnType<typeof createTestClock>): void {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const manager = createLiveFrameManager({
		setTimer: clock.setTimer,
		idleMs: 1_000,
		resolveTarget: (id) => ({
			net: parsed.value.net,
			instance: id,
			title: "t",
			source: tickPnet,
			graphVersion: "v1",
			read: () =>
				Promise.resolve({
					seq: 1,
					snapshot: {
						net: "tick_net",
						graphVersion: "v1",
						initialized: true,
						marking: {},
						enabled: { kind: "ok", elements: [] },
						activeFirings: {},
						budget: { ceiling: 10, used: 0, paused: false },
						lastChange: { kind: "init", at: 1, started: [], completed: [] },
					},
				}),
			subscribe: () => () => undefined,
		}),
	});
	let calls = 0;
	const seen: LiveMessage[] = [];
	const callback = (msg: LiveMessage): void => {
		calls += 1;
		if (calls === 2) {
			throw new Error("second-subscribe-throws");
		}
		seen.push(msg);
	};
	const unsub1 = manager.subscribe("1", callback);
	expect(() => manager.subscribe("1", callback)).toThrow("second-subscribe-throws");
	// Original subscription must STILL be active (zero idle timer armed!).
	expect(clock.pendingCount()).toBe(0);
	expect(manager.activeCount()).toBe(1);
	unsub1();
	expect(clock.pendingCount()).toBe(1);
	manager.stopAll();
}
