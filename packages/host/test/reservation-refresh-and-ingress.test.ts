import { defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Net } from "@petrus/petri-net";
import { definitionOrder, netProblems, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { IngressEvent } from "../src/index.ts";
import {
	createDefaultIngressRegistry,
	createInstanceIngressManager,
	createWebhookRouter,
	defineIngress,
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

describe("reservation refresh and ingress", () => {
	test("handles large token bursts and null-prototype guard errors cleanly; caught init error leaves zero net doc", async () => {
		const clock = createTestClock(10_000);
		await assertLargeBurstAndNullProtoError(clock);
		await assertCaughtInitErrorLeavesZeroDoc(clock);
	});

	test("isolates throwing onActivated, rejects mismatched ingress instanceId, and revokes stopped writeCursor", async () => {
		const clock = createTestClock(20_000);
		await assertThrowingOnActivatedKeepsSensors(clock);
		await assertIngressMismatchAndRevokedWriteCursor(clock);
	});

	test("commits reservation before representation-sensitive refresh error, rejects malformed runtime/sensor values, isolates default worker names, and rejects empty transition id", async () => {
		const clock = createTestClock(30_000);
		await assertRepresentationSensitiveReservationCommits(clock);
		await assertMalformedRuntimeAndSensorValuesRejected(clock);
		assertDistinctDefaultWorkerNamesAndEmptyIdRejected(clock);
	});
});

async function assertLargeBurstAndNullProtoError(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const p = { id: placeId("q"), colourSet: unitSet };
	const burstTokens = Array.from({ length: 160_000 }, () => null);
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("burst"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: {
					done: {
						value: unitSet,
						outputs: [
							{ place: p, expression: () => [null] },
							{ place: p, expression: () => burstTokens },
						],
					},
				},
			},
			{
				id: transitionId("null_throw"),
				variables: {},
				inputs: [],
				guard: () => {
					const err: unknown = Object.create(null);
					throw err;
				},
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
		],
	};
	const rt = createRuntime({
		name: "burst-net",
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
			nonce: createNonceSource("r8-1"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.deliver([{ transition: transitionId("burst"), result: { variant: "done", value: null } }], ctx);
		const snap = await inst.state(ctx);
		expect(snap.marking[placeId("q")]).toHaveLength(160_001);
		expect(snap.enabled).toMatchObject({ kind: "error", message: "unprintable error" });
	} finally {
		await host.close(ctx);
	}
}

async function assertCaughtInitErrorLeavesZeroDoc(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "init-v2",
		graphVersion: "v1",
		nonce: "n2",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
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
			nonce: createNonceSource("r8-3"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await host.harness.commit(async (tx) => {
			await tx.doc(schedV2, conv.id);
		}, ctx);
		await host.harness.commit(async (tx) => {
			try {
				await inst.initializeInTx(tx, { [placeId("ticks")]: [null] });
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, conv.id, ctx)).toBeUndefined();
	} finally {
		await host.close(ctx);
	}
}

async function assertThrowingOnActivatedKeepsSensors(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const errors: unknown[] = [];
	const badHookSensor = defineIngress({
		kind: "test.bad-act",
		configSchema: obj({ source: str() }),
		start: () => ({
			onActivated: () => {
				throw new Error("onActivated-boom");
			},
			stop: () => Promise.resolve(),
		}),
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r8-2"),
			ingressRegistry: createDefaultIngressRegistry().register(badHookSensor),
			onIngressError: (err) => errors.push(err),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "t",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [{ id: "s1", kind: "test.bad-act", source: "in_tick", config: {} }],
		});
		const inst = await host.start({ workflowId: "t" });
		expect(inst.instanceId).toBeDefined();
		expect(host.activeIngressCount()).toBe(1);
		expect(errors.some((e) => e instanceof Error && e.message === "onActivated-boom")).toBe(true);
	} finally {
		await host.close(ctx);
	}
}

async function assertIngressMismatchAndRevokedWriteCursor(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const capturedWrites: ((key: string, val: number) => Promise<void>)[] = [];
	const capSensor = defineIngress({
		kind: "test.cap-write",
		configSchema: obj({ source: str() }),
		start: (_cfg, _emit, env) => {
			if (env.writeCursor !== undefined) {
				capturedWrites.push(env.writeCursor);
			}
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r8-45") },
		ctx,
	);
	try {
		const cA = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const cB = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "t",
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
			registry: createDefaultIngressRegistry().register(capSensor),
			webhooks: createWebhookRouter(),
			clock,
			setTimer: clock.setTimer,
			bootId: "b",
			onError: () => undefined,
		});
		const bindings = [{ id: "s1", kind: "test.cap-write", source: "in_tick", config: {} }];

		// Reject mismatched conversationId before activating sensor or exposing cursor access.
		await expect(manager.startForInstance(cA.id, bindings, rt.instance(host.harness, cB.id))).rejects.toThrow(
			"does not match instance conversation",
		);
		expect(capturedWrites).toHaveLength(0);

		await assertStoppedWriteCursorRevoked(
			host,
			manager,
			cA.id,
			bindings,
			rt.instance(host.harness, cA.id),
			capturedWrites,
		);
	} finally {
		await host.close(ctx);
	}
}

async function assertStoppedWriteCursorRevoked(
	host: Awaited<ReturnType<typeof openTestHost>>,
	manager: ReturnType<typeof createInstanceIngressManager>,
	convId: Parameters<Awaited<ReturnType<typeof openTestHost>>["snapshot"]>[0],
	bindings: readonly {
		readonly id: string;
		readonly kind: string;
		readonly source: string;
		readonly config: Record<string, never>;
	}[],
	instA: ReturnType<ReturnType<typeof createRuntime>["instance"]>,
	capturedWrites: readonly ((key: string, val: number) => Promise<void>)[],
): Promise<void> {
	await manager.startForInstance(convId, bindings, instA);
	const write1 = capturedWrites[0];
	if (write1 === undefined) {
		throw new Error("expected first writeCursor");
	}
	await write1("pos", 1);
	await manager.stopForInstance(convId);
	await manager.startForInstance(convId, bindings, instA);
	const write2 = capturedWrites[1];
	if (write2 === undefined) {
		throw new Error("expected second writeCursor");
	}
	await write2("pos", 2);
	await expect(write1("pos", -1)).rejects.toThrow("stopped");
	const key = scopedCursorKey(sensorIntegrationScope("test.cap-write", "s1"), "pos");
	expect((await host.harness.snapshot(SensorCursorsDoc, convId, ctx))?.cursors[key]).toBe(2);
	await manager.stopAll();
}

async function assertRepresentationSensitiveReservationCommits(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const orderSet: ColourSet = {
		name: "Order",
		contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t),
	};
	const inbox = { id: placeId("inbox"), colourSet: orderSet };
	const done = { id: placeId("done"), colourSet: orderSet };
	const net: Net = {
		places: [inbox, done],
		transitions: [
			{
				id: transitionId("ship"),
				variables: { o: orderSet },
				inputs: [{ place: inbox, variables: ["o"] }],
				guard: (b) => {
					const tok = b.o;
					if (typeof tok === "object" && tok !== null && !Array.isArray(tok)) {
						if (Object.keys(tok)[0] === "price") {
							throw new Error("bad-key-order");
						}
					}
					return true;
				},
				outputs: [{ place: done, expression: (b) => [b.o ?? null] }],
			},
		],
	};
	const rt = createRuntime({
		name: "rep-guard",
		graphVersion: "v1",
		nonce: "n6",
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
			nonce: createNonceSource("r8-6"),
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
					{ order: 1, price: 22 },
					{ price: 22, order: 1 },
				],
			},
			ctx,
		);
		await host.waitUntilQuiescent(ctx);
		const snap = await inst.state(ctx);
		// First valid reservation committed and completed! Second representative faulted on next step.
		expect(snap.budget.used).toBe(1);
		expect(snap.marking[placeId("done")]).toHaveLength(1);
		expect(snap.marking[placeId("inbox")]).toHaveLength(1);
		expect((await inst.scheduling(ctx)).status).toBe("faulted");
	} finally {
		await host.close(ctx);
	}
}

async function assertMalformedRuntimeAndSensorValuesRejected(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "mal-rt",
		graphVersion: "v1",
		nonce: "n7",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	let sensorEmit: ((ev: IngressEvent) => Promise<unknown>) | undefined;
	const sensor = defineIngress({
		kind: "test.proto-ev",
		configSchema: obj({ source: str() }),
		start: (_cfg, emit) => {
			sensorEmit = emit;
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r8-7"),
			ingressRegistry: createDefaultIngressRegistry().register(sensor),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		expect(() => {
			Reflect.apply(inst.initialize, inst, [[], ctx]);
		}).toThrow("plain object");

		const badResult = { variant: "done", value: null };
		Reflect.set(badResult, "value", new Date(0));
		expect(() => inst.deliver([{ transition: transitionId("in_tick"), result: badResult }], ctx)).toThrow(
			"plain JSON value",
		);

		await host.deploy({
			workflowId: "t",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [{ id: "p1", kind: "test.proto-ev", source: "in_tick", config: {} }],
		});
		await host.start({ workflowId: "t" });
		if (sensorEmit === undefined) {
			throw new Error("expected sensorEmit");
		}
		const emitFn = sensorEmit;
		const inheritedEv: unknown = Object.create({
			requestId: "inherited",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		});
		expect(() => {
			Reflect.apply(emitFn, undefined, [inheritedEv]);
		}).toThrow("plain object");
	} finally {
		await host.close(ctx);
	}
}

function assertDistinctDefaultWorkerNamesAndEmptyIdRejected(clock: ReturnType<typeof createTestClock>): void {
	const p1 = { id: placeId("a"), colourSet: unitSet };
	const p2 = { id: placeId("b"), colourSet: unitSet };
	const makeRouteNet = (tName: string): Net => ({
		places: [p1, p2],
		transitions: [
			{
				id: transitionId(tName),
				variables: { x: unitSet },
				inputs: [{ place: p1, variables: ["x"] }],
				guard: () => true,
				outputs: [{ place: p2, expression: (b) => [b.x ?? null] }],
			},
		],
	});
	const rt1 = createRuntime({
		name: "order:queue",
		graphVersion: "v1",
		nonce: "w1",
		net: makeRouteNet("finish"),
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rt2 = createRuntime({
		name: "order",
		graphVersion: "v1",
		nonce: "w2",
		net: makeRouteNet("queue:finish"),
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const taskNames1 = rt1.extension.tasks?.map((t) => t.definition.name) ?? [];
	const taskNames2 = rt2.extension.tasks?.map((t) => t.definition.name) ?? [];
	expect(taskNames1.filter((n) => taskNames2.includes(n))).toStrictEqual([]);

	// Empty transition id "" is rejected by netProblems.
	const emptyIdNet: Net = {
		places: [p1],
		transitions: [
			{
				id: transitionId(""),
				variables: {},
				inputs: [],
				guard: () => true,
				outputs: [{ place: p1, expression: () => [null] }],
			},
		],
	};
	expect(netProblems(emptyIdNet)).toContain("id must be non-empty");
}
