import { withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { followInstance, frameFromSnapshot } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import type { IngressEvent, ScopedDeliveryResult } from "../src/index.ts";
import {
	commitScopedDelivery,
	createDefaultIngressRegistry,
	createLiveFrameManager,
	defineIngress,
	gitLocalIngress,
	scopedCursorKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, openTestHost, pureOrderPnet } from "./helpers.ts";

const colorSourcePnet = `
net color_src

colour Color = "green" | "red"
place (colors): Color

handler [in_color]
  variant ok(c: Color): -c-> (colors)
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

async function waitUntil(check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 60; i += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((r) => {
			setTimeout(r, 5);
		});
	}
}

describe("scheduling and ingress recovery", () => {
	test("post-commit cancel keeps real fs.watch delivering initial + later changes; recurring content never rewinds cursor", async () => {
		const clock = createTestClock(10_000);
		await assertFsWatchDeliversAfterPostCommitCancel(clock);
		await assertRecurringContentNeverRewindsCursor(clock);
	});

	test("scheduler ignores mismatched generation, keeps unexpectedly completed fault, and guards firing ID exhaustion", async () => {
		const clock = createTestClock(20_000);
		await assertMismatchedGenerationAndCompletedFault(clock);
		await assertFiringIdExhaustionRejected(clock);
	});

	test("Git baseline write recovery, detached decide/deploy/start inputs, and cross-instance delivery guard", async () => {
		const clock = createTestClock(30_000);
		await assertGitUncertainBaselineWriteEmitsFirstChange(clock);
		await assertDetachedDecideDeployStartAndCrossInstanceGuard(clock);
	});

	test("reused healthy live session refreshes missed revisions; follower pins implicit graphVersion and frameFromSnapshot rejects empty version", async () => {
		const clock = createTestClock(40_000);
		await assertHealthyReconnectRefreshesStaleSession(clock);
		await assertImplicitGraphVersionPinAndEmptyReject();
	});
});

async function assertFsWatchDeliversAfterPostCommitCancel(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let fireChange: ((name: string | null) => void) | undefined;
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r3-fs"),
			watchDirectory: (_dir, onChange) => {
				fireChange = onChange;
				return () => undefined;
			},
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "fs-pcc",
			pnetSource: unitWatchPnet,
			bindings: {},
			ingress: [
				{
					id: "w1",
					kind: "fs.watch",
					source: "fs_tick",
					config: { directory: "/tmp/pcc", emitInitial: true, tokenMode: "unit", settleMs: 0 },
				},
			],
		});
		const ac = new AbortController();
		let commits = 0;
		const obs = host.harness.observeCommits({
			advance: () => {
				commits += 1;
				if (commits === 3) {
					ac.abort(new Error("cancel-on-init-commit"));
				}
			},
			end: () => undefined,
		});
		try {
			await expect(host.start({ workflowId: "fs-pcc" }, withAbortSignal(ac.signal, ctx))).rejects.toThrow(
				"cancel-on-init-commit",
			);
		} finally {
			obs.detach();
		}
		const instId = (await host.listInstances({}, ctx))[0]?.instanceId;
		if (instId === undefined) {
			throw new Error("expected committed instance");
		}
		await assertTicksCount(host, instId, [null]);
		fireChange?.("updated.md");
		clock.advance(1);
		await assertTicksCount(host, instId, [null, null]);
	} finally {
		await host.close(ctx);
	}
}

async function assertRecurringContentNeverRewindsCursor(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let emitRef: ((ev: IngressEvent) => Promise<unknown>) | undefined;
	let writeRef: ((key: string, val: JsonValue) => Promise<void>) | undefined;
	const sensor = defineIngress({
		kind: "test.rec",
		configSchema: obj({ source: str() }),
		start: (_cfg, emit, env) => {
			emitRef = emit;
			writeRef = env.writeCursor;
			return { stop: () => Promise.resolve() };
		},
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r3-rec"),
			ingressRegistry: createDefaultIngressRegistry().register(sensor),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "rec",
			pnetSource: colorSourcePnet,
			bindings: {},
			ingress: [{ id: "c1", kind: "test.rec", source: "in_color", config: {} }],
		});
		const inst = await host.start({ workflowId: "rec" });
		if (emitRef === undefined || writeRef === undefined) {
			throw new Error("expected sensor callbacks");
		}
		await emitRef({
			requestId: "g1",
			events: [{ transition: transitionId("in_color"), result: { variant: "ok", value: "green" } }],
			contentKey: "green",
			cursor: { key: "pos", value: { seq: 1 } },
		});
		await emitRef({
			requestId: "r2",
			events: [{ transition: transitionId("in_color"), result: { variant: "ok", value: "red" } }],
			contentKey: "red",
			cursor: { key: "pos", value: { seq: 2 } },
		});
		await writeRef("pos", { seq: 2, pending: "green" });
		const repeat = await emitRef({
			requestId: "g1",
			events: [{ transition: transitionId("in_color"), result: { variant: "ok", value: "green" } }],
			contentKey: "green",
			cursor: { key: "pos", value: { seq: 1 } },
		});
		expect(repeat).toMatchObject({ kind: "repeated" });
		const key = scopedCursorKey(sensorIntegrationScope("test.rec", "c1"), "pos");
		const cursors = await host.harness.snapshot(SensorCursorsDoc, inst.instanceId, ctx);
		expect(cursors?.cursors[key]).toStrictEqual({ seq: 2, pending: "green" });
	} finally {
		await host.close(ctx);
	}
}

async function assertMismatchedGenerationAndCompletedFault(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r3-gen") },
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
		const snap0 = await host.snapshot(inst.instanceId);
		expect(snap0?.pendingOps).toHaveLength(1);

		// Restoring a completed scheduler taskId into schedulerDoc stays faulted even after new arrivals.
		await host.deploy({ workflowId: "pure", pnetSource: pureOrderPnet, bindings: {} });
		const pure = await host.start({ workflowId: "pure" });
		const initialSched = await host.harness.snapshot(schedulerDoc, pure.instanceId, ctx);
		await host.waitUntilQuiescent(ctx);
		if (initialSched?.taskId == null) {
			throw new Error("expected initial scheduler taskId");
		}
		const completedTaskId = initialSched.taskId;
		await host.harness.commit(async (tx) => {
			const s = await tx.doc(schedulerDoc, pure.instanceId);
			s.taskId = completedTaskId;
		}, ctx);
		await host.deliver({
			instanceId: pure.instanceId,
			deliveryKey: "after-completed",
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "b" } }],
		});
		await host.waitUntilQuiescent(ctx);
		const faults = (await host.inbox(ctx)).schedulingFaults;
		expect(faults.some((f) => f.instanceId === pure.instanceId && f.status.status === "faulted")).toBe(true);
		expect((await host.snapshot(pure.instanceId))?.state.marking[placeId("ready")]).toStrictEqual(["b"]);
	} finally {
		await host.close(ctx);
	}
}

async function assertFiringIdExhaustionRejected(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r3-fid") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "c", pnetSource: colorSourcePnet, bindings: {}, startLimit: 1 });
		const inst = await host.start({ workflowId: "c" });
		await host.raiseStartLimit({ instanceId: inst.instanceId, ceiling: 2 });
		await host.harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, inst.instanceId);
			draft.nextFiringId = Number.MAX_SAFE_INTEGER;
			draft.sourceFirings = Number.MAX_SAFE_INTEGER;
		}, ctx);
		await expect(
			host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "exhausted",
				events: [{ transition: transitionId("in_color"), result: { variant: "ok", value: "green" } }],
			}),
		).rejects.toThrow("firing id counter exhausted");
	} finally {
		await host.close(ctx);
	}
}

async function assertGitUncertainBaselineWriteEmitsFirstChange(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	let stored: JsonValue | undefined;
	let head = "first";
	let failOnceAfterSave = true;
	const emitted: IngressEvent[] = [];
	const handle = await gitLocalIngress.start(
		{ repoPath: "/tmp/base", repoId: "base", emitInitial: false, pollIntervalMs: 100 },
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
			bootId: "b-unc",
			runCommand: () => Promise.resolve({ exitCode: 0, stdout: `${head}\n`, stderr: "" }),
			readCursor: () => Promise.resolve(stored),
			writeCursor: (_k, val) => {
				stored = val;
				if (failOnceAfterSave) {
					failOnceAfterSave = false;
					return Promise.reject(new Error("baseline-ack-lost"));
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
	expect(emitted.map((e) => e.contentKey)).toStrictEqual([{ seq: 1, sha: "second", base: "first" }]);
	await handle.stop();
}

async function assertDetachedDecideDeployStartAndCrossInstanceGuard(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r3-det") },
		ctx,
	);
	try {
		// Mutating deploy input synchronously after calling deploy() cannot persist broken source.
		const deployReq = {
			workflowId: "gate",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		};
		const deploying = host.deploy(deployReq);
		deployReq.pnetSource = "broken";
		const deployed = await deploying;
		expect(deployed.created).toBe(true);

		// Mutating start initialTokens array synchronously cannot sneak extra tokens in.
		const tokens = ["ord-1"];
		const starting = host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: tokens } });
		tokens.push("ord-2");
		const inst = await starting;
		await host.waitUntilQuiescent(ctx);
		expect((await host.inbox(ctx)).pendingOps).toHaveLength(1);
		const opId = (await host.inbox(ctx)).pendingOps[0]?.operationId ?? "";

		// Mutating decision synchronously after calling decide() preserves original variant "hold".
		const decision = { variant: "hold" };
		const deciding = host.decide({ instanceId: inst.instanceId, operationId: opId, decision });
		decision.variant = "publish";
		await deciding;
		await host.waitUntilQuiescent(ctx);
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("held")]).toStrictEqual(["ord-1"]);
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("published")]).toBeUndefined();

		await assertCrossInstanceDeliveryRejected(host, inst.instanceId, clock);
	} finally {
		await host.close(ctx);
	}
}

async function assertTicksCount(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instId: Parameters<Awaited<ReturnType<typeof openTestHost>>["snapshot"]>[0],
	expected: readonly null[],
): Promise<void> {
	await waitUntil(
		async () => ((await host.snapshot(instId))?.state.marking[placeId("ticks")]?.length ?? 0) >= expected.length,
	);
	expect((await host.snapshot(instId))?.state.marking[placeId("ticks")]).toStrictEqual(expected);
}

async function assertCrossInstanceDeliveryRejected(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instId: Parameters<Awaited<ReturnType<typeof openTestHost>>["snapshot"]>[0],
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	const inst2 = await host.start({ workflowId: "gate" });
	const parsed = readNet(colorSourcePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const rt = createRuntime({
		name: "c",
		graphVersion: "v1",
		nonce: "n",
		net: parsed.value.net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const handle2 = rt.instance(host.harness, inst2.instanceId);
	await expect(
		commitScopedDelivery(
			host.harness,
			instId,
			handle2,
			{
				integration: "ext",
				deliveryKey: "cross",
				events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-1" } }],
			},
			ctx,
		),
	).rejects.toThrow("does not match instance conversation");
}

async function assertHealthyReconnectRefreshesStaleSession(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const parsed = readNet(colorSourcePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const snap = (
		seq: number,
	): { readonly seq: number; readonly snapshot: Parameters<typeof frameFromSnapshot>[0] } => ({
		seq,
		snapshot: {
			net: "color_src",
			graphVersion: "v1",
			initialized: true,
			marking: {},
			enabled: { kind: "ok" as const, elements: [] },
			activeFirings: {},
			budget: { ceiling: 10, used: 0, paused: false },
			lastChange: { kind: "init" as const, at: seq, started: [], completed: [] },
		},
	});
	let available = [snap(4)];
	const manager = createLiveFrameManager({
		setTimer: clock.setTimer,
		idleMs: 30_000,
		resolveTarget: () => ({
			net: parsed.value.net,
			instance: "1",
			title: "t",
			source: colorSourcePnet,
			graphVersion: "v1",
			read: () => Promise.resolve(available.at(-1) ?? snap(4)),
			readSince: (afterSeq) => Promise.resolve(available.filter((r) => r.seq > (afterSeq ?? 0))),
			subscribe: () => () => undefined,
		}),
	});
	const seen1: LiveMessage[] = [];
	const unsub1 = manager.subscribe("1", (m) => seen1.push(m));
	await flush();
	unsub1();

	// Advance backing revisions without notifying subscriber, then reconnect before idle teardown.
	available = [snap(4), snap(9)];
	const seen2: LiveMessage[] = [];
	const unsub2 = manager.subscribe("1", (m) => seen2.push(m));
	await flush();
	const seqs = seen2.flatMap((m) =>
		m.type === "recording"
			? m.recording.frames.map((f) => f.seq)
			: m.type === "frames"
				? m.frames.map((f) => f.seq)
				: [],
	);
	expect(seqs).toContain(9);
	unsub2();
	manager.stopAll();
}

async function assertImplicitGraphVersionPinAndEmptyReject(): Promise<void> {
	const parsed = readNet(colorSourcePnet);
	if (!parsed.ok) {
		throw new Error("bad net");
	}
	const makeSnap = (graphVersion: string): Parameters<typeof frameFromSnapshot>[0] => ({
		net: "color_src",
		graphVersion,
		initialized: true,
		marking: {},
		enabled: { kind: "ok" as const, elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: 0, paused: false },
		lastChange: { kind: "init" as const, at: 1, started: [], completed: [] },
	});
	expect(() => frameFromSnapshot(makeSnap(""), 1)).toThrow("missing graphVersion");

	const pages = [[{ seq: 4, snapshot: makeSnap("first") }], [{ seq: 5, snapshot: makeSnap("second") }]];
	let pageIdx = 0;
	const msgs: LiveMessage[] = [];
	const follower = followInstance({
		net: parsed.value.net,
		instance: "1",
		title: "t",
		source: colorSourcePnet,
		read: () => Promise.resolve({ seq: 4, snapshot: makeSnap("first") }),
		readSince: () => {
			const page = pages[pageIdx] ?? [];
			pageIdx += 1;
			return Promise.resolve(page);
		},
		subscribe: () => () => undefined,
		emit: (m) => msgs.push(m),
		report: () => undefined,
	});
	await flush();
	expect(msgs.at(-1)).toMatchObject({ type: "failed" });
	follower.stop();
}
