import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, sqliteBackend } from "@earendil-works/chord";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import type { ConversationDocToken, Seq } from "@earendil-works/pi-durable";
import { createRegistry, defineDoc, defineExtension, defineTask, Harness } from "@earendil-works/pi-durable";
import { StoreStorage } from "@earendil-works/pi-durable/storage/store";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Net, Place, PlainTransition, SelectionPolicy } from "@petrus/petri-net";
import { definitionOrder, inputArcId, outputArcId, placeId, tokenKey, tokensAt, transitionId } from "@petrus/petri-net";
import type { ExecutionInput, HandlerResult } from "../src/index.ts";
import {
	BrokenNetInstance,
	CHECKPOINT_INTERVAL,
	createRuntime,
	execution,
	netInstanceRecord,
	parseNetInstanceRecord,
	schedulerDoc,
} from "../src/index.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { completed, immediateExecution } from "./native-execution.ts";
import { verifyRevisionHistory } from "./replay.ts";

const text: ColourSet = { name: "Text", contains: (token) => typeof token === "string" };
const unit: ColourSet = { name: "Unit", contains: (token) => token === null };

const paid: Place = { id: placeId("paid"), colourSet: text };
const shipped: Place = { id: placeId("shipped"), colourSet: text };
const audit: Place = { id: placeId("audit"), colourSet: text };

const paySource: HandlerTransition<never> = {
	id: transitionId("pay"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		ok: {
			value: text,
			outputs: [{ place: paid, expression: (_b, value) => [value] }],
		},
	},
};

const routeShip: PlainTransition<"o"> = {
	id: transitionId("route"),
	variables: { o: text },
	guard: () => true,
	inputs: [{ place: paid, variables: ["o"] }],
	outputs: [
		{ place: shipped, expression: ({ o }) => [o] },
		{ place: audit, expression: ({ o }) => [o] },
		{ place: audit, expression: ({ o }) => [o] },
	],
};

const sinkPublish: PlainTransition<"o"> = {
	id: transitionId("publish"),
	variables: { o: text },
	guard: () => true,
	inputs: [{ place: shipped, variables: ["o"] }],
	outputs: [],
};

const orderNet: Net = {
	places: [paid, shipped, audit],
	transitions: [paySource, routeShip, sinkPublish],
};

const cursorDoc: ConversationDocToken<{ cursor: number }> = defineDoc({
	kind: "test.cursor",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ cursor: 0 }),
	checkpointWhen: () => false,
});

describe("scheduled runtime: separate commits, default workers, scheduler recovery, and rewindable playback", () => {
	test("keeps arrival, reservation, and completion in separate commits and runs ordinary routes and sinks automatically", async () => {
		const clock = createClock(10);
		const runtime = createRuntime({
			name: "orders",
			graphVersion: "v1",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 100,
		});
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);

			// Deliver two source events in one atomic batch. Tokens arrive without reserving yet.
			const delivered = await instance.deliver(
				[
					{ transition: paySource.id, result: { variant: "ok", value: "o1" } },
					{ transition: paySource.id, result: { variant: "ok", value: "o2" } },
				],
				context,
			);
			expect(delivered.firings.map(({ id }) => id)).toStrictEqual(["pay/1", "pay/2"]);
			const afterDelivery = await instance.state(context);
			expect(afterDelivery.marking).toStrictEqual({ paid: ["o1", "o2"] });
			expect(afterDelivery.activeFirings).toStrictEqual({});
			expect(afterDelivery.lastChange?.kind).toBe("external");
			expect(afterDelivery.lastChange?.started).toStrictEqual(["pay/1", "pay/2"]);
			expect(afterDelivery.lastChange?.completed).toHaveLength(2);
			expect((await instance.scheduling(context)).status).toBe("scheduled");

			await settle();

			const finalState = await instance.state(context);
			expect(finalState.marking).toStrictEqual({ audit: ["o1", "o1", "o2", "o2"] });
			expect(finalState.activeFirings).toStrictEqual({});
			expect(finalState.budget).toStrictEqual({ ceiling: 100, used: 4, paused: false });
			expect(await instance.scheduling(context)).toStrictEqual({ status: "idle" });
		});

		const history = disk.history();
		expect(verifyRevisionHistory(orderNet, history)).toBe(true);
		const kinds = history.map((snapshot) => snapshot.lastChange?.kind);
		expect(kinds[0]).toBe("external");
		expect(kinds).toContain("reserve");
		expect(kinds).toContain("complete");
		assertCompletionEvidence(history);
	});

	test("a failed source output stops the batch before the next guard", async () => {
		const calls: string[] = [];
		const pay: HandlerTransition<never> = {
			...paySource,
			guard: () => {
				calls.push("pay");
				return true;
			},
			variants: {
				ok: {
					value: text,
					outputs: [
						{
							place: paid,
							expression: () => {
								throw new Error("payment output failed");
							},
						},
					],
				},
			},
		};
		const hold: HandlerTransition<never> = {
			...paySource,
			id: transitionId("hold"),
			guard: () => {
				calls.push("hold");
				return false;
			},
		};
		const clock = createClock(1);
		const runtime = createRuntime({
			name: "ordered",
			nonce: randomUUID(),
			net: { places: [paid], transitions: [pay, hold] },
			policy: definitionOrder,
			clock,
			startLimit: 1,
		});
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			const result = { variant: "ok", value: "order" };
			await expect(
				instance.deliver(
					[
						{ transition: pay.id, result },
						{ transition: hold.id, result },
					],
					context,
				),
			).rejects.toThrow("payment output failed");
			expect(calls).toStrictEqual(["pay"]);
			expect(await harness.snapshot(netInstanceRecord, cid, context)).toBeUndefined();
			expect(await harness.snapshot(schedulerDoc, cid, context)).toBeUndefined();
		});
	});

	test("rolls back an entire atomic source batch and host cursor when a later event fails", async () => {
		const clock = createClock(1);
		const runtime = createRuntime({
			name: "rollback",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);

			await expect(
				harness.commit(async (tx) => {
					const cursor = await tx.doc(cursorDoc, cid);
					cursor.cursor += 1;
					await instance.deliverInTx(tx, [
						{ transition: paySource.id, result: { variant: "ok", value: "good" } },
						{ transition: paySource.id, result: { variant: "bad", value: "nope" } },
					]);
				}, context),
			).rejects.toThrow("cannot fire source pay");

			expect((await harness.snapshot(cursorDoc, cid, context))?.cursor ?? 0).toBe(0);
			expect((await instance.state(context)).marking).toStrictEqual({});
			expect(await instance.scheduling(context)).toStrictEqual({ status: "idle" });
		});
	});

	test("surfaces a throwing policy as a recoverable scheduling fault, keeps concurrent arrivals, and resumes after fenced retry", async () => {
		const clock = createClock(1);
		let broken = true;
		let policyThrew = false;
		let faultCommitStarted: (() => void) | undefined;
		let releaseFaultCommit: (() => void) | undefined;
		const faultCommitPending = new Promise<void>((resolve) => {
			faultCommitStarted = resolve;
		});
		const holdFaultCommit = new Promise<void>((resolve) => {
			releaseFaultCommit = resolve;
		});
		const flakyPolicy: SelectionPolicy = (enabled) => {
			if (broken) {
				policyThrew = true;
				throw new Error("policy exploded");
			}
			return enabled;
		};
		const makeRuntime = (): ReturnType<typeof createRuntime> =>
			createRuntime({
				name: "fault-recovery",
				nonce: randomUUID(),
				net: orderNet,
				policy: flakyPolicy,
				clock,
				startLimit: 10,
			});

		const firstRuntime = makeRuntime();
		const disk = createDisk([firstRuntime.extension], clock);
		const origCommit = disk.memory.commit.bind(disk.memory);
		let gatedOnce = false;
		disk.memory.commit = async (...args) => {
			if (policyThrew && !gatedOnce) {
				gatedOnce = true;
				faultCommitStarted?.();
				await holdFaultCommit;
			}
			return origCommit(...args);
		};
		let faultedTaskId: number | undefined;
		let rootCid: Awaited<ReturnType<Harness["root"]>>["id"] | undefined;

		await inProcess(disk, {}, async ({ harness, runReady }) => {
			const cid = (await harness.root(context)).id;
			rootCid = cid;
			const instance = firstRuntime.instance(harness, cid);
			await instance.deliver([{ transition: paySource.id, result: { variant: "ok", value: "o1" } }], context);

			// Start running the scheduler; pause the commit that persists the fault, queue o2 while fault commit is in-flight,
			// then release so Durable commits fault persistence and o2 cleanly without losing o2!
			const observedCommits: string[] = [];
			const obs = harness.observeCommits({
				advance: ({ changes }) => {
					observedCommits.push(changes.map((c) => c.type).join("+"));
				},
				end: () => undefined,
			});
			try {
				const runningFault = runReady();
				await faultCommitPending;
				const concurrentArrival = instance.deliver(
					[{ transition: paySource.id, result: { variant: "ok", value: "o2" } }],
					context,
				);
				// Yield a turn so concurrentArrival is queued before releasing the gated fault commit.
				await Promise.resolve();
				releaseFaultCommit?.();
				await Promise.all([runningFault, concurrentArrival]);
				await runReady();
			} finally {
				obs.detach();
			}
			expect(observedCommits.some((entry) => entry.includes("task"))).toBe(true);
			expect(observedCommits.some((entry) => entry.includes("document"))).toBe(true);

			const status = await instance.scheduling(context);
			expect(status.status).toBe("faulted");
			if (status.status !== "faulted") throw new Error("expected faulted status");
			faultedTaskId = status.taskId;
			expect(status.reason).toContain("policy exploded");
			expect((await instance.state(context)).marking).toStrictEqual({ paid: ["o1", "o2"] });
		});

		// Reopen without any new arrival: fault remains visible; wrong expectedTaskId is rejected; repair + retry recovers all work.
		const secondRuntime = makeRuntime();
		const reopenedDisk = createDisk([secondRuntime.extension], clock, disk.memory);
		broken = false;
		await inProcess(reopenedDisk, {}, async ({ harness, settle }) => {
			if (rootCid === undefined || faultedTaskId === undefined) throw new Error("missing state");
			const instance = secondRuntime.instance(harness, rootCid);
			const before = await instance.scheduling(context);
			expect(before.status).toBe("faulted");
			if (before.status !== "faulted") throw new Error("expected faulted");

			// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- mismatched task ID for fencing regression test.
			const wrongTaskId = (before.taskId + 999) as typeof before.taskId;
			await expect(instance.retryScheduling(wrongTaskId, context)).rejects.toThrow("expected scheduling task");
			const replacement = await instance.retryScheduling(before.taskId, context);
			expect(replacement).not.toBe(before.taskId);
			// Live replacement cannot be retried while running/pending.
			await expect(instance.retryScheduling(replacement, context)).rejects.toThrow("is still live");

			await settle();
			expect((await instance.state(context)).marking).toStrictEqual({ audit: ["o1", "o1", "o2", "o2"] });
			expect(await instance.scheduling(context)).toStrictEqual({ status: "idle" });
		});
	});

	test("detects registry-blocked scheduling tasks after reopen and resumes once the extension loads", async () => {
		const clock = createClock(1);
		const runtime = createRuntime({
			name: "blocked-sched",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		let cid: Awaited<ReturnType<Harness["root"]>>["id"] | undefined;

		// Deliver without running ready, so the scheduling task is persisted pending.
		await inProcess(disk, {}, async ({ harness }) => {
			cid = (await harness.root(context)).id;
			await runtime
				.instance(harness, cid)
				.deliver([{ transition: paySource.id, result: { variant: "ok", value: "o1" } }], context);
		});

		// Reopen WITHOUT installing the runtime extension: scheduling reports blocked (`missing_task`).
		const emptyDisk = createDisk([], clock, disk.memory);
		await inProcess(emptyDisk, {}, async ({ harness }) => {
			if (cid === undefined) throw new Error("missing cid");
			const status = await runtime.instance(harness, cid).scheduling(context);
			expect(status.status).toBe("blocked");
			if (status.status === "blocked") {
				expect(status.blocked).toBe("missing_task");
			}
		});

		// Reopen WITH the extension installed: unblocked task runs to completion.
		const loadedDisk = createDisk([runtime.extension], clock, disk.memory);
		await inProcess(loadedDisk, {}, async ({ harness, settle }) => {
			if (cid === undefined) throw new Error("missing cid");
			await settle();
			expect((await runtime.instance(harness, cid).state(context)).marking).toStrictEqual({ audit: ["o1", "o1"] });
			expect(await runtime.instance(harness, cid).scheduling(context)).toStrictEqual({ status: "idle" });
		});
	});

	test("pauses on over-budget whole step and resumes when raiseStartLimit grants credit with no live workers", async () => {
		const clock = createClock(1);
		const runtime = createRuntime({
			name: "budgeted",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 1,
		});
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.initialize({ [paid.id]: ["o1", "o2"] }, context);
			await settle();

			// Whole step of 2 reservations exceeds ceiling 1 -> paused without partial starts!
			expect(await instance.budget(context)).toStrictEqual({ ceiling: 1, used: 0, paused: true });
			expect((await instance.state(context)).marking).toStrictEqual({ paid: ["o1", "o2"] });
			expect(await instance.scheduling(context)).toStrictEqual({ status: "paused" });

			await expect(instance.raiseStartLimit(0, context)).rejects.toThrow("the start ceiling cannot decrease");
			expect(await instance.raiseStartLimit(1, context)).toStrictEqual({ ceiling: 1, used: 0, paused: true });

			await instance.raiseStartLimit(10, context);
			await settle();
			expect((await instance.state(context)).marking).toStrictEqual({ audit: ["o1", "o1", "o2", "o2"] });
			expect(await instance.budget(context)).toStrictEqual({ ceiling: 10, used: 4, paused: false });
			expect(await instance.scheduling(context)).toStrictEqual({ status: "idle" });
		});
	});

	test("holds resources through owned children, isolates settlement faults, and resolves stored receipts without rerunning work", async () => {
		const clock = createClock(0);
		const busy: Place = { id: placeId("busy"), colourSet: text };
		const released: Place = { id: placeId("released"), colourSet: text };
		let blockedJob: string | undefined = "bad";
		let workerCalls = 0;

		const workHandler: HandlerTransition<"j"> = {
			id: transitionId("work"),
			variables: { j: text },
			guard: () => true,
			inputs: [{ place: busy, variables: ["j"] }],
			variants: {
				ok: {
					value: text,
					outputs: [
						{
							place: released,
							expression: (_b, value) => {
								if (value === blockedJob) {
									throw new Error("refused output");
								}
								return [value];
							},
						},
					],
				},
			},
		};
		const childTask = defineTask<number, { readonly phase: "sleep" | "end" }, null>({
			name: `test:child:${randomUUID()}`,
			version: 1,
			initial: () => ({ phase: "sleep" }),
			phases: {
				sleep: ({ input }, rt, c) => rt.sleepUntil(input, { phase: "end" }, c),
				end: (_t, rt, c) =>
					rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), c),
			},
			abort: (_t, rt, c) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c),
		});
		const parentTask = defineTask<ExecutionInput, { readonly phase: "spawn" | "finish" }, HandlerResult>({
			name: `test:parent:${randomUUID()}`,
			version: 1,
			initial: () => ({ phase: "spawn" }),
			phases: {
				spawn: (running, rt, c) =>
					rt.commit(async (tx) => {
						workerCalls += 1;
						if (running.input.binding.j === "with-children") {
							await tx.createTask(childTask, 10, { ownership: { kind: "task", taskId: running.id } });
							await tx.createTask(childTask, 30, { ownership: { kind: "task", taskId: running.id } });
							return { status: "running", checkpoint: { phase: "finish" } };
						}
						return completed({ variant: "ok", value: running.input.binding.j ?? null });
					}, c),
				finish: (running, rt, c) =>
					rt.commit(() => completed({ variant: "ok", value: running.input.binding.j ?? null }), c),
			},
			abort: (_t, rt, c) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c),
		});
		const net: Net = { places: [busy, released], transitions: [workHandler] };
		const runtime = createRuntime({
			name: "children-and-faults",
			nonce: randomUUID(),
			net,
			policy: definitionOrder,
			clock,
			executions: [execution(workHandler, parentTask)],
			startLimit: 20,
		});
		const childExt = defineExtension({ name: "test.children", tasks: [childTask] });
		const disk = createDisk([runtime.extension, childExt], clock);

		await inProcess(disk, {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.initialize({ [busy.id]: ["with-children", "bad", "healthy"] }, context);

			// At t=0: healthy completes, bad's coordinator faults without blocking healthy, with-children stays held!
			await runReady();
			const mid = await instance.state(context);
			expect(mid.marking).toStrictEqual({ released: ["healthy"] });
			expect(
				Object.values(mid.activeFirings)
					.map(({ binding }) => binding.j)
					.sort(),
			).toStrictEqual(["bad", "with-children"]);

			// At t=10: one child still lives -> resource still held.
			clock.moveTo(10);
			await runReady();
			expect((await instance.state(context)).marking).toStrictEqual({ released: ["healthy"] });

			// At t=30: both children finish -> with-children completes!
			await settle();
			const afterChildren = await instance.state(context);
			expect(tokensAt(afterChildren.marking, released.id).map(String).toSorted()).toStrictEqual([
				"healthy",
				"with-children",
			]);
			const [badFiring] = Object.values(afterChildren.activeFirings);
			expect(badFiring?.binding.j).toBe("bad");

			// Repair output and resolve explicitly without rerunning the worker!
			const callsBeforeResolve = workerCalls;
			blockedJob = undefined;
			if (badFiring === undefined) throw new Error("missing bad firing");
			await instance.resolve(badFiring.id, { variant: "ok", value: "bad" }, context);
			expect(workerCalls).toBe(callsBeforeResolve);
			expect(
				tokensAt((await instance.state(context)).marking, released.id)
					.map(String)
					.toSorted(),
			).toStrictEqual(["bad", "healthy", "with-children"]);
			// Stale completion is rejected.
			await expect(instance.resolve(badFiring.id, { variant: "ok", value: "bad" }, context)).rejects.toThrow(
				BrokenNetInstance,
			);
		});
	});

	test("materializes cold rewindable completion revisions on file-backed SQLite after restart without running guards", async () => {
		const dir = mkdtempSync(join(tmpdir(), "petrus-runtime-rewind-"));
		const dbPath = join(dir, "state.sqlite");
		const clock = createClock(100);
		let guardCalls = 0;
		const guardedRoute: PlainTransition<"o"> = {
			...routeShip,
			guard: () => {
				guardCalls += 1;
				return true;
			},
		};
		const testNet: Net = { places: [paid, shipped, audit], transitions: [paySource, guardedRoute, sinkPublish] };
		const runtime = createRuntime({
			name: "file-rewind",
			graphVersion: "wf-42",
			nonce: randomUUID(),
			net: testNet,
			policy: definitionOrder,
			clock,
			startLimit: 200,
		});
		try {
			const db1 = new DatabaseSync(dbPath);
			const store1 = await openStore(sqliteBackend(new NodeSqliteDatabase(db1)), context);
			const storage1 = await StoreStorage.open(store1, "petrus", context);
			const registry1 = createRegistry();
			registry1.install(runtime.extension);
			const harness1 = await Harness.open(
				storage1,
				{ models: createModels(), registry: registry1, now: clock.now, onWake: () => undefined },
				context,
			);
			const cid = (await harness1.root(context)).id;
			const inst = runtime.instance(harness1, cid);
			// Trigger > CHECKPOINT_INTERVAL revisions so periodic checkpointing runs too.
			const batch = Array.from({ length: 20 }, (_, index) => ({
				transition: paySource.id,
				result: { variant: "ok", value: `order-${String(index)}` },
			}));
			let completionSeq: Seq | undefined;
			harness1.observeCommits({
				advance(pub) {
					completionSeq ??= findRouteCompletionSeq(pub);
				},
				end() {
					// Observation stops at close.
				},
			});
			await inst.deliver(batch, context);
			harness1.resume();
			await harness1.waitForIdle(context);
			await harness1.close(context);
			await store1.close(context);
			expect(completionSeq).toBeDefined();

			// Reopen fresh SQLite connection and seek DIRECTLY to `completionSeq` with ZERO earlier reads and ZERO guard calls!
			const db2 = new DatabaseSync(dbPath);
			const revRowSchema = compile(obj({ seq: int(), kind: str() }));
			const store2 = await openStore(sqliteBackend(new NodeSqliteDatabase(db2)), context);
			const storage2 = await StoreStorage.open(store2, "petrus", context);
			const docMeta = await storage2.findDocument(
				{ scope: { kind: "conversation", conversationId: cid }, kind: netInstanceRecord.definition.kind },
				"current",
				context,
			);
			expect(docMeta).toBeDefined();
			if (docMeta === undefined || completionSeq === undefined) throw new Error("missing completion revision");
			const rawRows = db2
				.prepare("SELECT seq, kind FROM chord_revisions WHERE document_id = ? ORDER BY seq")
				.all(docMeta.id);
			const revRows = rawRows.filter((row) => revRowSchema.check(row));
			expect(revRows.length).toBeGreaterThan(CHECKPOINT_INTERVAL);
			expect(revRows.filter(({ kind }) => kind === "base").length).toBeGreaterThanOrEqual(2);

			const callsBeforeSeek = guardCalls;
			const directDoc = await storage2.document(docMeta.id, completionSeq, context);
			expect(guardCalls).toBe(callsBeforeSeek);
			const foundComplete =
				directDoc === undefined
					? undefined
					: parseNetInstanceRecord(directDoc.value, { ceiling: 200, used: 0, paused: false });
			assertColdRewindSnapshot(foundComplete);
			await storage2.close(context);
			await store2.close(context);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("validates runtime options: rejects source executions, missing handler executions, and records enabled errors", async () => {
		const clock = createClock(0);
		expect(() =>
			createRuntime({
				name: "bad-src",
				nonce: randomUUID(),
				net: orderNet,
				policy: definitionOrder,
				clock,
				executions: [immediateExecution(paySource, () => Promise.resolve({ variant: "ok", value: "x" }))],
				startLimit: 10,
			}),
		).toThrow("source transition pay cannot have an execution worker");

		const h: HandlerTransition<"o"> = {
			id: transitionId("h"),
			variables: { o: text },
			guard: () => true,
			inputs: [{ place: paid, variables: ["o"] }],
			variants: { ok: { value: unit, outputs: [] } },
		};
		expect(() =>
			createRuntime({
				name: "missing-handler",
				nonce: randomUUID(),
				net: { places: [paid], transitions: [h] },
				policy: definitionOrder,
				clock,
				startLimit: 10,
			}),
		).toThrow("handler h in net has no matching execution");

		// Throwing downstream guard persists enabled error instead of rejecting a valid source delivery.
		let shouldThrow = false;
		const exploding: PlainTransition<"o"> = {
			id: transitionId("boom"),
			variables: { o: text },
			guard: () => {
				if (shouldThrow) throw new Error("guard crashed");
				return true;
			},
			inputs: [{ place: paid, variables: ["o"] }],
			outputs: [],
		};
		const errRuntime = createRuntime({
			name: "err-enabled",
			nonce: randomUUID(),
			net: { places: [paid], transitions: [paySource, exploding] },
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([errRuntime.extension], clock);
		await inProcess(disk, {}, async ({ harness, runReady }) => {
			const cid = (await harness.root(context)).id;
			shouldThrow = true;
			const inst = errRuntime.instance(harness, cid);
			await inst.deliver([{ transition: paySource.id, result: { variant: "ok", value: "a" } }], context);
			const after = await inst.state(context);
			expect(after.marking).toStrictEqual({ paid: ["a"] });
			expect(after.enabled).toStrictEqual({ kind: "error", message: "guard crashed" });
			await runReady();
			const sched = await inst.scheduling(context);
			expect(sched.status).toBe("faulted");
			if (sched.status === "faulted") {
				expect(sched.reason).toContain("guard crashed");
			}
		});
	});

	test("two read variables keep equal JSON values across reservation and completion", async () => {
		const records: ColourSet = { name: "Record", contains: (value) => typeof value === "object" && value !== null };
		const approved: Place = { id: placeId("approved"), colourSet: records };
		const route: PlainTransition<"left" | "right"> = {
			id: transitionId("route"),
			variables: { left: records, right: records },
			inputs: [{ place: paid, expression: () => ["go"] }],
			reads: [{ place: approved, variables: ["left", "right"] }],
			guard: ({ left, right }) => tokenKey(left) === tokenKey(right),
			inhibitors: [{ place: audit, expression: ({ left }) => [tokenKey(left)] }],
			outputs: [{ place: audit, expression: ({ right }) => [tokenKey(right)] }],
		};
		const clock = createClock();
		const runtime = createRuntime({
			name: "read-pair",
			nonce: randomUUID(),
			net: { places: [paid, approved, audit], transitions: [route] },
			policy: definitionOrder,
			clock,
			startLimit: 1,
		});
		const values = [
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		];
		await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, settle }) => {
			const instance = runtime.instance(harness, (await harness.root(context)).id);
			await instance.initialize({ [paid.id]: ["go"], [approved.id]: values }, context);
			await settle();
			const state = await instance.state(context);
			expect(state.marking).toStrictEqual({ approved: values, audit: ['{"a":1,"b":2}'] });
			expect(state.lastChange?.completed[0]).toMatchObject({
				binding: { left: values[0], right: values[0] },
				tests: [
					{ kind: "read", tokens: values },
					{ kind: "inhibitor", tokens: ['{"a":1,"b":2}'] },
				],
			});
		});
	});

	test("detaches object tokens from Durable draft proxies across warm-cache route to sink and combines multi-deliverInTx calls", async () => {
		const objColour: ColourSet = {
			name: "Obj",
			contains: (value) => typeof value === "object" && value !== null && !Array.isArray(value),
		};
		const pIn: Place = { id: placeId("pIn"), colourSet: objColour };
		const pMid: Place = { id: placeId("pMid"), colourSet: objColour };
		const pOut: Place = { id: placeId("pOut"), colourSet: objColour };
		const src: HandlerTransition<never> = {
			id: transitionId("src"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: { ok: { value: objColour, outputs: [{ place: pIn, expression: (_b, value) => [value] }] } },
		};
		const forward: PlainTransition<"x"> = {
			id: transitionId("forward"),
			variables: { x: objColour },
			guard: () => true,
			inputs: [{ place: pIn, variables: ["x"] }],
			outputs: [{ place: pMid, expression: ({ x }) => [x] }],
		};
		const finishObj: PlainTransition<"x"> = {
			id: transitionId("finishObj"),
			variables: { x: objColour },
			guard: () => true,
			inputs: [{ place: pMid, variables: ["x"] }],
			outputs: [{ place: pOut, expression: ({ x }) => [x] }],
		};
		const clock = createClock(1);
		const runtime = createRuntime({
			name: "warm-obj",
			nonce: randomUUID(),
			net: { places: [pIn, pMid, pOut], transitions: [src, forward, finishObj] },
			policy: definitionOrder,
			clock,
			startLimit: 20,
		});
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			// Two deliverInTx calls in one transaction combine their lastChange evidence.
			await harness.commit(async (tx) => {
				await inst.deliverInTx(tx, [{ transition: src.id, result: { variant: "ok", value: { id: "a" } } }]);
				await inst.deliverInTx(tx, [{ transition: src.id, result: { variant: "ok", value: { id: "b" } } }]);
			}, context);
			const afterTx = await inst.state(context);
			expect(afterTx.lastChange?.started).toStrictEqual(["src/1", "src/2"]);
			expect(afterTx.lastChange?.completed).toHaveLength(2);
			await settle();
			expect((await inst.state(context)).marking[pOut.id]).toStrictEqual([{ id: "a" }, { id: "b" }]);
		});
	});

	test("handles empty-selection scheduler retirement racing with a new arrival without stranding work", async () => {
		const clock = createClock(1);
		const rt = createRuntime({
			name: "retire-race",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([rt.extension], clock);
		await inProcess(disk, {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = rt.instance(harness, cid);
			await inst.deliver([{ transition: paySource.id, result: { variant: "ok", value: "o1" } }], context);
			await settle();

			// Trigger a scheduler run on an empty marking via raiseStartLimit, then pause its retirement commit while o2 arrives.
			await inst.raiseStartLimit(11, context);
			let gateRetirement = true;
			const retireBlocked = Promise.withResolvers<undefined>();
			const holdRetire = Promise.withResolvers<undefined>();
			const isRetirement = (serialized: string): boolean =>
				serialized.includes('"status":"terminal"') && serialized.includes('"taskId"');
			const origCommit = disk.memory.commit.bind(disk.memory);
			const commitLabels: string[] = [];
			disk.memory.commit = async (...args) => {
				const serialized = JSON.stringify(args[0]);
				const isTerminalRetirement = isRetirement(serialized);
				if (gateRetirement && isTerminalRetirement) {
					gateRetirement = false;
					commitLabels.push("retire-gated");
					retireBlocked.resolve(undefined);
					await holdRetire.promise;
				}
				const result = await origCommit(...args);
				if (isTerminalRetirement) {
					commitLabels.push("retire-committed");
				} else if (serialized.includes('"o2"')) {
					commitLabels.push("arrival-committed");
				}
				return result;
			};
			const retiring = runReady();
			await retireBlocked.promise;
			const arrival = inst.deliver([{ transition: paySource.id, result: { variant: "ok", value: "o2" } }], context);
			await Promise.resolve();
			holdRetire.resolve(undefined);
			await Promise.all([retiring, arrival]);
			expect(commitLabels.slice(0, 3)).toStrictEqual(["retire-gated", "retire-committed", "arrival-committed"]);
			await settle();
			expect((await inst.state(context)).marking).toStrictEqual({ audit: ["o1", "o1", "o2", "o2"] });
			expect(await inst.scheduling(context)).toStrictEqual({ status: "idle" });
		});
	});

	test("rejects executing a scheduler task whose generation no longer matches schedulerDoc", async () => {
		const clock = createClock(1);
		const rt = createRuntime({
			name: "gen-fence",
			nonce: randomUUID(),
			net: orderNet,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([rt.extension], clock);
		await inProcess(disk, {}, async ({ harness, runReady }) => {
			const cid = (await harness.root(context)).id;
			const inst = rt.instance(harness, cid);
			await inst.deliver([{ transition: paySource.id, result: { variant: "ok", value: "o1" } }], context);

			// Mutate scheduler generation without changing taskId, making the queued scheduler reference invalid.
			await harness.commit(async (tx) => {
				const sched = await tx.doc(schedulerDoc, cid);
				sched.generation += 1;
			}, context);

			const before = await inst.scheduling(context);
			expect(before.status).toBe("faulted");

			// Running ready tasks must retire the stale-generation task WITHOUT firing or clearing the fault!
			await runReady();
			expect((await inst.state(context)).marking).toStrictEqual({ paid: ["o1"] });
			expect((await inst.budget(context)).used).toBe(0);
			const after = await inst.scheduling(context);
			expect(after.status).toBe("faulted");
		});
	});

	test("reevaluates paused instances when a new arrival fits remaining credit and fences graph version and coordinator identity", async () => {
		const clock = createClock(1);
		const priorityPolicy: SelectionPolicy = (enabled) => {
			const urgent = enabled.filter((item) => item.binding.o === "urgent");
			return urgent.length > 0 ? urgent : enabled;
		};
		const runtime = createRuntime({
			name: "pause-reeval",
			graphVersion: "v1",
			nonce: randomUUID(),
			net: orderNet,
			policy: priorityPolicy,
			clock,
			startLimit: 1,
		});
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await inst.initialize({ [paid.id]: ["o1", "o2"] }, context);
			await settle();
			expect((await inst.budget(context)).paused).toBe(true);

			// New arrival "urgent" changes policy selection from 2 starts to 1 start, fitting credit 1!
			await inst.deliver([{ transition: paySource.id, result: { variant: "ok", value: "urgent" } }], context);
			await settle();
			const state = await inst.state(context);
			expect(tokensAt(state.marking, audit.id)).toStrictEqual(["urgent", "urgent"]);
			expect(state.budget.used).toBe(1);
		});

		// Graph version mismatch blocks a pending coordinator from launching under a different graphVersion.
		let launched = false;
		const h: HandlerTransition<"o"> = {
			id: transitionId("gated"),
			variables: { o: text },
			guard: () => true,
			inputs: [{ place: paid, variables: ["o"] }],
			variants: { ok: { value: text, outputs: [{ place: audit, expression: (_b, value) => [value] }] } },
		};
		const gatedNet: Net = { places: [paid, audit], transitions: [paySource, h] };
		const exec = immediateExecution(h, () => {
			launched = true;
			return Promise.resolve({ variant: "ok", value: "done" });
		});
		const v1 = createRuntime({
			name: "version-fence",
			graphVersion: "v1",
			nonce: randomUUID(),
			net: gatedNet,
			policy: definitionOrder,
			clock,
			executions: [exec],
			startLimit: 10,
		});
		const v2 = createRuntime({
			name: "version-fence",
			graphVersion: "v2",
			nonce: randomUUID(),
			net: gatedNet,
			policy: definitionOrder,
			clock,
			executions: [exec],
			startLimit: 10,
		});
		const vDisk = createDisk([v1.extension], clock);
		let vCid: Awaited<ReturnType<Harness["root"]>>["id"] | undefined;
		await inProcess(vDisk, {}, async ({ harness }) => {
			vCid = (await harness.root(context)).id;
			await v1.instance(harness, vCid).initialize({ [paid.id]: ["o1"] }, context);
			// Run only the scheduler step by letting reservation commit and closing before worker launches.
			let onReserved: (() => void) | undefined;
			const reserved = new Promise<void>((resolve) => {
				onReserved = resolve;
			});
			const obs = harness.observeCommits({
				advance(pub) {
					if (pub.changes.some((c) => c.type === "task" && c.value.kind.startsWith("petrus.coordinator."))) {
						onReserved?.();
					}
				},
				end() {
					// Observation detached below.
				},
			});
			harness.resume();
			await reserved;
			obs.detach();
			await harness.close(context);
		});
		const v2Disk = createDisk([v2.extension], clock, vDisk.memory);
		await inProcess(v2Disk, {}, async ({ harness, settle }) => {
			if (vCid === undefined) throw new Error("missing cid");
			await settle();
			expect(launched).toBe(false);
			await expect(v2.instance(harness, vCid).scheduling(context)).rejects.toThrow("pinned to graph version v1");
		});

		// Swapping coordinatorTaskId to an unrelated task refuses BOTH abort and resolve; concurrent deliverInTx rejects.
		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await expect(
				harness.commit(async (tx) => {
					await Promise.all([
						inst.deliverInTx(tx, [{ transition: paySource.id, result: { variant: "ok", value: "c1" } }]),
						inst.deliverInTx(tx, [{ transition: paySource.id, result: { variant: "ok", value: "c2" } }]),
					]);
				}, context),
			).rejects.toThrow("concurrent net mutations on the same transaction");

			const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: cid }, 50), context);
			const unrelatedTerminal = tasks.items.find(
				(record) => record.state.status === "terminal" && !record.kind.startsWith("petrus.coordinator."),
			);
			expect(unrelatedTerminal).toBeDefined();
			if (unrelatedTerminal === undefined) throw new Error("expected terminal task");
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, cid);
				draft.nextFiringId = 99;
				draft.sourceFirings = 98;
				draft.lastChange = { kind: "reserve", at: 1, started: ["route/99"], completed: [] };
				draft.activeFirings["route/99"] = {
					id: "route/99",
					transition: routeShip.id,
					binding: { o: "spoof" },
					startedAt: 1,
					inputs: [],
					tests: [],
					coordinatorTaskId: unrelatedTerminal.id,
				};
			}, context);
			await expect(inst.abort("route/99", context)).rejects.toThrow("inconsistent coordinator task record");
			await expect(inst.resolve("route/99", { variant: "done", value: null }, context)).rejects.toThrow(
				"inconsistent coordinator task record",
			);
		});
	});
});

function findRouteCompletionSeq(
	pub: Parameters<Parameters<Harness["observeCommits"]>[0]["advance"]>[0],
): Seq | undefined {
	const matching = pub.changes.find(
		(change) =>
			change.type === "document" &&
			change.kind === "change" &&
			change.record.kind === netInstanceRecord.definition.kind,
	);
	if (matching?.type !== "document" || matching.kind !== "change") return undefined;
	const snap = parseNetInstanceRecord(matching.value, { ceiling: 200, used: 0, paused: false });
	return isCompleteOf(snap, routeShip.id) ? pub.seq : undefined;
}

function assertCompletionEvidence(history: ReturnType<ReturnType<typeof createDisk>["history"]>): void {
	const routeFiring = firstCompletedOf(history, routeShip.id);
	expect(routeFiring.inputs).toStrictEqual([{ arcId: inputArcId(routeShip.id, 0), place: paid.id, tokens: ["o1"] }]);
	expect(routeFiring.outputs).toStrictEqual([
		{ arcId: outputArcId(routeShip.id, "done", 0), place: shipped.id, tokens: ["o1"] },
		{ arcId: outputArcId(routeShip.id, "done", 1), place: audit.id, tokens: ["o1"] },
		{ arcId: outputArcId(routeShip.id, "done", 2), place: audit.id, tokens: ["o1"] },
	]);
	const sinkFiring = firstCompletedOf(history, sinkPublish.id);
	expect(sinkFiring.outputs).toStrictEqual([]);
}

function firstCompletedOf(
	history: ReturnType<ReturnType<typeof createDisk>["history"]>,
	id: typeof routeShip.id,
): NonNullable<ReturnType<typeof parseNetInstanceRecord>["lastChange"]>["completed"][number] {
	const found = history.find((snap) => isCompleteOf(snap, id))?.lastChange?.completed[0];
	if (found === undefined) throw new Error(`missing completion for ${id}`);
	return found;
}

function assertColdRewindSnapshot(snapshot: ReturnType<typeof parseNetInstanceRecord> | undefined): void {
	if (snapshot === undefined || snapshot.lastChange === null) throw new Error("missing cold completion snapshot");
	expect(snapshot.graphVersion).toBe("wf-42");
	const [firing] = snapshot.lastChange.completed;
	expect(firing?.inputs).toHaveLength(1);
	expect(firing?.outputs).toHaveLength(3);
}

function isCompleteOf(snapshot: ReturnType<typeof parseNetInstanceRecord>, id: typeof routeShip.id): boolean {
	return snapshot.lastChange?.kind === "complete" && snapshot.lastChange.completed[0]?.transition === id;
}
