import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { HumanDecision } from "@petrus/drivers";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { followInstance, recordingFromSnapshots } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import {
	createDefaultIngressRegistry,
	createInstanceIngressManager,
	createWebhookRouter,
	defineIngress,
	resolveWorkflowIdentity,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, openTestHost } from "./helpers.ts";

const objRoutePnet = `
net obj_route

colour Name = "green" | "red"
colour Item = { name: Name }

place (in_q): Item
place (out_q): Item

handler [put]
  variant ok(x: Item): -x-> (in_q)

(in_q) -x-> [route] -x-> (out_q)
`;

const pauseClearPnet = `
net pause_clear

colour Job = "j1" | "j2"
colour Flag = "hold"

place (jobs): Job
place (flags): Flag
place (done): Job

handler [add_flag]
  variant ok(f: Flag): -f-> (flags)

(jobs) -x-> [run_job] -x-> (done)
`;

const protoPlacePnet = `
net proto_places

colour Item = "a"
place (constructor): Item
place (toString): Item

handler [put]
  variant ok(x: Item): -x-> (constructor)
`;

async function flush(turns = 24): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

describe("delivery isolation", () => {
	test("detaches returned firings, captures runtime inputs synchronously, and leaves counter clean on caught batch error", async () => {
		const clock = createTestClock(10_000);
		const parsed = readNet(objRoutePnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "obj-det",
			graphVersion: "v1",
			nonce: "n1",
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
				nonce: createNonceSource("r4-rt"),
				extraExtensions: [rt.extension],
			},
			ctx,
		);
		try {
			await assertRuntimeDetachmentAndCaughtBatch(host, rt);
		} finally {
			await host.close(ctx);
		}
	});

	test("preserves closed-schema validation, ingress instanceId, private archive cache, strict JSON receipts, and proto-named places", async () => {
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r4-host") },
			ctx,
		);
		try {
			await assertClosedSchemaAndDeepPayload(host);
			await assertIngressInstanceIdAndArchiveCache(host);
			await assertStrictJsonDeliveryAndProtoPlaces(host);
		} finally {
			await host.close(ctx);
		}
	});

	test("clears stale budget pause on empty selection, pins uninitialized graphVersion, and serializes concurrent sensor starts", async () => {
		const clock = createTestClock(30_000);
		await assertEmptySelectionClearsBudgetPause(clock);
		await assertUninitializedGraphVersionPinned();
		await assertConcurrentSensorStartsDoNotLeak(clock);
	});
});

async function assertRuntimeDetachmentAndCaughtBatch(
	host: Awaited<ReturnType<typeof openTestHost>>,
	rt: ReturnType<typeof createRuntime>,
): Promise<void> {
	const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
	const inst = rt.instance(host.harness, conv.id);

	// Mutating payload synchronously after calling inst.deliver() cannot change committed token.
	const mutableVal = { name: "green" };
	const delivering = inst.deliver(
		[{ transition: transitionId("put"), result: { variant: "ok", value: mutableVal } }],
		ctx,
	);
	mutableVal.name = "red";
	const delivered = await delivering;

	// Mutating returned firing value cannot mutate cached indexed marking or subsequent execution.
	mutateObjectField(delivered.firings[0]?.value, "name", "red");
	await host.waitUntilQuiescent(ctx);
	expect((await inst.state(ctx)).marking[placeId("out_q")]).toStrictEqual([{ name: "green" }]);

	// Caught deliverInTx rejection inside a transaction must not advance nextFiringId.
	const before = await inst.deliver(
		[{ transition: transitionId("put"), result: { variant: "ok", value: { name: "green" } } }],
		ctx,
	);
	const beforeNum = Number(before.firings[0]?.id.split("/")[1]);
	await host.harness.commit(async (tx) => {
		try {
			await inst.deliverInTx(tx, [
				{ transition: transitionId("put"), result: { variant: "ok", value: { name: "green" } } },
				{ transition: transitionId("nonexistent"), result: { variant: "ok", value: null } },
			]);
		} catch {
			// intentionally caught inside tx
		}
	}, ctx);
	const after = await inst.deliver(
		[{ transition: transitionId("put"), result: { variant: "ok", value: { name: "green" } } }],
		ctx,
	);
	expect(Number(after.firings[0]?.id.split("/")[1])).toBe(beforeNum + 1);
}

function mutateObjectField(target: unknown, key: string, value: unknown): void {
	if (typeof target === "object" && target !== null && !Array.isArray(target)) {
		Reflect.set(target, key, value);
	}
}

async function assertClosedSchemaAndDeepPayload(host: Awaited<ReturnType<typeof openTestHost>>): Promise<void> {
	await host.deploy({
		workflowId: "gate",
		pnetSource: humanGatePnet,
		bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
	});
	const inst = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
	await host.waitUntilQuiescent(ctx);
	const opId = (await host.inbox(ctx)).pendingOps[0]?.operationId ?? "";

	// Unknown misspelled property MUST be rejected as "invalid", not stripped and published.
	const misspelled: HumanDecision = Object.assign({ variant: "publish", actor: "bob" }, { notee: "misspelling" });
	const badRes = await host.decide({ instanceId: inst.instanceId, operationId: opId, decision: misspelled });
	expect(badRes).toMatchObject({ accepted: false, status: "invalid" });

	// 10,000-level nested value MUST return "invalid" without throwing RangeError or consuming the slot.
	let deep: HumanDecision["value"] = "leaf";
	for (let i = 0; i < 10_000; i += 1) {
		deep = { next: deep };
	}
	const deepRes = await host.decide({
		instanceId: inst.instanceId,
		operationId: opId,
		decision: { variant: "publish", value: deep },
	});
	expect(deepRes).toMatchObject({ accepted: false, status: "invalid" });

	// Valid decision still succeeds afterwards because invalid inputs did not consume the signal slot.
	const okRes = await host.decide({ instanceId: inst.instanceId, operationId: opId, decision: { variant: "hold" } });
	expect(okRes).toMatchObject({ accepted: true, status: "delivered" });
	await host.waitUntilQuiescent(ctx);
	expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("held")]).toStrictEqual(["ord-1"]);
}

async function assertIngressInstanceIdAndArchiveCache(host: Awaited<ReturnType<typeof openTestHost>>): Promise<void> {
	// Deploy preserves optional ingress.instanceId and matches resolveWorkflowIdentity(input).versionId.
	const bindingA = {
		id: "w1",
		kind: "webhook.http",
		source: "arrive",
		instanceId: "42",
		config: { path: "/hook-42" },
	};
	const inputA = {
		workflowId: "with-inst-id",
		pnetSource: humanGatePnet,
		bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		ingress: [bindingA],
	};
	const depA = await host.deploy(inputA);
	expect(depA.versionId).toBe(resolveWorkflowIdentity(inputA).versionId);
	const depB = await host.deploy({
		...inputA,
		ingress: [{ ...bindingA, instanceId: "89" }],
	});
	expect(depB.created).toBe(true);
	expect(depB.versionId).not.toBe(depA.versionId);

	// Mutating returned archive record cannot redirect live subscriptions to another instance.
	const inst1 = await host.start({ workflowId: "gate" });
	const inst2 = await host.start({ workflowId: "gate" });
	const archived = await host.archive(inst1.instanceId);
	Reflect.set(archived, "instanceId", inst2.instanceId);
	const msgs: LiveMessage[] = [];
	const unsub = host.liveFrames(inst1.instanceId, (m) => msgs.push(m));
	unsub();
	expect(msgs[0]).toMatchObject({ type: "recording", instance: String(inst1.instanceId) });
}

async function assertStrictJsonDeliveryAndProtoPlaces(host: Awaited<ReturnType<typeof openTestHost>>): Promise<void> {
	// #8 & #11: Places named "constructor" / "toString" merge safely, and NaN rejects BEFORE matching receipts.
	await host.deploy({ workflowId: "proto", pnetSource: protoPlacePnet, bindings: {} });
	const inst = await host.start({
		workflowId: "proto",
		initialTokens: { [placeId("constructor")]: ["a"], [placeId("toString")]: ["a"] },
	});
	expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("constructor")]).toStrictEqual(["a"]);
	expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("toString")]).toStrictEqual(["a"]);

	await host.deliver({
		instanceId: inst.instanceId,
		integration: "strict",
		deliveryKey: "k1",
		events: [{ transition: transitionId("put"), result: { variant: "ok", value: "a" } }],
	});
	await expect(
		host.deliver({
			instanceId: inst.instanceId,
			integration: "strict",
			deliveryKey: "k1",
			events: [{ transition: transitionId("put"), result: { variant: "ok", value: Number.NaN } }],
		}),
	).rejects.toThrow("valid JSON");
}

async function assertEmptySelectionClearsBudgetPause(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let holdActive = false;
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r4-pause"),
			policy: (enabled) => (holdActive ? [] : enabled),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "pc",
			pnetSource: pauseClearPnet,
			bindings: {},
			startLimit: 1,
		});
		const inst = await host.start({
			workflowId: "pc",
			initialTokens: { [placeId("jobs")]: ["j1", "j2"] },
		});
		await host.waitUntilQuiescent(ctx);
		expect((await host.snapshot(inst.instanceId))?.budget.paused).toBe(true);

		// Policy now returns [] when hold arrives -> scheduler clears stale pause and retires cleanly.
		holdActive = true;
		await host.deliver({
			instanceId: inst.instanceId,
			deliveryKey: "hold-1",
			events: [{ transition: transitionId("add_flag"), result: { variant: "ok", value: "hold" } }],
		});
		await host.waitUntilQuiescent(ctx);
		expect((await host.snapshot(inst.instanceId))?.budget.paused).toBe(false);
		expect((await host.archive(inst.instanceId)).archivedAt).toBe(30_000);
	} finally {
		await host.close(ctx);
	}
}

async function assertUninitializedGraphVersionPinned(): Promise<void> {
	const parsed = readNet(objRoutePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const uninitV1 = {
		net: "obj_route",
		graphVersion: "v1",
		initialized: false,
		marking: {},
		enabled: { kind: "ok" as const, elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: 0, paused: false },
		lastChange: { kind: "budget" as const, at: 1, started: [], completed: [] },
	};
	const initV2 = {
		...uninitV1,
		graphVersion: "v2",
		initialized: true,
		lastChange: { kind: "init" as const, at: 2, started: [], completed: [] },
	};
	expect(() =>
		recordingFromSnapshots({
			net: parsed.value.net,
			title: "t",
			source: objRoutePnet,
			snapshots: [
				{ seq: 1, snapshot: uninitV1 },
				{ seq: 2, snapshot: initV2 },
			],
		}),
	).toThrow("does not match expected");

	const msgs: LiveMessage[] = [];
	const follower = followInstance({
		net: parsed.value.net,
		instance: "1",
		title: "t",
		source: objRoutePnet,
		read: () => Promise.resolve({ seq: 1, snapshot: uninitV1 }),
		readSince: (after) =>
			Promise.resolve(
				after === undefined ? [{ seq: 1, snapshot: uninitV1 }] : after === 1 ? [{ seq: 2, snapshot: initV2 }] : [],
			),
		subscribe: () => () => undefined,
		emit: (m) => msgs.push(m),
		report: () => undefined,
	});
	await flush();
	expect(msgs.at(-1)).toMatchObject({ type: "failed" });
	follower.stop();
}

async function assertConcurrentSensorStartsDoNotLeak(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let starts = 0;
	let stops = 0;
	const sensor = defineIngress({
		kind: "test.dup-start",
		configSchema: obj({ source: str() }),
		start: async () => {
			starts += 1;
			await Promise.resolve();
			return {
				stop: () => {
					stops += 1;
					return Promise.resolve();
				},
			};
		},
	});
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r4-conc") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "p", pnetSource: protoPlacePnet, bindings: {} });
		const inst = await host.start({ workflowId: "p" });
		const parsed = readNet(protoPlacePnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "p",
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
		const bindings = [{ id: "s1", kind: "test.dup-start", source: "put", config: {} }];
		const netInst = rt.instance(host.harness, inst.instanceId);
		await Promise.all([
			manager.startForInstance(inst.instanceId, bindings, netInst),
			manager.startForInstance(inst.instanceId, bindings, netInst),
		]);
		expect(starts).toBe(1);
		expect(manager.activeCount()).toBe(1);
		await manager.stopAll();
		expect(stops).toBe(1);
	} finally {
		await host.close(ctx);
	}
}
