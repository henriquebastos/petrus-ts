import { join } from "node:path";
import { withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import { placeId, transitionId } from "@petrus/petri-net";
import { netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { followInstance, recordingFromSnapshots } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { IngressEvent, ScopedDeliveryResult } from "../src/index.ts";
import type { asConversationId } from "../src/index.ts";
import {
	commitScopedDelivery,
	createDefaultIngressRegistry,
	createLiveFrameManager,
	defineIngress,
	DeliveryReceiptsDoc,
	gitLocalIngress,
	hostIntegrationScope,
	runCli,
	scopedCursorKey,
	scopedMetadataKey,
	scopedReceiptKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
	WorkflowCatalogDoc,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestCliEnv,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	openTestHost,
	pureOrderPnet,
} from "./helpers.ts";

const itemSourcePnet = `
net item_src

colour Item = "a" | "b"
place (items): Item

handler [in_item]
  variant ok(x: Item): -x-> (items)
`;

const unitWatchPnet = `
net unit_watch

colour Unit = ()
place (ticks): Unit

handler [fs_tick]
  variant done: -()-> (ticks)
`;

function applied(): ScopedDeliveryResult {
	return { kind: "applied", at: 0, firingIds: [] };
}

async function flush(turns = 24): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

describe("cursor recovery and reconnect", () => {
	test("captures instanceId synchronously, prevents cursor/metadata rewind on repeat, and separates host vs sensor scopes", async () => {
		const clock = createTestClock(10_000);
		let triggerSensorEmit: ((ev: IngressEvent) => Promise<unknown>) | undefined;
		const manualSensor = defineIngress({
			kind: "test",
			configSchema: obj({ source: str() }),
			start: (_cfg, emit) => {
				triggerSensorEmit = emit;
				return { stop: () => Promise.resolve() };
			},
		});
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r2-a"),
				ingressRegistry: createDefaultIngressRegistry().register(manualSensor),
			},
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "src",
				pnetSource: itemSourcePnet,
				bindings: {},
				ingress: [{ id: "one", kind: "test", source: "in_item", config: {} }],
			});
			const instA = await host.start({ workflowId: "src" });
			const instB = await host.start({ workflowId: "src" });

			await assertSyncInstanceIdCapture(host, instA.instanceId, instB.instanceId);
			await assertHostSensorScopeDisjoint(host, instB.instanceId, triggerSensorEmit);
			await assertNoCursorRewindOnRepeat(host, instB.instanceId, triggerSensorEmit);
		} finally {
			await host.close(ctx);
		}
	});

	test("preserves sensors on post-commit cancel, prevents archive fs.watch re-emit, and hides starting instances from live/revisions", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r2-b-");
		const sqlitePath = join(dir, "r2b.sqlite");
		const clock = createTestClock(20_000);
		await assertPostCommitCancelKeepsSensors(clock);
		await assertFailedArchiveNoFsReemit(clock);
		await assertStartingHiddenFromLiveAndRevisions(sqlitePath, clock, scope);
	});

	test("reconciles uncertain Git pending write across HEAD change and rejects inconsistent/unsafe cursors", async () => {
		const clock = createTestClock(30_000);
		let stored: JsonValue | undefined;
		let head = "first";
		let failOnceAfterPersisting = true;
		const emitted: IngressEvent[] = [];
		const handle = await gitLocalIngress.start(
			{ repoPath: "/tmp/unc", repoId: "unc", pollIntervalMs: 100 },
			(ev) => {
				emitted.push(ev);
				if (ev.cursor !== undefined) {
					stored = ev.cursor.value;
				}
				return Promise.resolve(applied());
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "u1",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: `${head}\n`, stderr: "" }),
				readCursor: () => Promise.resolve(stored),
				writeCursor: (_k, val) => {
					stored = val;
					if (failOnceAfterPersisting) {
						failOnceAfterPersisting = false;
						return Promise.reject(new Error("uncertain-write-ack-lost"));
					}
					return Promise.resolve();
				},
				onError: () => undefined,
			},
		);
		await flush();
		expect(emitted).toHaveLength(0);
		head = "second";
		clock.advance(100);
		await flush();
		expect(emitted.map((e) => e.contentKey)).toStrictEqual([
			{ seq: 1, sha: "first", base: "" },
			{ seq: 2, sha: "second", base: "first" },
		]);
		await handle.stop();

		// inconsistent pending cursor and unsafe integer seq rejected.
		await assertBadGitCursorRejected(clock, {
			seq: 7,
			lastSha: "new",
			pending: { seq: 2, sha: "old", base: "unrelated" },
		});
		await assertBadGitCursorRejected(clock, { seq: 9007199254740992, lastSha: "x" });
	});

	test("live empty graphVersion, foreign scheduler task fault, live reconnect retry, CLI canonical error, and non-advancing pager rejection", async () => {
		const clock = createTestClock(40_000);
		await assertLiveEmptyGraphVersionAndRecordingPin(clock);
		await assertForeignSchedulerTaskSurfacesAsFault(clock);
		await assertLiveReconnectRetriesFailedSession(clock);
		await assertCliCanonicalMissingFlagsAndNonAdvancingPager(clock);
	});
});

async function assertSyncInstanceIdCapture(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instA: ReturnType<typeof asConversationId>,
	instB: ReturnType<typeof asConversationId>,
): Promise<void> {
	const mutableReq = {
		instanceId: instA,
		integration: "mut",
		deliveryKey: "k1",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
	};
	const delivering = host.deliver(mutableReq);
	await Promise.resolve();
	mutableReq.instanceId = instB;
	await delivering;
	expect((await host.snapshot(instA))?.state.marking[placeId("items")]).toStrictEqual(["a"]);
	expect((await host.snapshot(instB))?.state.marking[placeId("items")]).toBeUndefined();
	const key = scopedReceiptKey(hostIntegrationScope("mut"), "k1");
	expect((await host.harness.snapshot(DeliveryReceiptsDoc, instA, ctx))?.receipts[key]).toBeDefined();
	expect((await host.harness.snapshot(DeliveryReceiptsDoc, instB, ctx))?.receipts[key]).toBeUndefined();
}

async function assertHostSensorScopeDisjoint(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instB: ReturnType<typeof asConversationId>,
	triggerSensorEmit: ((ev: IngressEvent) => Promise<unknown>) | undefined,
): Promise<void> {
	if (triggerSensorEmit === undefined) {
		throw new Error("expected sensor emit handle");
	}
	const hostDeliv = await host.deliver({
		instanceId: instB,
		integration: '["test","one"]',
		deliveryKey: "shared-key",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
	});
	expect(hostDeliv.kind).toBe("applied");
	const sensorDeliv = await triggerSensorEmit({
		requestId: "shared-key",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
	});
	expect(sensorDeliv).toMatchObject({ kind: "applied" });
	expect((await host.snapshot(instB))?.state.marking[placeId("items")]).toStrictEqual(["a", "a"]);
}

async function assertNoCursorRewindOnRepeat(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: ReturnType<typeof asConversationId>,
	triggerSensorEmit: ((ev: IngressEvent) => Promise<unknown>) | undefined,
): Promise<void> {
	if (triggerSensorEmit === undefined) {
		throw new Error("expected sensor emit handle");
	}
	await triggerSensorEmit({
		requestId: "seq-1",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
		cursor: { key: "pos", value: 1 },
		metadata: { last: 1 },
	});
	await triggerSensorEmit({
		requestId: "seq-2",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "b" } }],
		cursor: { key: "pos", value: 2 },
		metadata: { last: 2 },
	});
	const rep = await triggerSensorEmit({
		requestId: "seq-1",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
		cursor: { key: "pos", value: 1 },
		metadata: { last: 1 },
	});
	expect(rep).toMatchObject({ kind: "repeated" });
	const integration = sensorIntegrationScope("test", "one");
	const cursors = await host.harness.snapshot(SensorCursorsDoc, instanceId, ctx);
	expect(cursors?.cursors[scopedCursorKey(integration, "pos")]).toBe(2);
	expect(cursors?.cursors[scopedMetadataKey(integration, "last")]).toBe(2);
	await expect(
		commitScopedDelivery(
			host.harness,
			instanceId,
			{ conversationId: instanceId, deliverInTx: () => Promise.reject(new Error("should not fire")) },
			{
				integration,
				deliveryKey: "seq-1",
				events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
				metadata: { last: 999 },
			},
			ctx,
		),
	).rejects.toThrow("conflicting delivery payload or order");
}

async function assertPostCommitCancelKeepsSensors(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("pcc"),
			ingressRegistry: createDefaultIngressRegistry().register(
				defineIngress({
					kind: "test.pcc",
					configSchema: obj({ source: str() }),
					start: () => ({ stop: () => Promise.resolve() }),
				}),
			),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "pcc",
			pnetSource: itemSourcePnet,
			bindings: {},
			ingress: [{ id: "s1", kind: "test.pcc", source: "in_item", config: {} }],
		});
		const ac = new AbortController();
		let commits = 0;
		const obs = host.harness.observeCommits({
			advance: () => {
				commits += 1;
				// Commit 1 creates conversation; commit 2 records starting catalog entry; commit 3 commits atomic init + initialized=true.
				if (commits === 3) {
					ac.abort(new Error("cancel-on-init-commit"));
				}
			},
			end: () => undefined,
		});
		try {
			await expect(host.start({ workflowId: "pcc" }, withAbortSignal(ac.signal, ctx))).rejects.toThrow(
				"cancel-on-init-commit",
			);
		} finally {
			obs.detach();
		}
		expect(await host.listInstances({}, ctx)).toHaveLength(1);
		expect(host.activeIngressCount()).toBe(1);
	} finally {
		await host.close(ctx);
	}
}

async function waitUntilTrue(check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 60; i += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((r) => {
			setTimeout(r, 5);
		});
	}
}

async function assertFailedArchiveNoFsReemit(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const midAbort = new AbortController();
	let stopWatchCalls = 0;
	let armOnStop = false;
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("fs-arch"),
			watchDirectory: () => () => {
				stopWatchCalls += 1;
				if (armOnStop) {
					armOnStop = false;
					midAbort.abort(new Error("archive-aborted-after-stop"));
				}
			},
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "fs-wf",
			pnetSource: unitWatchPnet,
			bindings: {},
			ingress: [
				{
					id: "w1",
					kind: "fs.watch",
					source: "fs_tick",
					config: { directory: "/tmp/unused", emitInitial: true, tokenMode: "unit" },
				},
			],
		});
		const inst = await host.start({ workflowId: "fs-wf" });
		await waitUntilTrue(
			async () => ((await host.snapshot(inst.instanceId))?.state.marking[placeId("ticks")]?.length ?? 0) >= 1,
		);
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("ticks")]).toStrictEqual([null]);

		// Pre-aborted archive never even stops sensors.
		const aborted = new AbortController();
		aborted.abort(new Error("cancel-archive"));
		await expect(host.archive(inst.instanceId, withAbortSignal(aborted.signal, ctx))).rejects.toThrow(
			"cancel-archive",
		);

		// Failure AFTER stopForInstance restores fs.watch with restoring=true and does NOT emit a second initial event.
		armOnStop = true;
		await expect(host.archive(inst.instanceId, withAbortSignal(midAbort.signal, ctx))).rejects.toThrow(
			"archive-aborted-after-stop",
		);
		expect(stopWatchCalls).toBe(1);
		await new Promise<void>((r) => {
			setTimeout(r, 20);
		});
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("ticks")]).toStrictEqual([null]);
		expect(host.activeIngressCount()).toBe(1);
	} finally {
		await host.close(ctx);
	}
}

async function assertStartingHiddenFromLiveAndRevisions(
	sqlitePath: string,
	clock: ReturnType<typeof createTestClock>,
	scope: ReturnType<typeof currentTestScope>,
): Promise<void> {
	let release: (() => void) | undefined;
	let notify: (() => void) | undefined;
	const entered = new Promise<void>((r) => {
		notify = r;
	});
	const slow = defineIngress({
		kind: "test.hide-start",
		configSchema: obj({ source: str() }),
		start: async () => {
			notify?.();
			await new Promise<void>((r) => {
				release = r;
			});
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{
			sqlitePath,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("hide"),
			ingressRegistry: createDefaultIngressRegistry().register(slow),
		},
		ctx,
		scope,
	);
	try {
		await host.deploy({
			workflowId: "hide",
			pnetSource: itemSourcePnet,
			bindings: {},
			ingress: [{ id: "h1", kind: "test.hide-start", source: "in_item", config: {} }],
		});
		const starting = host.start({ workflowId: "hide" });
		await entered;
		const startingId = await requireStartingId(host);
		await assertHiddenUntilReleased(host, startingId, starting, () => {
			release?.();
		});
	} finally {
		release?.();
		await host.close(ctx);
	}
}

async function requireStartingId(
	host: Awaited<ReturnType<typeof openTestHost>>,
): Promise<ReturnType<typeof asConversationId>> {
	const rawCat = await host.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, ctx);
	const startingId = Object.values(rawCat?.instances ?? {})[0]?.instanceId;
	if (startingId === undefined) {
		throw new Error("missing starting catalog entry");
	}
	return startingId;
}

async function assertHiddenUntilReleased(
	host: Awaited<ReturnType<typeof openTestHost>>,
	startingId: ReturnType<typeof asConversationId>,
	starting: Promise<unknown>,
	release: () => void,
): Promise<void> {
	const liveMsgs: LiveMessage[] = [];
	const unsub = host.liveFrames(startingId, (m) => liveMsgs.push(m));
	unsub();
	expect(liveMsgs[0]?.type).toBe("failed");
	await expect(host.listRevisions(startingId, {}, ctx)).rejects.toThrow("still starting");
	// Concurrent archive waits behind startup lock (never archives half-started instance with leaked sensors).
	const archPromise = host.archive(startingId, ctx).catch((err: unknown) => err);
	release();
	await starting;
	const archOutcome = await archPromise;
	if (archOutcome instanceof Error) {
		expect(archOutcome.message).toMatch(/while scheduling is scheduled|cannot archive active instance/);
		await host.waitUntilQuiescent(ctx);
		expect((await host.archive(startingId, ctx)).archivedAt).toBe(20_000);
	} else {
		expect(archOutcome).toMatchObject({ archivedAt: 20_000 });
	}
	expect(host.activeIngressCount()).toBe(0);
}

async function assertBadGitCursorRejected(clock: ReturnType<typeof createTestClock>, bad: JsonValue): Promise<void> {
	const errors: unknown[] = [];
	const emitted: IngressEvent[] = [];
	const handle = await gitLocalIngress.start(
		{ repoPath: "/tmp/bad", repoId: "bad", pollIntervalMs: 100 },
		(e) => {
			emitted.push(e);
			return Promise.resolve(applied());
		},
		{
			clock,
			setTimer: clock.setTimer,
			bootId: "bad",
			runCommand: () => Promise.resolve({ exitCode: 0, stdout: "sha\n", stderr: "" }),
			readCursor: () => Promise.resolve(bad),
			onError: (err) => errors.push(err),
		},
	);
	await flush();
	expect(emitted).toHaveLength(0);
	expect(errors.some((e) => e instanceof Error && e.message.includes("malformed"))).toBe(true);
	await handle.stop();
}

async function assertLiveEmptyGraphVersionAndRecordingPin(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("gv-live") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "gv", pnetSource: itemSourcePnet, bindings: {} });
		const inst = await host.start({ workflowId: "gv" });
		await host.harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, inst.instanceId);
			draft.graphVersion = "";
		}, ctx);
		await expect(host.snapshot(inst.instanceId)).rejects.toThrow("missing graphVersion");
		await expect(
			host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "k1",
				events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
			}),
		).rejects.toThrow("missing graphVersion");
	} finally {
		await host.close(ctx);
	}

	const netRes = readNet(itemSourcePnet);
	if (!netRes.ok) {
		throw new Error("bad net");
	}
	const snapBase = {
		net: "item_src",
		initialized: true,
		marking: {},
		enabled: { kind: "ok" as const, elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: 0, paused: false },
		lastChange: null,
	};
	expect(() =>
		recordingFromSnapshots({
			net: netRes.value.net,
			title: "t",
			source: itemSourcePnet,
			snapshots: [
				{ seq: 1, snapshot: { ...snapBase, graphVersion: "v1" } },
				{ seq: 2, snapshot: { ...snapBase, graphVersion: "v2" } },
			],
		}),
	).toThrow("does not match expected");
}

async function assertForeignSchedulerTaskSurfacesAsFault(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("for") },
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "human",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		});
		await host.deploy({ workflowId: "pure", pnetSource: pureOrderPnet, bindings: {} });
		const humanInst = await host.start({
			workflowId: "human",
			initialTokens: { [placeId("pending")]: ["ord-1"] },
		});
		await host.waitUntilQuiescent(ctx);
		const liveHumanTask = (await host.harness.inspect(ctx)).tasks.find(
			(t) => t.record.conversationId === humanInst.instanceId,
		);
		if (liveHumanTask === undefined) {
			throw new Error("expected live human task");
		}
		const pureInst = await host.start({ workflowId: "pure" });
		await host.waitUntilQuiescent(ctx);

		// Point pureInst's schedulerDoc at humanInst's live task, then deliver a new item.
		await host.harness.commit(async (tx) => {
			const sched = await tx.doc(schedulerDoc, pureInst.instanceId);
			sched.taskId = liveHumanTask.record.id;
		}, ctx);
		await host.deliver({
			instanceId: pureInst.instanceId,
			deliveryKey: "d1",
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "b" } }],
		});
		const faults = (await host.inbox(ctx)).schedulingFaults;
		expect(faults).toHaveLength(1);
		expect(faults[0]?.status).toMatchObject({
			status: "faulted",
			taskId: liveHumanTask.record.id,
			reason: "invalid_scheduler_reference",
		});

		// Fenced retry replaces scheduler reference WITHOUT modifying the foreign human task.
		await host.retryScheduling({ instanceId: pureInst.instanceId, expectedTaskId: liveHumanTask.record.id });
		await host.waitUntilQuiescent(ctx);
		expect((await host.snapshot(pureInst.instanceId))?.state.marking[placeId("done")]).toStrictEqual(["a", "b"]);
		expect((await host.inbox(ctx)).pendingOps).toHaveLength(1);
	} finally {
		await host.close(ctx);
	}
}

async function assertLiveReconnectRetriesFailedSession(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const netRes = readNet(itemSourcePnet);
	if (!netRes.ok) {
		throw new Error("bad net");
	}
	let reads = 0;
	const manager = createLiveFrameManager({
		setTimer: clock.setTimer,
		idleMs: 30_000,
		resolveTarget: () => ({
			net: netRes.value.net,
			instance: "1",
			title: "t",
			source: itemSourcePnet,
			graphVersion: "v1",
			read: () => {
				reads += 1;
				if (reads === 1) {
					return Promise.reject(new Error("transient-read-fail"));
				}
				return Promise.resolve({
					seq: 1,
					snapshot: {
						net: "item_src",
						graphVersion: "v1",
						initialized: true,
						marking: {},
						enabled: { kind: "ok", elements: [] },
						activeFirings: {},
						budget: { ceiling: 10, used: 0, paused: false },
						lastChange: { kind: "init", at: 1, started: [], completed: [] },
					},
				});
			},
			subscribe: () => () => undefined,
		}),
	});
	const seen1: LiveMessage[] = [];
	const unsub1 = manager.subscribe("1", (m) => seen1.push(m));
	await flush();
	expect(seen1.at(-1)?.type).toBe("failed");
	unsub1();

	const seen2: LiveMessage[] = [];
	const unsub2 = manager.subscribe("1", (m) => seen2.push(m));
	await flush();
	expect(reads).toBe(2);
	expect(seen2.at(-1)?.type).toBe("recording");
	unsub2();
	manager.stopAll();
}

async function assertCliCanonicalMissingFlagsAndNonAdvancingPager(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const env = createTestCliEnv("/tmp", {}, clock);
	const noSource = await runCli(["emit", "1", "--value", '"a"'], env);
	expect(noSource.exitCode).toBe(1);
	expect(noSource.stderr).toContain("--source");
	const noValue = await runCli(["emit", "1", "--source", "in_item"], env);
	expect(noValue.exitCode).toBe(1);
	expect(noValue.stderr).toContain("--value");

	// Non-advancing readSince pager fails cleanly instead of looping.
	const netRes = readNet(itemSourcePnet);
	if (!netRes.ok) {
		throw new Error("bad net");
	}
	const snap = {
		net: "item_src",
		graphVersion: "v1",
		initialized: true,
		marking: {},
		enabled: { kind: "ok" as const, elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: 0, paused: false },
		lastChange: { kind: "init" as const, at: 1, started: [], completed: [] },
	};
	let calls = 0;
	const messages: LiveMessage[] = [];
	const follower = followInstance({
		net: netRes.value.net,
		instance: "1",
		title: "t",
		source: itemSourcePnet,
		graphVersion: "v1",
		read: () => Promise.resolve({ seq: 1, snapshot: snap }),
		readSince: () => {
			calls += 1;
			return Promise.resolve([
				{ seq: 2, snapshot: snap },
				{ seq: 1, snapshot: snap },
			]);
		},
		subscribe: () => () => undefined,
		emit: (m) => messages.push(m),
		report: () => undefined,
	});
	await flush();
	expect(calls).toBe(1);
	expect(messages.at(-1)).toMatchObject({ type: "failed" });
	follower.stop();
}
