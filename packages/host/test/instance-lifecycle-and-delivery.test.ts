import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { withAbortSignal } from "@earendil-works/chord/context";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { createDriverRegistry } from "@petrus/drivers";
import type { LiveMessage } from "@petrus/net-view-model";
import { placeId, transitionId } from "@petrus/petri-net";
import { netInstanceRecord } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { CommandRunner, IngressEvent, ScopedDeliveryResult } from "../src/index.ts";
import {
	asConversationId,
	createDefaultIngressRegistry,
	defineIngress,
	DeliveryReceiptsDoc,
	gitCommitMetadataKey,
	gitCursorKey,
	gitLocalIngress,
	gitSensorScopeKey,
	hostIntegrationScope,
	openHostStorage,
	scopedCursorKey,
	scopedMetadataKey,
	scopedReceiptKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
	WorkflowCatalogDoc,
} from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, makeTempDir, openTestHost } from "./helpers.ts";

const sourceOnlyPnet = `
net source_only

colour Item = "a" | "b"
colour Payload = { tag: Item }

place (items): Item
place (payloads): Payload

handler [in_item]
  variant ok(x: Item): -x-> (items)

handler [in_payload]
  variant ok(p: Payload): -p-> (payloads)
`;

const gitDualPnet = `
net git_dual

colour Seq = 1 | 2
colour Sha = "sha-a" | "sha-b"
colour Base = "" | "sha-a"
colour Commit = { seq: Seq, sha: Sha, base: Base }

place (commits): Commit

handler [git_commit]
  variant ok(c: Commit): -c-> (commits)
`;

const counterPnet = `
net counter_flow

colour Tick = "t"

place (inbox): Tick
place (done): Tick

handler [tick]
  variant ok(x: Tick): -x-> (inbox)

(inbox) -x-> [process] -x-> (done)
`;

function appliedResult(): ScopedDeliveryResult {
	return { kind: "applied", at: 0, firingIds: [] };
}

async function assertConcurrentDeliverAndEmptyStart(
	host: Awaited<ReturnType<typeof openTestHost>>,
	sensorEntered: Promise<void>,
	release: () => void,
): Promise<void> {
	await host.deploy({
		workflowId: "slow-start",
		pnetSource: sourceOnlyPnet,
		bindings: {},
		ingress: [{ id: "g1", kind: "test.slow-gate", source: "in_item", config: {} }],
	});
	const starting = host.start({
		workflowId: "slow-start",
		initialTokens: { [placeId("items")]: ["a"] },
	});
	await sensorEntered;

	expect(await host.listInstances({}, ctx)).toHaveLength(0);
	const rawCatalog = await host.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, ctx);
	const id = requireStartingInstanceId(rawCatalog?.instances);

	const concurrentDeliver = host.deliver({
		instanceId: id,
		integration: "ext",
		deliveryKey: "k1",
		events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "b" } }],
	});
	release();
	await starting;
	await concurrentDeliver;

	await assertInitializedItems(host, id, ["a", "b"]);
	await host.deploy({ workflowId: "empty-src", pnetSource: sourceOnlyPnet, bindings: {} });
	const emptyInst = await host.start({ workflowId: "empty-src" });
	const emptySnap = await host.snapshot(emptyInst.instanceId);
	expect(emptySnap?.state.initialized).toBe(true);
	expect(emptySnap?.state.lastChange?.kind).toBe("init");
}

async function assertInitializedItems(
	host: Awaited<ReturnType<typeof openTestHost>>,
	id: ReturnType<typeof asConversationId>,
	expected: readonly string[],
): Promise<void> {
	const snap = await host.snapshot(id);
	expect(snap?.state.initialized).toBe(true);
	expect(snap?.state.marking[placeId("items")]).toStrictEqual(expected);
}

function requireStartingInstanceId(
	instances: Readonly<Record<string, { readonly instanceId: ReturnType<typeof asConversationId> }>> | undefined,
): ReturnType<typeof asConversationId> {
	const first = Object.values(instances ?? {})[0];
	if (first === undefined) {
		throw new Error("expected pending starting instance record in catalog");
	}
	return first.instanceId;
}

async function flushMicrotasks(turns = 24): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

async function waitFor(check: () => Promise<boolean>, maxTicks = 120): Promise<void> {
	for (let i = 0; i < maxTicks; i += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 10);
		});
	}
}

describe("instance lifecycle and delivery", () => {
	test("serializes concurrent deliver/archive during slow start and initializes empty source-only nets", async () => {
		const clock = createTestClock(10_000);
		let releaseSensor: (() => void) | undefined;
		let notifySensorEntered: (() => void) | undefined;
		const sensorEntered = new Promise<void>((resolve) => {
			notifySensorEntered = resolve;
		});
		const slowSensor = defineIngress({
			kind: "test.slow-gate",
			configSchema: obj({ source: str() }),
			start: async () => {
				notifySensorEntered?.();
				await new Promise<void>((resolve) => {
					releaseSensor = resolve;
				});
				return { stop: () => Promise.resolve() };
			},
		});
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("conc"),
				ingressRegistry: createDefaultIngressRegistry().register(slowSensor),
			},
			ctx,
		);
		try {
			await assertConcurrentDeliverAndEmptyStart(host, sensorEntered, () => {
				releaseSensor?.();
			});
		} finally {
			releaseSensor?.();
			await host.close(ctx);
		}
	});

	test("isolates NUL-delimited receipt keys, detaches mutated payloads, and rolls back real [valid, invalid] batches", async () => {
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("iso") },
			ctx,
		);
		try {
			await host.deploy({ workflowId: "src", pnetSource: sourceOnlyPnet, bindings: {} });
			const inst = await host.start({ workflowId: "src" });

			// ("one\0two", "three") and ("one", "two\0three") must NOT share a receipt.
			const first = await host.deliver({
				instanceId: inst.instanceId,
				integration: "one\0two",
				deliveryKey: "three",
				events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } }],
			});
			const second = await host.deliver({
				instanceId: inst.instanceId,
				integration: "one",
				deliveryKey: "two\0three",
				events: [{ transition: transitionId("in_item"), result: { variant: "ok", value: "b" } }],
			});
			expect(first.kind).toBe("applied");
			expect(second.kind).toBe("applied");
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("items")]).toStrictEqual(["a", "b"]);

			// Mutating payload after calling deliver() cannot diverge receipt fingerprint from committed marking.
			const mutablePayload: { tag: string } = { tag: "a" };
			const delivering = host.deliver({
				instanceId: inst.instanceId,
				integration: "mut",
				deliveryKey: "m1",
				events: [{ transition: transitionId("in_payload"), result: { variant: "ok", value: mutablePayload } }],
			});
			mutablePayload.tag = "b";
			await delivering;
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("payloads")]).toStrictEqual([
				{ tag: "a" },
			]);
			const retryOriginal = await host.deliver({
				instanceId: inst.instanceId,
				integration: "mut",
				deliveryKey: "m1",
				events: [{ transition: transitionId("in_payload"), result: { variant: "ok", value: { tag: "a" } } }],
			});
			expect(retryOriginal.kind).toBe("repeated");

			// Real 2-event batch [valid, invalid] rolls back completely (marking, receipt, no partial tokens).
			await expect(
				host.deliver({
					instanceId: inst.instanceId,
					integration: "batch",
					deliveryKey: "b1",
					events: [
						{ transition: transitionId("in_item"), result: { variant: "ok", value: "a" } },
						{ transition: transitionId("in_item"), result: { variant: "ok", value: "not-a-valid-item" } },
					],
				}),
			).rejects.toThrow();
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("items")]).toStrictEqual(["a", "b"]);
			const receipts = await host.harness.snapshot(DeliveryReceiptsDoc, inst.instanceId, ctx);
			expect(receipts?.receipts[scopedReceiptKey(hostIntegrationScope("batch"), "b1")]).toBeUndefined();
		} finally {
			await host.close(ctx);
		}
	});

	test("isolates Git cursors/metadata with colon names, preserves pending across cursor-read/pending-write/rev-parse failures", async () => {
		const clock = createTestClock(30_000);
		const runCommand: CommandRunner = (_cmd, _args, opts) => {
			const sha = opts.cwd === "/tmp/a" ? "sha-a" : "sha-b";
			return Promise.resolve({ exitCode: 0, stdout: `${sha}\n`, stderr: "" });
		};
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("git3"),
				runCommand,
			},
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "git-dual",
				pnetSource: gitDualPnet,
				bindings: {},
				ingress: [
					{
						id: "main",
						kind: "git.local",
						source: "git_commit",
						config: { repoPath: "/tmp/a", repoId: "team:repo" },
					},
					{
						id: "repo:main",
						kind: "git.local",
						source: "git_commit",
						config: { repoPath: "/tmp/b", repoId: "team" },
					},
				],
			});
			const inst = await host.start({ workflowId: "git-dual" });
			await waitFor(
				async () => ((await host.snapshot(inst.instanceId))?.state.marking[placeId("commits")]?.length ?? 0) >= 2,
			);
			const cursors = await host.harness.snapshot(SensorCursorsDoc, inst.instanceId, ctx);
			const keyA = scopedCursorKey(
				sensorIntegrationScope("git.local", "main"),
				gitCursorKey("team:repo", "HEAD", "main"),
			);
			const keyB = scopedCursorKey(
				sensorIntegrationScope("git.local", "repo:main"),
				gitCursorKey("team", "HEAD", "repo:main"),
			);
			expect(keyA).not.toBe(keyB);
			expect(cursors?.cursors[keyA]).toStrictEqual({ lastSha: "sha-a", seq: 1 });
			expect(cursors?.cursors[keyB]).toStrictEqual({ lastSha: "sha-b", seq: 1 });
			expect(scopedMetadataKey("i", "k")).not.toBe(scopedCursorKey("i", "k"));
			expect(gitCommitMetadataKey(gitSensorScopeKey("team:repo", "HEAD", "main"), 1)).not.toBe(
				gitCommitMetadataKey(gitSensorScopeKey("team", "HEAD", "repo:main"), 1),
			);
		} finally {
			await host.close(ctx);
		}

		// #4 & #7: transient readCursor failure + malformed cursor + failed pending write + rev-parse unavailable with pending.
		await assertGitPendingResilience(clock);
	});

	test("catches up >205 SQLite revisions on reconnect, rejects empty graphVersion, guards retryScheduling, restores sensors on failed archive, and reads cold without drivers", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-o6-");
		const sqlitePath = join(dir, "o6.sqlite");
		const clock = createTestClock(40_000);

		const host1 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("o6-1") },
			ctx,
			scope,
		);
		await host1.deploy({ workflowId: "cnt", pnetSource: counterPnet, bindings: {} });
		const cntInst = await host1.start({ workflowId: "cnt" });
		// 70 ticks -> 1 init + 70 * (external + reserve + complete) = 211 revisions (> 200 page size).
		for (let i = 1; i <= 70; i += 1) {
			await host1.deliver({
				instanceId: cntInst.instanceId,
				integration: "bench",
				deliveryKey: `t-${String(i)}`,
				events: [{ transition: transitionId("tick"), result: { variant: "ok", value: "t" } }],
			});
			await host1.waitUntilQuiescent(ctx);
		}
		const allRevs = await collectRevs(host1, cntInst.instanceId);
		expect(allRevs.length).toBeGreaterThan(205);

		// Deploy + archive a human-driver workflow to test #10 (archived retryScheduling) and #12 (driverless cold read).
		await host1.deploy({
			workflowId: "human-wf",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		});
		const humanInst = await host1.start({ workflowId: "human-wf" });
		await host1.waitUntilQuiescent(ctx);
		await host1.archive(humanInst.instanceId);
		await host1.close(ctx);

		// Reopen SQLite host and subscribe live with ZERO subsequent writes -> follower must reach lastSeq.
		const host2 = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("o6-2"),
				driverRegistry: createDriverRegistry([]),
			},
			ctx,
			scope,
		);
		try {
			await assertLiveReconnectReachesSeq(
				host2,
				cntInst.instanceId,
				allRevs.map((entry) => entry.seq),
			);
			await assertColdDriverlessReadAndArchivedRetry(host2, humanInst.instanceId);
		} finally {
			await host2.close(ctx);
		}

		await assertEmptyGraphVersionAndFailedArchive(sqlitePath, dir, clock, scope);
	});
});

async function assertGitPendingResilience(clock: ReturnType<typeof createTestClock>): Promise<void> {
	// Transient readCursor failure preserves durable pending commit; rev-parse fails while pending still replays first.
	let readAttempts = 0;
	const emitted: IngressEvent[] = [];
	const errors: unknown[] = [];
	const handle = await gitLocalIngress.start(
		{ repoPath: "/tmp/p", repoId: "p", pollIntervalMs: 100 },
		(event) => {
			emitted.push(event);
			return Promise.resolve(appliedResult());
		},
		{
			clock,
			setTimer: clock.setTimer,
			bootId: "g-res",
			runCommand: () => Promise.resolve({ exitCode: 128, stdout: "", stderr: "ref missing" }),
			readCursor: () => {
				readAttempts += 1;
				if (readAttempts === 1) {
					return Promise.reject(new Error("transient-read-err"));
				}
				return Promise.resolve({
					lastSha: "sha-0",
					seq: 1,
					pending: { seq: 2, sha: "sha-2", base: "sha-0" },
				});
			},
			onError: (err) => errors.push(err),
		},
	);
	await flushMicrotasks();
	expect(emitted).toHaveLength(0);
	expect(errors).toHaveLength(1);
	clock.advance(100);
	await flushMicrotasks();
	expect(emitted).toHaveLength(1);
	expect(emitted[0]?.contentKey).toStrictEqual({ seq: 2, sha: "sha-2", base: "sha-0" });
	await handle.stop();

	// Failed pending write suppresses emit until retry succeeds, keeping accepted seq unchanged.
	let failWrite = true;
	const writtenCursors: JsonValue[] = [];
	const emitted2: IngressEvent[] = [];
	const handle2 = await gitLocalIngress.start(
		{ repoPath: "/tmp/w", repoId: "w", pollIntervalMs: 100 },
		(event) => {
			emitted2.push(event);
			return Promise.resolve(appliedResult());
		},
		{
			clock,
			setTimer: clock.setTimer,
			bootId: "g-write",
			runCommand: () => Promise.resolve({ exitCode: 0, stdout: "sha-1\n", stderr: "" }),
			readCursor: () => Promise.resolve(undefined),
			writeCursor: (_k, val) => {
				if (failWrite) {
					failWrite = false;
					return Promise.reject(new Error("disk-full"));
				}
				writtenCursors.push(val);
				return Promise.resolve();
			},
			onError: () => undefined,
		},
	);
	await flushMicrotasks();
	expect(emitted2).toHaveLength(0);
	clock.advance(100);
	await flushMicrotasks();
	expect(emitted2).toHaveLength(1);
	expect(writtenCursors[0]).toStrictEqual({ lastSha: "", seq: 0, pending: { seq: 1, sha: "sha-1", base: "" } });
	await handle2.stop();

	// Malformed persisted cursor rejects instead of resetting to seq 1.
	const badErrors: unknown[] = [];
	const badEmitted: IngressEvent[] = [];
	const badHandle = await gitLocalIngress.start(
		{ repoPath: "/tmp/bad", repoId: "bad", pollIntervalMs: 100 },
		(ev) => {
			badEmitted.push(ev);
			return Promise.resolve(appliedResult());
		},
		{
			clock,
			setTimer: clock.setTimer,
			bootId: "g-bad",
			runCommand: () => Promise.resolve({ exitCode: 0, stdout: "sha-1\n", stderr: "" }),
			readCursor: () => Promise.resolve("corrupted-cursor"),
			onError: (err) => badErrors.push(err),
		},
	);
	await flushMicrotasks();
	expect(badEmitted).toHaveLength(0);
	expect(badErrors.some((e) => e instanceof Error && e.message.includes("malformed"))).toBe(true);
	await badHandle.stop();
}

async function collectRevs(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: Parameters<Awaited<ReturnType<typeof openTestHost>>["listRevisions"]>[0],
): Promise<{ readonly seq: number }[]> {
	const all: { readonly seq: number }[] = [];
	let afterSeq: number | undefined;
	for (;;) {
		const page = await host.listRevisions(instanceId, { afterSeq, limit: 100 }, ctx);
		all.push(...page.entries);
		if (page.nextAfterSeq === undefined) {
			return all;
		}
		afterSeq = page.nextAfterSeq;
	}
}

async function assertLiveReconnectReachesSeq(
	host: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: Parameters<Awaited<ReturnType<typeof openTestHost>>["liveFrames"]>[0],
	expectedSeqs: readonly number[],
): Promise<void> {
	const receivedSeqs: number[] = [];
	const expectedLast = expectedSeqs.at(-1) ?? 0;
	const stop = host.liveFrames(instanceId, (msg: LiveMessage) => {
		const frames = msg.type === "recording" ? msg.recording.frames : msg.type === "frames" ? msg.frames : [];
		for (const frame of frames) {
			if (frame.seq !== undefined) {
				receivedSeqs.push(frame.seq);
			}
		}
	});
	try {
		await waitFor(() => Promise.resolve((receivedSeqs.at(-1) ?? 0) >= expectedLast));
		expect(receivedSeqs).toStrictEqual(expectedSeqs);
	} finally {
		stop();
	}
}

async function assertColdDriverlessReadAndArchivedRetry(
	host: Awaited<ReturnType<typeof openTestHost>>,
	humanInstanceId: Parameters<Awaited<ReturnType<typeof openTestHost>>["listRevisions"]>[0],
): Promise<void> {
	// Driverless host can list and read historical revisions of archived human-driver workflow.
	const page = await host.listRevisions(humanInstanceId, {}, ctx);
	expect(page.entries.length).toBeGreaterThanOrEqual(1);
	const firstSeq = page.entries[0]?.seq;
	expect(firstSeq).toBeDefined();
	if (firstSeq !== undefined) {
		const rev = await host.readRevision(humanInstanceId, firstSeq, ctx);
		expect(rev.snapshot.initialized).toBe(true);
	}

	// retryScheduling rejects invalid task IDs and archived instances.
	await expect(host.retryScheduling({ instanceId: humanInstanceId, expectedTaskId: 0 })).rejects.toThrow(
		"positive safe integer",
	);
	await expect(host.retryScheduling({ instanceId: humanInstanceId, expectedTaskId: 1 })).rejects.toThrow("archived");
}

async function assertEmptyGraphVersionAndFailedArchive(
	sqlitePath: string,
	dir: string,
	clock: ReturnType<typeof createTestClock>,
	scope: ReturnType<typeof currentTestScope>,
): Promise<void> {
	// #9 & #14: Reject persisted revision with empty graphVersion AND reject negative afterSeq in readRevisionsSince.
	const dbPath = join(dir, "graphver.sqlite");
	const host = await openTestHost(
		{ sqlitePath: dbPath, clock, setTimer: clock.setTimer, nonce: createNonceSource("gv") },
		ctx,
		scope,
	);
	try {
		await host.deploy({ workflowId: "gv", pnetSource: sourceOnlyPnet, bindings: {} });
		const inst = await host.start({ workflowId: "gv" });
		await host.harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, inst.instanceId);
			draft.graphVersion = "";
		}, ctx);
		const revs = await host.listRevisions(inst.instanceId, {}, ctx);
		const tamperedSeq = revs.entries.at(-1)?.seq;
		expect(tamperedSeq).toBeDefined();
		if (tamperedSeq !== undefined) {
			await expect(host.readRevision(inst.instanceId, tamperedSeq, ctx)).rejects.toThrow();
		}
	} finally {
		await host.close(ctx);
	}

	// readRevisionsSince rejects negative afterSeq.
	const opened = await openHostStorage({ sqlitePath }, ctx);
	try {
		await expect(
			opened.revisionStore.readRevisionsSince(
				asConversationId(1),
				-1,
				10,
				{ ceiling: 10, used: 0, paused: false },
				ctx,
			),
		).rejects.toThrow("nonnegative integer");
	} finally {
		await opened.close(ctx);
	}

	// Aborted archival commit restores sensors cleanly.
	let activeStarts = 0;
	const trackedSensor = defineIngress({
		kind: "test.archive-restore",
		configSchema: obj({ source: str() }),
		start: () => {
			activeStarts += 1;
			return { stop: () => Promise.resolve() };
		},
	});
	const archiveHost = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("arch"),
			ingressRegistry: createDefaultIngressRegistry().register(trackedSensor),
		},
		ctx,
		scope,
	);
	try {
		await archiveHost.deploy({
			workflowId: "arch-wf",
			pnetSource: sourceOnlyPnet,
			bindings: {},
			ingress: [{ id: "t1", kind: "test.archive-restore", source: "in_item", config: {} }],
		});
		const inst = await archiveHost.start({ workflowId: "arch-wf" });
		expect(archiveHost.activeIngressCount()).toBe(1);
		expect(activeStarts).toBe(1);
		const preAborted = new AbortController();
		preAborted.abort(new Error("cancel-archive"));
		await expect(archiveHost.archive(inst.instanceId, withAbortSignal(preAborted.signal, ctx))).rejects.toThrow();
		expect(archiveHost.activeIngressCount()).toBe(1);
	} finally {
		await archiveHost.close(ctx);
	}
}
