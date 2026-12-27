import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { IngressEvent } from "../src/index.ts";
import {
	createDefaultIngressRegistry,
	createInstanceIngressManager,
	createLiveFrameManager,
	createWebhookRouter,
	defineIngress,
	scopedCursorKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, makeTempDir, openTestHost } from "./helpers.ts";

const tickPnet = `
net tick_net

colour Unit = ()
place (ticks): Unit

handler [in_tick]
  variant done: -()-> (ticks)
`;

async function flush(turns = 16): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

describe("sensor and view isolation", () => {
	test("rejects empty initialTokens before persisting catalog and detaches listVersions() across SQLite reopen", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r5-");
		const sqlitePath = join(dir, "r5.sqlite");
		const clock = createTestClock(10_000);

		const host1 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("r5-1") },
			ctx,
			scope,
		);
		await host1.deploy({
			workflowId: "gate",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Original" } } },
		});
		await host1.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });

		// Empty token array rejected BEFORE creating conversation or catalog record.
		await expect(host1.start({ workflowId: "tick", initialTokens: { [placeId("ticks")]: [] } })).rejects.toThrow(
			"non-empty array",
		);
		expect(await host1.listInstances({ includeArchived: true }, ctx)).toStrictEqual([]);
		await host1.close(ctx);

		// Reopen SQLite before starting an instance; mutating listVersions() cannot change compiled prompt.
		const host2 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("r5-2") },
			ctx,
			scope,
		);
		try {
			const versions = await host2.listVersions(ctx);
			const gateVer = versions.find((v) => v.workflowId === "gate");
			if (gateVer === undefined) {
				throw new Error("expected gate version");
			}
			const cfg = gateVer.bindings.approve?.config;
			if (cfg !== undefined) {
				Reflect.set(cfg, "prompt", "Modified");
			}
			await host2.start({
				workflowId: "gate",
				initialTokens: { [placeId("pending")]: ["ord-1"] },
			});
			await host2.waitUntilQuiescent(ctx);
			const op = (await host2.inbox(ctx)).pendingOps[0];
			expect(op?.prompt).toBe("Original");
		} finally {
			await host2.close(ctx);
		}
	});

	test("a repeated delivery cannot replace the accepted cursor update or rewind a newer observation", async () => {
		const clock = createTestClock();
		await assertReadCursorDetachedAndEnvelopeStrict(clock, assertCursorRecovery);
	});

	test("isolates readCursor, serializes retry+stop chains, validates raw delivery envelopes, and rejects undefined values", async () => {
		const clock = createTestClock(20_000);
		await assertReadCursorDetachedAndEnvelopeStrict(clock);
		await assertQueuedRetryStoppedByStopForInstance(clock);
		await assertResolveAndStartRejectUndefined(clock);
	});

	test("isolates live subscriber frames/placeholders, avoids blank revision on caught first-delivery error, and copies uninitialized budget", async () => {
		const clock = createTestClock(30_000);
		await assertLiveSubscriberIsolation(clock);
		await assertCaughtFirstDeliveryLeavesNoDocAndBudgetIsolated(clock);
	});
});

type ExerciseCursor = (
	emit: (event: IngressEvent) => Promise<unknown>,
	read: (key: string) => Promise<JsonValue | undefined>,
	write: (key: string, value: JsonValue) => Promise<void>,
) => Promise<void>;

const assertCursorRecovery: ExerciseCursor = async (emit, read, write) => {
	const events = [{ transition: transitionId("in_tick") }];
	const deliver = (requestId: string, cursor: NonNullable<IngressEvent["cursor"]>): Promise<unknown> =>
		emit({ requestId, events, cursor });
	const key = "pos";
	await deliver("old", { key, value: { seq: 1 } });
	await deliver("new", { key, value: { seq: 2 } });
	expect(await deliver("old", { key, value: { seq: 1 }, clearPendingMatching: { seq: 2 } })).toMatchObject({
		kind: "repeated",
	});
	expect(await read(key)).toStrictEqual({ seq: 2 });
	const accepted = { key, value: { seq: 3 }, clearPendingMatching: { pending: "third" } };
	await deliver("third", accepted);
	await write(key, { pending: "third" });
	await write("other", { pending: "third" });
	await deliver("third", { ...accepted, key: "other" });
	await deliver("third", { ...accepted, value: { seq: 0 } });
	expect(await read("other")).toStrictEqual({ pending: "third" });
	expect(await read(key)).toStrictEqual({ pending: "third" });
	expect(await deliver("third", accepted)).toMatchObject({ kind: "repeated" });
	expect(await read(key)).toStrictEqual({ seq: 3 });
	await deliver("fourth", { key, value: { pending: "third" } });
	await deliver("third", accepted);
	expect(await read(key)).toStrictEqual({ pending: "third" });
};

async function assertReadCursorDetachedAndEnvelopeStrict(
	clock: ReturnType<typeof createTestClock>,
	exercise?: ExerciseCursor,
): Promise<void> {
	let callbacks: Parameters<ExerciseCursor> | undefined;
	const sensor = defineIngress({
		kind: "test.cur",
		configSchema: obj({ source: str() }),
		start: (_cfg, emit, env) => {
			if (env.readCursor && env.writeCursor) callbacks = [emit, env.readCursor, env.writeCursor];
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r5-cur"),
			ingressRegistry: createDefaultIngressRegistry().register(sensor),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "tick",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [{ id: "c1", kind: "test.cur", source: "in_tick", config: {} }],
		});
		const inst = await host.start({ workflowId: "tick" });
		if (callbacks === undefined) {
			throw new Error("expected sensor callbacks");
		}
		if (exercise !== undefined) {
			await exercise(...callbacks);
			return;
		}
		const [emitRef, readRef] = callbacks;
		await emitRef({
			requestId: "d1",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			cursor: { key: "pos", value: { seq: 1 } },
		});
		await emitRef({
			requestId: "d2",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			cursor: { key: "pos", value: { seq: 2 } },
		});

		// Mutating readCursor result locally cannot spoof compare-and-swap precondition.
		mutateIfObject(await readRef("pos"), "seq", 0);
		await emitRef({
			requestId: "d1",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			cursor: { key: "pos", value: { seq: 1 }, clearPendingMatching: { seq: 0 } },
		});
		const key = scopedCursorKey(sensorIntegrationScope("test.cur", "c1"), "pos");
		expect((await host.harness.snapshot(SensorCursorsDoc, inst.instanceId, ctx))?.cursors[key]).toStrictEqual({
			seq: 2,
		});

		await assertMalformedEnvelopesRejected(host, inst.instanceId);
	} finally {
		await host.close(ctx);
	}
}

async function assertQueuedRetryStoppedByStopForInstance(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let attempts = 0;
	let stops = 0;
	const flaky = defineIngress({
		kind: "test.flaky-retry",
		configSchema: obj({ source: str() }),
		start: async () => {
			attempts += 1;
			await Promise.resolve();
			if (attempts === 1) {
				throw new Error("first-start-failed");
			}
			return {
				stop: () => {
					stops += 1;
					return Promise.resolve();
				},
			};
		},
	});
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r5-q") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "t", pnetSource: tickPnet, bindings: {} });
		const inst = await host.start({ workflowId: "t" });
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
			registry: createDefaultIngressRegistry().register(flaky),
			webhooks: createWebhookRouter(),
			clock,
			setTimer: clock.setTimer,
			bootId: "b",
			onError: () => undefined,
		});
		const bindings = [{ id: "s1", kind: "test.flaky-retry", source: "in_tick", config: {} }];
		const netInst = rt.instance(host.harness, inst.instanceId);
		const [r1, r2, r3] = await Promise.allSettled([
			manager.startForInstance(inst.instanceId, bindings, netInst),
			manager.startForInstance(inst.instanceId, bindings, netInst),
			manager.stopForInstance(inst.instanceId),
		]);
		expect(r1.status).toBe("rejected");
		expect(r2.status).toBe("fulfilled");
		expect(r3.status).toBe("fulfilled");
		expect(attempts).toBe(2);
		expect(stops).toBe(1);
		expect(manager.activeCount()).toBe(0);
		await manager.stopAll();
	} finally {
		await host.close(ctx);
	}
}

async function assertResolveAndStartRejectUndefined(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r5-undef") },
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "gate",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		});
		await host.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });

		// initialTokens containing undefined rejects instead of becoming null unit token.
		const badTokens = makeBadUndefinedMarking();
		await expect(host.start({ workflowId: "tick", initialTokens: badTokens })).rejects.toThrow("undefined");

		// host.resolve with missing value rejects instead of defaulting to null.
		const inst = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
		await host.waitUntilQuiescent(ctx);
		const opId = (await host.inbox(ctx)).pendingOps[0]?.operationId ?? "";
		await host.abort({ instanceId: inst.instanceId, operationId: opId });
		await host.waitUntilQuiescent(ctx);
		await expect(
			host.resolve({ instanceId: inst.instanceId, operationId: opId, result: makeMissingValueResult() }),
		).rejects.toThrow("undefined");
	} finally {
		await host.close(ctx);
	}
}

async function assertLiveSubscriberIsolation(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const snap = {
		seq: 1,
		snapshot: {
			net: "tick_net",
			graphVersion: "v1",
			initialized: true,
			marking: { [placeId("ticks")]: [null] },
			enabled: { kind: "ok" as const, elements: [] },
			activeFirings: {},
			budget: { ceiling: 10, used: 0, paused: false },
			lastChange: { kind: "init" as const, at: 1, started: [], completed: [] },
		},
	};
	const manager = createLiveFrameManager({
		setTimer: clock.setTimer,
		idleMs: 30_000,
		resolveTarget: (id) => ({
			net: parsed.value.net,
			instance: id,
			title: "t",
			source: tickPnet,
			graphVersion: "v1",
			read: () => Promise.resolve(snap),
			subscribe: () => () => undefined,
		}),
	});
	// Mutate both initial placeholder and committed recording in subscriber 1.
	const unsub1 = manager.subscribe("1", (msg) => {
		if (msg.type === "recording") {
			Reflect.set(msg.recording.committedMarking, "poison", ["injected"]);
			const f0 = msg.recording.frames[0];
			if (f0 !== undefined) {
				Reflect.set(f0.marking, "poison", ["injected"]);
			}
		}
	});
	await flush();

	// Subscriber 2 on same instance AND subscriber 3 on another instance must see clean unpoisoned state.
	const seen2: LiveMessage[] = [];
	const unsub2 = manager.subscribe("1", (m) => seen2.push(m));
	const seen3: LiveMessage[] = [];
	const unsub3 = manager.subscribe("2", (m) => seen3.push(m));
	assertRecordingMarking(seen2[0], { [placeId("ticks")]: [null] });
	assertRecordingMarking(seen3[0], {});
	unsub1();
	unsub2();
	unsub3();
	manager.stopAll();
}

function mutateIfObject(target: unknown, key: string, value: unknown): void {
	if (typeof target === "object" && target !== null) {
		Reflect.set(target, key, value);
	}
}

async function assertMalformedEnvelopesRejected(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: Parameters<Awaited<ReturnType<typeof openTestHost>>["deliver"]>[0]["instanceId"],
): Promise<void> {
	await expect(
		host.deliver({
			instanceId,
			integration: "",
			deliveryKey: "bad-int",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		}),
	).rejects.toThrow("non-empty string");
	const badEvent = { transition: transitionId("in_tick"), result: { variant: "done", value: null } };
	Reflect.set(badEvent, "binding", Number.NaN);
	await expect(host.deliver({ instanceId, deliveryKey: "bad-bind", events: [badEvent] })).rejects.toThrow(
		"plain JSON object",
	);
}

function makeBadUndefinedMarking(): NonNullable<
	Parameters<Awaited<ReturnType<typeof openTestHost>>["start"]>[0]["initialTokens"]
> {
	const tokens: JsonValue[] = [];
	Reflect.set(tokens, 0, undefined);
	return { [placeId("ticks")]: tokens };
}

function makeMissingValueResult(): Parameters<Awaited<ReturnType<typeof openTestHost>>["resolve"]>[0]["result"] {
	const result = { variant: "publish", value: null };
	Reflect.deleteProperty(result, "value");
	return result;
}

function assertRecordingMarking(
	msg: LiveMessage | undefined,
	expected: Readonly<Record<string, readonly unknown[]>>,
): void {
	expect(msg?.type).toBe("recording");
	if (msg?.type === "recording") {
		expect(msg.recording.committedMarking).toStrictEqual(expected);
	}
}

async function assertCaughtFirstDeliveryLeavesNoDocAndBudgetIsolated(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "t-iso",
		graphVersion: "v1",
		nonce: "n",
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
			nonce: createNonceSource("r5-rt"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv1 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const conv2 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst1 = rt.instance(host.harness, conv1.id);
		const inst2 = rt.instance(host.harness, conv2.id);

		// Mutating budget() on uninitialized conv1 cannot affect conv2.
		const b1 = await inst1.budget(ctx);
		Reflect.set(b1, "ceiling", 909);
		expect((await inst2.budget(ctx)).ceiling).toBe(10);

		// Caught first-delivery rejection on fresh conversation creates NO netInstanceRecord document.
		await host.harness.commit(async (tx) => {
			try {
				await inst1.deliverInTx(tx, [
					{ transition: transitionId("in_tick"), result: { variant: "done", value: null } },
					{ transition: transitionId("unknown_src"), result: { variant: "done", value: null } },
				]);
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		expect(await host.harness.snapshot(netInstanceRecord, conv1.id, ctx)).toBeUndefined();
		expect((await inst1.state(ctx)).graphVersion).toBe("v1");
	} finally {
		await host.close(ctx);
	}
}
