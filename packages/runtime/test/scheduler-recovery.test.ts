import type { Context } from "@earendil-works/chord/context";
import type { ConversationDocToken, ConversationId, Harness, JsonObject, TaskId } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";
import { definitionOrder } from "@petrus/petri-net";
import type { NetInstance, Runtime } from "../src/index.ts";
import { CHECKPOINT_INTERVAL, createRuntime, netInstanceRecord, schedulerDoc } from "../src/index.ts";
import type { Disk } from "./disk.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { arriveJob, contestedOptions, left, ready } from "./properties.ts";

function setup(startLimit = 100): { readonly runtime: Runtime; readonly disk: Disk } {
	const clock = createClock();
	const runtime = createRuntime({ ...contestedOptions(definitionOrder, clock), startLimit });
	return { runtime, disk: createDisk([runtime.extension], clock) };
}

async function queueJob(instance: NetInstance): Promise<TaskId> {
	await instance.initialize({ [ready.id]: ["j1"] }, context);
	const status = await instance.scheduling(context);
	if (status.status !== "scheduled") throw new Error("expected a scheduled task");
	return status.taskId;
}

test("scheduler bookkeeping keeps only the latest state without playback checkpoints", () => {
	const { definition } = schedulerDoc;
	expect(definition.history).toBe("latest");
	expect(definition.checkpointWhen(definition.initial(), [], { deltasSinceBase: CHECKPOINT_INTERVAL })).toBe(false);
});

test("an arrival and a credit increase share the live scheduler until it retires", async () => {
	const { runtime, disk } = setup(1);
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		const before = await harness.snapshot(schedulerDoc, cid, context);
		expect(before).toMatchObject({ taskId, generation: 1 });
		await instance.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j2" } }], context);
		expect(await harness.snapshot(schedulerDoc, cid, context)).toStrictEqual(before);
		await instance.raiseStartLimit(2, context);
		expect(await harness.snapshot(schedulerDoc, cid, context)).toStrictEqual(before);
		await settle();
		const state = await instance.state(context);
		expect(state.marking[left.id]?.toSorted()).toStrictEqual(["j1", "j2"]);
		expect(state.budget.used).toBe(2);
		expect(await instance.scheduling(context)).toStrictEqual({ status: "idle" });
	});
});

test("an aborted scheduler keeps the job until a valid retry on the pinned graph", async () => {
	const { runtime, disk } = setup();
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		await harness.abortTask(taskId, context);
		await settle();
		const fault = { status: "faulted", taskId, reason: "aborted" };
		expect(await instance.scheduling(context)).toStrictEqual(fault);
		const other = createRuntime({ ...contestedOptions(definitionOrder, disk.clock), graphVersion: "other" });
		await expect(other.instance(harness, cid).retryScheduling(taskId, context)).rejects.toThrow(
			"pinned to graph version",
		);
		for (const invalid of [0, 1.5]) {
			const error = new RangeError(`expectedTaskId must be a positive safe integer, got ${String(invalid)}`);
			// @ts-expect-error -- A JavaScript caller can pass an invalid task ID.
			await expect(instance.retryScheduling(invalid, context)).rejects.toThrow(error);
		}
		expect(await instance.scheduling(context)).toStrictEqual(fault);
		expect((await instance.state(context)).marking).toStrictEqual({ ready: ["j1"] });
		await instance.retryScheduling(taskId, context);
		await settle();
		expect((await instance.state(context)).marking).toStrictEqual({ left: ["j1"] });
	});
});

test("a stale task cannot reserve or clear a missing task reference in the same generation", async () => {
	const { runtime, disk } = setup();
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const stale = await queueJob(instance);
		const missing = await disk.memory.mintId<TaskId>();
		await harness.commit(async (tx) => {
			(await tx.doc(schedulerDoc, cid)).taskId = missing;
		}, context);
		await settle();
		expect((await harness.getTask(stale, context))?.state.outcome?.status).toBe("completed");
		expect(await instance.scheduling(context)).toStrictEqual({
			status: "faulted",
			taskId: missing,
			reason: "missing_task_record",
		});
		expect((await instance.state(context)).marking).toStrictEqual({ ready: ["j1"] });
		await instance.retryScheduling(missing, context);
		await settle();
		expect((await instance.state(context)).marking).toStrictEqual({ left: ["j1"] });
	});
});

const malformed = "stored scheduler document is malformed";

test.each([
	[{ taskId: 0 }, malformed],
	[{ generation: -1 }, malformed],
	[{ generation: 1.5 }, malformed],
	[{ retiredGeneration: -1 }, malformed],
	[{ retiredGeneration: 0.5 }, malformed],
	[{ retiredGeneration: 2 }, malformed],
	[{ generation: 0 }, "initialized net instance is missing scheduler bookkeeping"],
] as const)("rejects inconsistent scheduler state %j on read, budget check and retry", async (change, message) => {
	const { runtime, disk } = setup();
	await inProcess(disk, {}, async ({ harness, runReady }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		await harness.commit(async (tx) => {
			Object.assign(await tx.doc(schedulerDoc, cid), change);
		}, context);
		await expect(instance.state(context)).rejects.toThrow(message);
		await expect(instance.raiseStartLimit(100, context)).rejects.toThrow(message);
		await expect(instance.retryScheduling(taskId, context)).rejects.toThrow(message);
		if (message === malformed) {
			await runReady();
			expect((await harness.getTask(taskId, context))?.state.outcome).toMatchObject({
				status: "faulted",
				error: { message },
			});
		}
	});
});

test("a scheduler without its net prevents reinitialization and faults before selection", async () => {
	const { runtime, disk } = setup();
	await inProcess(disk, {}, async ({ harness, runReady }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		await harness.commit((tx) => tx.retireDoc(netInstanceRecord, cid), context);
		const message = "net instance document is missing or uninitialized despite existing scheduler bookkeeping";
		await expect(instance.initialize({}, context)).rejects.toThrow(message);
		await runReady();
		expect((await harness.getTask(taskId, context))?.state.outcome).toMatchObject({
			status: "faulted",
			error: { message },
		});
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toBeUndefined();
	});
});

test("inspection rejects foreign schedulers and reports the outcome of an unfinished retirement", async () => {
	const { runtime, disk } = setup();
	await inProcess(disk, {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		const read = harness.getTask.bind(harness);
		const invalid = "invalid_scheduler_reference";
		for (const [change, reason] of [
			[{ owner: await disk.memory.mintId<TaskId>() }, invalid],
			[{ conversationId: await disk.memory.mintId<ConversationId>() }, invalid],
			[{ kind: "other" }, invalid],
			[{ input: null }, invalid],
			[{ state: { status: "completing", outcome: { status: "aborted", reason: "stopped" } } }, "stopped"],
			[{ state: { status: "terminal", outcome: { status: "failed", error: { message: "" } } } }, "failed"],
		] as const) {
			harness.getTask = async (id, ctx) => {
				const task = await read(id, ctx);
				if (task === undefined) throw new Error("missing task");
				const { memos: _memos, ...record } = task;
				return { ...record, ...change };
			};
			expect(await instance.scheduling(context)).toStrictEqual({ status: "faulted", taskId, reason });
		}
	});
});

test("inspection rejects a completed scheduler whose ID still appears in the paused instance", async () => {
	const { runtime, disk } = setup(0);
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const taskId = await queueJob(instance);
		await settle();
		expect(await instance.scheduling(context)).toStrictEqual({ status: "paused" });
		await harness.commit(async (tx) => {
			(await tx.doc(schedulerDoc, cid)).taskId = taskId;
		}, context);
		expect(await instance.scheduling(context)).toStrictEqual({
			status: "faulted",
			taskId,
			reason: "unexpectedly_completed",
		});
	});
});

test("a registry block belongs only to the referenced scheduler", async () => {
	const { runtime, disk } = setup();
	const other = createRuntime({ ...contestedOptions(definitionOrder, disk.clock), name: "other" });
	const both = createDisk([runtime.extension, other.extension], disk.clock, disk.memory);
	await inProcess(both, {}, async ({ harness, close }) => {
		const root = await harness.root(context);
		const second = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const blocked = await queueJob(other.instance(harness, root.id));
		const live = await queueJob(runtime.instance(harness, second.id));
		await close();
		await inProcess(disk, {}, async ({ harness: reopened }) => {
			expect(await other.instance(reopened, root.id).scheduling(context)).toStrictEqual({
				status: "blocked",
				taskId: blocked,
				blocked: "missing_task",
			});
			expect(await runtime.instance(reopened, second.id).scheduling(context)).toStrictEqual({
				status: "scheduled",
				taskId: live,
			});
		});
	});
});

function afterNetRead(harness: Harness, change: () => Promise<void>): void {
	const snapshot = harness.snapshot.bind(harness);
	harness.snapshot = new Proxy(snapshot, {
		async apply(read, _receiver, args: [ConversationDocToken<JsonObject>, ConversationId, Context]) {
			const value = await read(...args);
			if (Object.is(args[0], netInstanceRecord)) {
				harness.snapshot = snapshot;
				await change();
			}
			return value;
		},
	});
}

test("state retries across scheduler creation, retirement and a whole new generation", async () => {
	const { runtime, disk } = setup(0);
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const instance = runtime.instance(harness, (await harness.root(context)).id);
		afterNetRead(harness, async () => {
			await instance.initialize({ [ready.id]: ["j1"] }, context);
		});
		expect((await instance.state(context)).marking).toStrictEqual({ ready: ["j1"] });
		afterNetRead(harness, settle);
		expect((await instance.state(context)).budget.paused).toBe(true);
		afterNetRead(harness, async () => {
			await instance.raiseStartLimit(1, context);
			await settle();
		});
		expect((await instance.state(context)).marking).toStrictEqual({ left: ["j1"] });
	});
});
