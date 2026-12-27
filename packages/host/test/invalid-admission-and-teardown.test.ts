import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { SourceEvent } from "@petrus/runtime";
import { createRuntime, netInstanceRecord, parseNetInstanceRecord } from "@petrus/runtime";
import { recordingFromSnapshots } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import {
	commitScopedDelivery,
	createDefaultIngressRegistry,
	createInstanceIngressManager,
	createLiveFrameManager,
	createWebhookRouter,
	defineIngress,
	DeliveryReceiptsDoc,
	deliverScopedInTx,
	SensorCursorsDoc,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, makeTempDir, openTestHost } from "./helpers.ts";

const tickPnet = `
net tick_net

colour Unit = ()
place (ticks): Unit

handler [in_tick]
  variant done: -()-> (ticks)
`;

const authoredLetterPnet = `
net authored_letter

colour Letter = "a" | "b"
place (items): Letter
marking initial (items) <- "a"

handler [put]
  variant ok(x: Letter): -x-> (items)
`;

describe("invalid admission and teardown", () => {
	test("rejects non-string array variant on resolve and unknown event properties on direct host.deliver", async () => {
		const clock = createTestClock(10_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r6-1") },
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
			});
			const inst = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
			await host.waitUntilQuiescent(ctx);
			const opId = (await host.inbox(ctx)).pendingOps[0]?.operationId ?? "";
			await host.abort({ instanceId: inst.instanceId, operationId: opId });
			await host.waitUntilQuiescent(ctx);

			// Array variant ["hold"] must be rejected; active firing stays intact and valid resolve yields parseable revision.
			const badVariantResult = { variant: "hold", value: null };
			Reflect.set(badVariantResult, "variant", ["hold"]);
			await expect(
				host.resolve({ instanceId: inst.instanceId, operationId: opId, result: badVariantResult }),
			).rejects.toThrow("non-empty string variant");
			expect((await host.snapshot(inst.instanceId))?.inFlight).toHaveLength(1);

			await host.resolve({
				instanceId: inst.instanceId,
				operationId: opId,
				result: { variant: "hold", value: null },
			});
			const rawRecord = await host.harness.snapshot(netInstanceRecord, inst.instanceId, ctx);
			const parsedSnap = parseNetInstanceRecord(rawRecord, { ceiling: 10, used: 0, paused: false });
			expect(parsedSnap.marking[placeId("held")]).toStrictEqual(["ord-1"]);

			// Misspelled event property "reslt" must reject on direct host.deliver.
			await host.deploy({ workflowId: "tick", pnetSource: tickPnet, bindings: {} });
			const tickInst = await host.start({ workflowId: "tick" });
			const misspelledEvent = { transition: transitionId("in_tick") };
			Reflect.set(misspelledEvent, "reslt", { variant: "bad", value: 1 });
			await expect(
				host.deliver({ instanceId: tickInst.instanceId, deliveryKey: "misspelled", events: [misspelledEvent] }),
			).rejects.toThrow('unexpected property "reslt"');
			expect((await host.snapshot(tickInst.instanceId))?.state.marking[placeId("ticks")]).toBeUndefined();
		} finally {
			await host.close(ctx);
		}
	});

	test("rejects invalid cursor key before firing on caught deliverScopedInTx and rejects malformed initialTokens containers", async () => {
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r6-2") },
			ctx,
		);
		try {
			await assertCaughtCursorErrorLeavesNoPartialDelivery(host, clock);
			await assertMalformedInitialTokenContainersRejected(host);
		} finally {
			await host.close(ctx);
		}
	});

	test("propagates stop failures to concurrent stopAll() and tears down failed initial live subscriptions without leaking timers", async () => {
		const clock = createTestClock(30_000);
		await assertConcurrentStopPropagatesToStopAll(clock);
		assertThrowingInitialLiveListenerDoesNotLeak(clock);
	});

	test("stamps equal-ceiling raiseStartLimit, schedules empty init, isolates empty recordings, and stores zero SQLite revisions on caught bad binding", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r6-");
		const sqlitePath = join(dir, "r6.sqlite");
		const clock = createTestClock(40_000);
		await assertEqualCeilingEmptyInitAndZeroRevisions(sqlitePath, clock, scope);
		assertEmptyRecordingsIsolated();
	});
});

async function assertCaughtCursorErrorLeavesNoPartialDelivery(
	host: Awaited<ReturnType<typeof openTestHost>>,
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "tick-r6",
		graphVersion: "v1",
		nonce: "n1",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
	const netInst = rt.instance(host.harness, conv.id);

	// Catch invalid cursor key (1n) inside a committing transaction: zero firing, zero receipt, zero cursor/metadata.
	const badCursor = { key: "placeholder", value: 1 };
	Reflect.set(badCursor, "key", 1n);
	await host.harness.commit(async (tx) => {
		try {
			await deliverScopedInTx(tx, conv.id, netInst, {
				integration: "custom",
				deliveryKey: "k1",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
				cursor: badCursor,
				metadata: { tag: "m1" },
			});
		} catch {
			// intentionally caught inside tx
		}
	}, ctx);
	expect((await netInst.state(ctx)).marking[placeId("ticks")]).toBeUndefined();
	expect(await host.harness.snapshot(DeliveryReceiptsDoc, conv.id, ctx)).toBeUndefined();
	expect(await host.harness.snapshot(SensorCursorsDoc, conv.id, ctx)).toBeUndefined();

	// Retry with valid cursor now applies cleanly.
	const ok = await commitScopedDelivery(
		host.harness,
		conv.id,
		netInst,
		{
			integration: "custom",
			deliveryKey: "k1",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			cursor: { key: "pos", value: 1 },
			metadata: { tag: "m1" },
		},
		ctx,
	);
	expect(ok.kind).toBe("applied");
}

async function assertMalformedInitialTokenContainersRejected(
	host: Awaited<ReturnType<typeof openTestHost>>,
): Promise<void> {
	await host.deploy({ workflowId: "letters", pnetSource: authoredLetterPnet, bindings: {} });

	const strMarking = { [placeId("items")]: ["a"] };
	Reflect.set(strMarking, placeId("items"), "ab");
	await expect(host.start({ workflowId: "letters", initialTokens: strMarking })).rejects.toThrow("non-empty array");

	const setMarking = { [placeId("items")]: ["a"] };
	Reflect.set(setMarking, placeId("items"), new Set(["a"]));
	await expect(host.start({ workflowId: "letters", initialTokens: setMarking })).rejects.toThrow("non-empty array");

	await expect(host.start({ workflowId: "letters", initialTokens: { [placeId("items")]: [] } })).rejects.toThrow(
		"non-empty array",
	);
}

async function assertConcurrentStopPropagatesToStopAll(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const failingStopSensor = defineIngress({
		kind: "test.fail-stop",
		configSchema: obj({ source: str() }),
		start: () => ({
			stop: async () => {
				await Promise.resolve();
				throw new Error("cannot stop");
			},
		}),
	});
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r6-stop") },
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
			registry: createDefaultIngressRegistry().register(failingStopSensor),
			webhooks: createWebhookRouter(),
			clock,
			setTimer: clock.setTimer,
			bootId: "b",
			onError: () => undefined,
		});
		const netInst = rt.instance(host.harness, inst.instanceId);
		await manager.startForInstance(
			inst.instanceId,
			[{ id: "s1", kind: "test.fail-stop", source: "in_tick", config: {} }],
			netInst,
		);
		const [stopOne, stopAll] = await Promise.allSettled([
			manager.stopForInstance(inst.instanceId),
			manager.stopAll(),
		]);
		expect(stopOne.status).toBe("rejected");
		expect(stopAll.status).toBe("rejected");
	} finally {
		await host.close(ctx);
	}
}

function assertThrowingInitialLiveListenerDoesNotLeak(clock: ReturnType<typeof createTestClock>): void {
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
	expect(() =>
		manager.subscribe("1", () => {
			throw new Error("listener-init-boom");
		}),
	).toThrow("listener-init-boom");
	expect(manager.activeCount()).toBe(0);

	// Unsubscribing after stopAll() must not arm any idle timer.
	const seen: LiveMessage[] = [];
	const unsub = manager.subscribe("1", (m) => seen.push(m));
	manager.stopAll();
	unsub();
	expect(clock.pendingCount()).toBe(0);
}

async function assertEqualCeilingEmptyInitAndZeroRevisions(
	sqlitePath: string,
	clock: ReturnType<typeof createTestClock>,
	scope: ReturnType<typeof currentTestScope>,
): Promise<void> {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	let guardCalls = 0;
	const rtBroken = createRuntime({
		name: "rt-r6",
		graphVersion: "v1",
		nonce: "n1",
		net: {
			...parsed.value.net,
			transitions: parsed.value.net.transitions.map((transition) => ({
				...transition,
				guard: () => {
					guardCalls++;
					return true;
				},
			})),
		},
		executions: [],
		policy: () => {
			throw new Error("broken policy");
		},
		clock,
		startLimit: 10,
	});
	const host = await openTestHost(
		{
			sqlitePath,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r6-sq"),
			extraExtensions: [rtBroken.extension],
		},
		ctx,
		scope,
	);
	try {
		// Equal-ceiling raiseStartLimit(10) on fresh conversation stamps net & graphVersion (never blank "").
		const c6 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i6 = rtBroken.instance(host.harness, c6.id);
		await i6.raiseStartLimit(10, ctx);
		const s6 = await i6.state(ctx);
		expect(s6.net).toBe("rt-r6");
		expect(s6.graphVersion).toBe("v1");

		// Empty initialize({}) unconditionally requests selection -> broken policy surfaces scheduling fault.
		const c8 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i8 = rtBroken.instance(host.harness, c8.id);
		await i8.initialize({}, ctx);
		await host.waitUntilQuiescent(ctx);
		const sched = await i8.scheduling(ctx);
		expect(sched.status).toBe("faulted");

		// Caught first delivery with invalid binding { extra: 1 } stores ZERO rows in chord_revisions.
		const c10 = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const i10 = rtBroken.instance(host.harness, c10.id);
		const sparse: SourceEvent[] = [];
		sparse[1] = { transition: transitionId("in_tick") };
		const before = guardCalls;
		await host.harness.commit(async (tx) => {
			await expect(async () => await i10.deliverInTx(tx, sparse)).rejects.toThrow("source event");
		}, ctx);
		expect(guardCalls).toBe(before);
		await host.harness.commit(async (tx) => {
			try {
				await i10.deliverInTx(tx, [
					{ transition: transitionId("in_tick"), binding: { extra: 1 }, result: { variant: "done", value: null } },
				]);
			} catch {
				// intentionally caught inside tx
			}
		}, ctx);
		await host.close(ctx);

		const db = new DatabaseSync(sqlitePath, { readOnly: true });
		try {
			// Only c6 (equal-ceiling raiseStartLimit) and c8 (empty init) should have net-instance documents; c10 must have 0.
			const docs = db
				.prepare("SELECT id, namespace FROM chord_documents WHERE kind = ?")
				.all(netInstanceRecord.definition.kind);
			expect(docs).toHaveLength(2);
			const c10Docs = db
				.prepare("SELECT COUNT(*) AS cnt FROM chord_documents WHERE kind = ? AND namespace LIKE ?")
				.get(netInstanceRecord.definition.kind, `%${String(c10.id)}%`);
			expect(c10Docs).toMatchObject({ cnt: 0 });
			const revisions = db
				.prepare(
					"SELECT COUNT(*) AS cnt FROM chord_revisions r JOIN chord_documents d ON d.id = r.document_id WHERE d.kind = ? AND d.namespace LIKE ?",
				)
				.get(netInstanceRecord.definition.kind, "%" + String(c10.id) + "%");
			expect(revisions).toMatchObject({ cnt: 0 });
		} finally {
			db.close();
		}
	} finally {
		await host.close(ctx);
	}
}

function assertEmptyRecordingsIsolated(): void {
	const parsed = readNet(tickPnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const r1 = recordingFromSnapshots({ net: parsed.value.net, title: "a", source: tickPnet, snapshots: [] });
	const r2 = recordingFromSnapshots({ net: parsed.value.net, title: "b", source: tickPnet, snapshots: [] });
	Reflect.set(r1.committedMarking, "ticks", ["poison"]);
	expect(r2.committedMarking).toStrictEqual({});
}
