import { runInNewContext } from "node:vm";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import {
	definitionOrder,
	enabledElementsIndexed,
	fire,
	fireSource,
	fireStep,
	indexMarking,
	placeId,
	reserveStepIndexed,
	tokenKey,
	transitionId,
} from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { followInstance } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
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

const unitSet: ColourSet = { name: "Unit", contains: (t) => t === null };

function makeThrowingMessageError(): Error {
	const err = new Error("ignored");
	Object.defineProperty(err, "message", {
		get() {
			throw new Error("message-getter-exploded");
		},
	});
	return err;
}

describe("settlement and callback failures", () => {
	test("coordinator settlement normalizes throwing message getters without failing session; malformed cursor doc rejects before firing", async () => {
		const clock = createTestClock(10_000);
		await assertCoordinatorSettlementNormalizesPoisonedError(clock);
		await assertMalformedCursorDocRejectsBeforeFiring(clock);
	});

	test("tokenKey rejects Date/Function/Symbol without toJSON; pure fire/fireSource reject sparse tokens; poisoned index rejects reuse", () => {
		assertTokenKeyRejectsNonJsonValues();
		assertPureFireAndSourceRejectSparseTokens();
		assertRefreshFailedIndexRejectsReuse();
	});

	test("catches cross-realm VM promise rejections, async live/replay callbacks, and single-read Error.message on non-string branch", async () => {
		const clock = createTestClock(20_000);
		await assertCrossRealmAndAsyncCallbackRejectionsObserved(clock);
		await assertSingleReadErrorMessageWhenNonString(clock);
	});
});

async function assertCoordinatorSettlementNormalizesPoisonedError(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const pending = { id: placeId("pending"), colourSet: unitSet };
	const done = { id: placeId("done"), colourSet: unitSet };
	let workerRuns = 0;
	const net: Net = {
		places: [pending, done],
		transitions: [
			{
				id: transitionId("work"),
				variables: { x: unitSet },
				inputs: [{ place: pending, variables: ["x"] }],
				guard: () => true,
				outputs: [
					{
						place: done,
						expression: () => {
							workerRuns += 1;
							throw makeThrowingMessageError();
						},
					},
				],
			},
		],
	};
	const okNet: Net = {
		places: [pending, done],
		transitions: [
			{
				id: transitionId("ok_work"),
				variables: { x: unitSet },
				inputs: [{ place: pending, variables: ["x"] }],
				guard: () => true,
				outputs: [{ place: done, expression: () => [null] }],
			},
		],
	};
	const rtBad = createRuntime({
		name: "coord-bad",
		graphVersion: "v1",
		nonce: "b1",
		net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rtOk = createRuntime({
		name: "coord-ok",
		graphVersion: "v1",
		nonce: "b2",
		net: okNet,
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
			nonce: createNonceSource("r11-1"),
			extraExtensions: [rtBad.extension, rtOk.extension],
		},
		ctx,
	);
	try {
		const cBad = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const iBad = rtBad.instance(host.harness, cBad.id);
		await iBad.initialize({ [placeId("pending")]: [null] }, ctx);
		await host.waitUntilQuiescent(ctx);

		// Session MUST stay healthy, active firing preserved, output expression ran once.
		expect(await iBad.inFlight(ctx)).toHaveLength(1);
		expect(workerRuns).toBe(1);

		// Another instance on the SAME harness runs and completes cleanly.
		const cOk = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const iOk = rtOk.instance(host.harness, cOk.id);
		await iOk.initialize({ [placeId("pending")]: [null] }, ctx);
		await host.waitUntilQuiescent(ctx);
		expect((await iOk.state(ctx)).marking[placeId("done")]).toStrictEqual([null]);
	} finally {
		await host.close(ctx);
	}
}

async function assertMalformedCursorDocRejectsBeforeFiring(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "bad-cur",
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
			nonce: createNonceSource("r11-2"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await host.harness.commit(async (tx) => {
			const doc = await tx.doc(SensorCursorsDoc, conv.id);
			Reflect.set(doc, "cursors", null);
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "k1",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					cursor: { key: "pos", value: 1 },
				});
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect((await inst.state(ctx)).marking[placeId("ticks")]).toBeUndefined();
		expect((await host.harness.snapshot(DeliveryReceiptsDoc, conv.id, ctx))?.receipts ?? {}).toStrictEqual({});
	} finally {
		await host.close(ctx);
	}
}

function assertTokenKeyRejectsNonJsonValues(): void {
	const callKey = (v: unknown): string => String(Reflect.apply(tokenKey, undefined, [v]));
	expect(() => callKey(new Date(0))).toThrow("plain JSON object");
	expect(() => callKey({ a: () => 0 })).toThrow("function is not a valid token");
	expect(() => callKey([Symbol("s")])).toThrow("symbol is not a valid token");
	expect(() => callKey(Symbol("s"))).toThrow("symbol is not a valid token");
}

function assertPureFireAndSourceRejectSparseTokens(): void {
	const arrSet: ColourSet = {
		name: "Arr",
		contains: (t) => Array.isArray(t) && t.every((item) => item === null),
	};
	const p = { id: placeId("p"), colourSet: arrSet };
	const q = { id: placeId("q"), colourSet: unitSet };
	const sparseInner: Token = new Array<Token>(1);
	const plainTransition = {
		id: transitionId("emit_sparse"),
		variables: { x: unitSet },
		inputs: [{ place: q, variables: ["x"] }],
		guard: () => true,
		outputs: [{ place: p, expression: () => [sparseInner] }],
	};
	expect(() => fire(plainTransition, { x: null }, { [q.id]: [null] })).toThrow("sparse array");
	const net: Net = { places: [p, q], transitions: [plainTransition] };
	expect(() => fireStep(net, { [q.id]: [null] }, definitionOrder)).toThrow("sparse array");

	const src = {
		id: transitionId("src_sparse"),
		variables: {},
		inputs: [],
		guard: () => true,
		variants: { ok: { value: arrSet, outputs: [{ place: q, expression: () => [null] }] } },
	};
	expect(() => fireSource(src, {}, { variant: "ok", value: sparseInner }, {})).toThrow("sparse array");
}

function assertRefreshFailedIndexRejectsReuse(): void {
	const recSet: ColourSet = {
		name: "Rec",
		contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t),
	};
	const p = { id: placeId("p"), colourSet: recSet };
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("t"),
				variables: { x: recSet },
				inputs: [{ place: p, variables: ["x"] }],
				guard: (b) => {
					const tok = b.x;
					if (typeof tok === "object" && tok !== null && !Array.isArray(tok) && Object.keys(tok)[0] === "b") {
						throw new Error("bad-rep");
					}
					return true;
				},
				outputs: [],
			},
		],
	};
	const idx = indexMarking(net, {
		[p.id]: [
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		],
	});
	const stepped = reserveStepIndexed(idx, (els) => els.slice(0, 1));
	expect(stepped.reserved).toHaveLength(1);
	expect(Object.hasOwn(stepped, "refreshError")).toBe(true);
	expect(stepped.indexed.journal.length).toBeGreaterThan(0);
	expect(() => enabledElementsIndexed(stepped.indexed)).toThrow("refresh failed");
	expect(() => reserveStepIndexed(stepped.indexed, definitionOrder)).toThrow("refresh failed");
}

async function assertCrossRealmAndAsyncCallbackRejectionsObserved(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const vmSensor = defineIngress({
		kind: "test.vm-act",
		configSchema: obj({ source: str() }),
		start: () => {
			const handle = { stop: () => Promise.resolve() };
			Reflect.set(handle, "onActivated", (): unknown => {
				const promise: unknown = runInNewContext('Promise.reject(new Error("vm-act-reject"))');
				return promise;
			});
			return handle;
		},
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r11-67"),
			ingressRegistry: createDefaultIngressRegistry().register(vmSensor),
			onIngressError: ((): ((e: unknown) => void) => {
				const fn = (): unknown => runInNewContext('Promise.reject(new Error("vm-reporter-reject"))');
				return fn;
			})(),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "t",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [{ id: "v1", kind: "test.vm-act", source: "in_tick", config: {} }],
		});
		await host.start({ workflowId: "t" });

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
				read: () => Promise.reject(new Error("read-boom")),
				subscribe: () => () => undefined,
			}),
		});
		const asyncListener = ((): ((m: unknown) => void) => {
			const fn = (): unknown => Promise.reject(new Error("async-listener-boom"));
			return fn;
		})();
		const unsub = manager.subscribe("1", asyncListener);
		const follower = followInstance({
			net: parsed.value.net,
			instance: "2",
			title: "t",
			source: tickPnet,
			graphVersion: "v1",
			read: () => Promise.reject(new Error("read-boom")),
			subscribe: () => () => undefined,
			emit: asyncListener,
			report: asyncListener,
		});
		await new Promise((r) => setTimeout(r, 25));
		unsub();
		follower.stop();
		manager.stopAll();
		expect(unhandled).toStrictEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await host.close(ctx);
	}
}

async function assertSingleReadErrorMessageWhenNonString(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let reads = 0;
	const makeSingleReadErr = (): Error => {
		const err = new Error("ignored");
		Object.defineProperty(err, "message", {
			get() {
				reads += 1;
				return reads === 1 ? undefined : "second-read";
			},
		});
		return err;
	};
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const follower = followInstance({
		net: parsed.value.net,
		instance: "1",
		title: "t",
		source: tickPnet,
		graphVersion: "v1",
		read: () => Promise.reject(makeSingleReadErr()),
		subscribe: () => () => undefined,
		emit: () => undefined,
		report: () => undefined,
	});
	for (let i = 0; i < 12; i += 1) {
		await Promise.resolve();
	}
	expect(reads).toBe(1);
	expect(follower.snapshot()).toMatchObject({ type: "failed", message: "error without string message" });
	follower.stop();
	expect(clock.now()).toBeGreaterThan(0);
}
