import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { followInstance } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import {
	createDefaultIngressRegistry,
	createInstanceIngressManager,
	createWebhookRouter,
	defineIngress,
	DeliveryReceiptsDoc,
	deliverScopedInTx,
	scopedCursorKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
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
const anySet: ColourSet = { name: "Any", contains: () => true };

describe("invalid tokens and callback errors", () => {
	test("rejects sparse arrays and NaN outputs before touching drafts or scheduling", async () => {
		const clock = createTestClock(10_000);
		await assertSparseArraysAndNaNOutputsAtomic(clock);
	});

	test("stopAll revokes writeCursor and throwing onIngressError isolates activation hooks", async () => {
		const clock = createTestClock(20_000);
		await assertStopAllRevokesWriteCursor(clock);
		await assertThrowingReporterDoesNotBreakActivation(clock);
	});

	test("handles throw undefined refresh, throwing/undefined Error.message, null-proto replay read error, and 160k initial tokens", async () => {
		const clock = createTestClock(30_000);
		await assertThrowUndefinedRefreshFaultsNextStep(clock);
		await assertBadErrorMessagesHandledSafely(clock);
		await assertNullProtoFollowReadFailsCleanly();
		await assertLargeInitialMarkingNoStackOverflow(clock);
	});
});

async function assertSparseArraysAndNaNOutputsAtomic(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const p = { id: placeId("q"), colourSet: anySet };
	const sparseArr: Token[] = new Array<Token>(1);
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
				id: transitionId("sparse_src"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => sparseArr }] } },
			},
			{
				id: transitionId("nan_src"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [Number.NaN] }] } },
			},
		],
	};
	const rt = createRuntime({
		name: "sparse-nan",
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
			nonce: createNonceSource("r9-12"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		// Caught sparse output in batch leaves zero tokens, zero firing bump, zero receipt.
		const c1 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i1 = rt.instance(host.harness, c1.id);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, c1.id, i1, {
					integration: "ext",
					deliveryKey: "k-sparse",
					events: [
						{ transition: transitionId("good_src"), result: { variant: "done", value: null } },
						{ transition: transitionId("sparse_src"), result: { variant: "done", value: null } },
					],
				});
			} catch {
				// intentionally caught
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, c1.id, ctx)).toBeUndefined();
		expect((await host.harness.snapshot(DeliveryReceiptsDoc, c1.id, ctx))?.receipts ?? {}).toStrictEqual({});

		// Caught sparse initial marking leaves zero net doc.
		const c2 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i2 = rt.instance(host.harness, c2.id);
		await host.harness.commit(async (tx) => {
			try {
				await i2.initializeInTx(tx, { [placeId("q")]: sparseArr });
			} catch {
				// intentionally caught
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, c2.id, ctx)).toBeUndefined();

		// Caught [NaN] output leaves zero schedulerDoc generation bump or task.
		const c3 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i3 = rt.instance(host.harness, c3.id);
		await host.harness.commit(async (tx) => {
			try {
				await i3.deliverInTx(tx, [
					{ transition: transitionId("nan_src"), result: { variant: "done", value: null } },
				]);
			} catch {
				// intentionally caught
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, c3.id, ctx)).toBeUndefined();
		expect(await host.harness.snapshot(schedulerDoc, c3.id, ctx)).toBeUndefined();
	} finally {
		await host.close(ctx);
	}
}

async function assertStopAllRevokesWriteCursor(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let writeRef: ((key: string, val: number) => Promise<void>) | undefined;
	const sensor = defineIngress({
		kind: "test.stopall-cur",
		configSchema: obj({ source: str() }),
		start: (_cfg, _emit, env) => {
			writeRef = env.writeCursor;
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r9-3") },
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "sa",
			graphVersion: "v1",
			nonce: "n",
			net: parsed.value.net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const manager = createInstanceIngressManager({
			harness: host.harness,
			registry: createDefaultIngressRegistry().register(sensor),
			webhooks: createWebhookRouter(),
			clock,
			setTimer: clock.setTimer,
			bootId: "b",
			onError: () => undefined,
		});
		await manager.startForInstance(
			conv.id,
			[{ id: "s1", kind: "test.stopall-cur", source: "in_tick", config: {} }],
			rt.instance(host.harness, conv.id),
		);
		await writeRef?.("pos", 1);
		await manager.stopAll();
		await expect(writeRef?.("pos", 99)).rejects.toThrow("stopped");
		const key = scopedCursorKey(sensorIntegrationScope("test.stopall-cur", "s1"), "pos");
		expect((await host.harness.snapshot(SensorCursorsDoc, conv.id, ctx))?.cursors[key]).toBe(1);
	} finally {
		await host.close(ctx);
	}
}

async function assertThrowingReporterDoesNotBreakActivation(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let secondActivated = false;
	const firstBad = defineIngress({
		kind: "test.act-1",
		configSchema: obj({ source: str() }),
		start: () => ({
			onActivated: () => {
				throw new Error("first-hook-boom");
			},
			stop: () => Promise.resolve(),
		}),
	});
	const secondOk = defineIngress({
		kind: "test.act-2",
		configSchema: obj({ source: str() }),
		start: () => ({
			onActivated: () => {
				secondActivated = true;
			},
			stop: () => Promise.resolve(),
		}),
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r9-6"),
			ingressRegistry: createDefaultIngressRegistry().register(firstBad).register(secondOk),
			onIngressError: () => {
				throw new Error("reporter-boom");
			},
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "t",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [
				{ id: "a1", kind: "test.act-1", source: "in_tick", config: {} },
				{ id: "a2", kind: "test.act-2", source: "in_tick", config: {} },
			],
		});
		const inst = await host.start({ workflowId: "t" });
		expect(inst.instanceId).toBeDefined();
		expect(secondActivated).toBe(true);
		expect(host.activeIngressCount()).toBe(2);
	} finally {
		await host.close(ctx);
	}
}

async function assertThrowUndefinedRefreshFaultsNextStep(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const recSet: ColourSet = {
		name: "Rec",
		contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t),
	};
	const inbox = { id: placeId("inbox"), colourSet: recSet };
	const done = { id: placeId("done"), colourSet: recSet };
	const net: Net = {
		places: [inbox, done],
		transitions: [
			{
				id: transitionId("ship"),
				variables: { r: recSet },
				inputs: [{ place: inbox, variables: ["r"] }],
				guard: (b) => {
					const tok = b.r;
					if (typeof tok === "object" && tok !== null && !Array.isArray(tok) && Object.keys(tok)[0] === "b") {
						const undef: unknown = undefined;
						throw undef;
					}
					return true;
				},
				outputs: [{ place: done, expression: (b) => [b.r ?? null] }],
			},
		],
	};
	const rt = createRuntime({
		name: "throw-undef",
		graphVersion: "v1",
		nonce: "n4",
		net,
		executions: [],
		policy: (enabled) => enabled.slice(0, 1),
		clock,
		startLimit: 10,
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r9-4"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.initialize(
			{
				[placeId("inbox")]: [
					{ a: 1, b: 2 },
					{ b: 2, a: 1 },
				],
			},
			ctx,
		);
		await host.waitUntilQuiescent(ctx);
		expect((await inst.state(ctx)).marking[placeId("done")]).toHaveLength(1);
		expect((await inst.scheduling(ctx)).status).toBe("faulted");
	} finally {
		await host.close(ctx);
	}
}

async function assertBadErrorMessagesHandledSafely(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const p = { id: placeId("q"), colourSet: unitSet };
	let mode: "getter" | "undef" = "getter";
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("good"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
			{
				id: transitionId("weird_err"),
				variables: {},
				inputs: [],
				guard: () => {
					const err = new Error("ignored");
					if (mode === "getter") {
						Object.defineProperty(err, "message", {
							get() {
								throw new Error("getter-exploded");
							},
						});
					} else {
						Object.defineProperty(err, "message", { value: undefined });
					}
					throw err;
				},
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
		],
	};
	const rt = createRuntime({
		name: "weird-msg",
		graphVersion: "v1",
		nonce: "n5",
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
			nonce: createNonceSource("r9-5"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.deliver([{ transition: transitionId("good"), result: { variant: "done", value: null } }], ctx);
		expect((await inst.state(ctx)).enabled).toMatchObject({ kind: "error" });

		mode = "undef";
		await inst.deliver([{ transition: transitionId("good"), result: { variant: "done", value: null } }], ctx);
		const snap = await inst.state(ctx);
		expect(snap.marking[placeId("q")]).toStrictEqual([null, null]);
		expect(snap.enabled.kind).toBe("error");
	} finally {
		await host.close(ctx);
	}
}

async function assertNullProtoFollowReadFailsCleanly(): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const reported: unknown[] = [];
	const msgs: LiveMessage[] = [];
	const follower = followInstance({
		net: parsed.value.net,
		instance: "1",
		title: "t",
		source: tickPnet,
		graphVersion: "v1",
		read: async () => {
			await Promise.resolve();
			const nullErr: unknown = Object.create(null);
			throw nullErr;
		},
		subscribe: () => () => undefined,
		emit: (m) => msgs.push(m),
		report: (err) => reported.push(err),
	});
	for (let i = 0; i < 12; i += 1) {
		await Promise.resolve();
	}
	expect(reported).toHaveLength(1);
	expect(follower.snapshot()).toMatchObject({ type: "failed", message: "unprintable error" });
	expect(msgs.at(-1)).toMatchObject({ type: "failed", message: "unprintable error" });
	follower.stop();
}

async function assertLargeInitialMarkingNoStackOverflow(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r9-8") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });
		const big = Array.from({ length: 160_000 }, () => null);
		const inst = await host.start({ workflowId: "tick", initialTokens: { [placeId("ticks")]: big } });
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("ticks")]).toHaveLength(160_000);
	} finally {
		await host.close(ctx);
	}
}
