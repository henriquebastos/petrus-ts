import { randomUUID } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, DocumentId, JsonObject, TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { defineTask } from "@earendil-works/pi-durable";
import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Net, Place } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { Execution, ExecutionInput, HandlerResult, Runtime } from "../src/index.ts";
import { BrokenNetInstance, createRuntime, execution, netInstanceRecord } from "../src/index.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import type { Disk } from "./disk.ts";
import { immediateExecution } from "./native-execution.ts";

const text: ColourSet = { name: "Text", contains: (t) => typeof t === "string" };
const inbox: Place = { id: placeId("inbox"), colourSet: text };
const outbox: Place = { id: placeId("outbox"), colourSet: text };

const jobHandler: HandlerTransition<"x"> = {
	id: transitionId("job"),
	variables: { x: text },
	guard: () => true,
	inputs: [{ place: inbox, variables: ["x"] }],
	variants: {
		ok: { value: text, outputs: [{ place: outbox, expression: (_b, value) => [value] }] },
	},
};

const net: Net = { places: [inbox, outbox], transitions: [jobHandler] };

function jobRuntime(definition: Net, ...executions: Execution[]): { readonly runtime: Runtime; readonly disk: Disk } {
	const clock = createClock();
	const runtime = createRuntime({
		name: "coord-resolve",
		nonce: randomUUID(),
		net: definition,
		policy: definitionOrder,
		clock,
		executions,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);

	return { runtime, disk };
}

describe("coordinator recovery", () => {
	test("resumes a reservation once and records the worker as a single launch receipt delta", async () => {
		const job = await interruptedRoute("reservation");
		const { disk, runtime, coordinator } = job;
		const receipt = await launchReceiptId(job);
		expect((await disk.memory.document(receipt, "current", context))?.value).toStrictEqual({
			initialized: true,
			worker: null,
		});
		await inProcess(disk, {}, async ({ harness, settle }) => {
			await settle();
			const state = await runtime.instance(harness, coordinator.conversationId).state(context);
			expect(state.marking[outbox.id]).toStrictEqual(["route"]);
			expect(state.activeFirings).toStrictEqual({});
			const workers = await workersOf(job);
			expect(workers).toHaveLength(1);
			expect(await disk.memory.document(receipt, "current", context)).toMatchObject({
				deltasSinceBase: 1,
				value: { initialized: true, worker: workers[0]?.id },
			});
		});
	});

	test("aborts a pending default worker without publishing its route", async () => {
		const job = await interruptedRoute("launch");
		const { runtime, disk, coordinator, id } = job;
		const [worker] = await workersOf(job);
		if (worker?.state.status !== "pending") throw new Error("expected pending route worker");
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const instance = runtime.instance(harness, coordinator.conversationId);
			const before = await instance.state(context);
			expect(await instance.abort(id, context)).toBe("marked");
			await settle();
			expect((await harness.getTask(worker.id, context))?.state.outcome).toStrictEqual({ status: "aborted" });
			expect((await harness.getTask(coordinator.id, context))?.state.outcome).toStrictEqual({ status: "aborted" });
			expect(await instance.state(context)).toStrictEqual(before);
		});
	});

	test.each<[string, JsonObject]>([
		["transition", { transition: "ship" }],
		["start time", { startedAt: 10 }],
		["binding", { binding: { x: "b" } }],
	])("refuses launch when the coordinator and reservation disagree on the %s", async (_field, change) => {
		const job = await interruptedRoute("reservation");
		const { coordinator } = job;
		replaceTask(job.disk, coordinator, { ...coordinator, input: { ...taskInput(coordinator), ...change } });
		await expectLaunchFault(job, `coordinator ${String(coordinator.id)} does not match active firing ${job.id}`);
	});

	test("refuses launch when the stored transition has no execution", async () => {
		const job = await interruptedRoute("reservation");
		const { coordinator } = job;
		replaceTask(job.disk, coordinator, {
			...coordinator,
			input: { ...taskInput(coordinator), transition: "missing" },
		});
		await expectLaunchFault(job, "no execution runs missing");
	});

	test.each(["missing", "already used"])("refuses launch when the receipt is %s", async (defect) => {
		const job = await interruptedRoute("reservation");
		if (defect === "missing") {
			job.disk.memory.prepareCommit([{ type: "document.retire", id: await launchReceiptId(job) }]).apply();
		} else {
			await changeReceipt(job, job.coordinator.id);
		}
		await expectLaunchFault(job, `inconsistent launch for ${job.id}`);
	});

	test("refuses settlement when the launch receipt no longer names the checkpoint worker", async () => {
		const job = await heldJob("sleeping");
		finishWorker(job, { variant: "ok", value: "worker" });
		await changeReceipt(job, null);
		await expectCoordinatorFault(job, `inconsistent execution for ${job.id}`);
	});

	test("refuses premature settlement while the recorded worker still sleeps", async () => {
		const job = await heldJob("sleeping");
		const { coordinator, disk } = job;
		if (coordinator.state.status !== "waiting") throw new Error("expected a coordinator waiting on its worker");
		replaceTask(disk, coordinator, {
			...coordinator,
			state: { status: "pending", checkpoint: coordinator.state.checkpoint },
		});
		await expectCoordinatorFault(job, `execution of ${job.id} has not ended`);
	});

	test("refuses settlement when the active firing names another coordinator", async () => {
		const job = await heldJob("sleeping");
		finishWorker(job, { variant: "ok", value: "worker" });
		await inProcess(job.disk, {}, async ({ harness }) => {
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, job.coordinator.conversationId);
				const active = draft.activeFirings[job.id];
				if (!active) throw new Error("expected active firing");
				active.coordinatorTaskId = job.worker.id;
			}, context);
		});
		await expectCoordinatorFault(
			job,
			`coordinator ${String(job.coordinator.id)} does not match active firing ${job.id}`,
		);
	});

	test("rejects abort, resolution and settlement on a different graph even without a worker result", async () => {
		const job = await heldJob("sleeping");
		const { disk, runtime, coordinator, id } = job;
		const message = "the instance is pinned to graph version other, not coord-resolve";
		await inProcess(disk, {}, async ({ harness }) => {
			await harness.commit(async (tx) => {
				(await tx.doc(netInstanceRecord, coordinator.conversationId)).graphVersion = "other";
			}, context);
			const instance = runtime.instance(harness, coordinator.conversationId);
			await expect(instance.abort(id, context)).rejects.toThrow(message);
			await expect(instance.resolve(id, { variant: "ok", value: "fixed" }, context)).rejects.toThrow(message);
		});
		await expectCoordinatorFault(job, message);
	});
});

describe("per-firing coordinator lifecycle and explicit resolution", () => {
	test("refuses resolve while coordinator/worker are live and accepts valid resolve once both are terminal", async () => {
		const entered = Promise.withResolvers<undefined>();
		const gate = Promise.withResolvers<undefined>();
		const { runtime, disk } = jobRuntime(
			net,
			immediateExecution(jobHandler, async () => {
				entered.resolve(undefined);
				await gate.promise;
				throw new Error("worker failed without result");
			}),
		);

		await inProcess(disk, {}, async (proc) => {
			proc.onBeforeClose(() => {
				gate.resolve(undefined);
			});
			const cid = (await proc.harness.root(context)).id;
			const inst = runtime.instance(proc.harness, cid);
			await inst.initialize({ [inbox.id]: ["a"] }, context);
			proc.harness.resume();
			await entered.promise;

			const [active] = await inst.inFlight(context);
			expect(active).toBeDefined();
			if (active === undefined) throw new Error("expected active firing");

			const before = await inst.state(context);
			await expect(inst.resolve(active.id, { variant: "ok", value: "a" }, context)).rejects.toThrow(
				/coordinator.*has not ended/,
			);
			expect(await inst.state(context)).toStrictEqual(before);

			gate.resolve(undefined);
			await proc.settle();

			// Worker faulted without result, so active firing remains held; invalid result is rejected.
			await expect(inst.resolve(active.id, { variant: "missing", value: "a" }, context)).rejects.toThrow(
				"invalid result",
			);
			expect(await inst.state(context)).toStrictEqual(before);
			const resolved = await inst.resolve(active.id, { variant: "ok", value: "repaired" }, context);
			expect(resolved.outputs).toHaveLength(1);
			expect((await inst.state(context)).marking[outbox.id]).toStrictEqual(["repaired"]);
			expect(await inst.inFlight(context)).toStrictEqual([]);
		});
	});

	test.each<Defect>([
		["is missing", () => undefined],
		["belongs to another conversation", ({ coordinator, other }) => ({ ...coordinator, conversationId: other })],
		["has another task kind", ({ coordinator, worker }) => ({ ...coordinator, kind: worker.kind })],
		["has no input", ({ coordinator }) => ({ ...coordinator, input: null })],
		["names another firing", changedInput({ id: "job/2" })],
		["names another transition", changedInput({ transition: "ship" })],
		["has another start time", changedInput({ startedAt: 10 })],
		["has no binding", ({ coordinator, input: { binding: _binding, ...input } }) => ({ ...coordinator, input })],
		["has another binding", changedInput({ binding: { x: "b" } })],
	])("refuses abort and resolution when the coordinator %s", async (_issue, change) => {
		const job = await heldJob("faulted");
		const record = change(job);
		replaceTask(job.disk, job.coordinator, record);
		const reason = record === undefined ? "missing coordinator task" : "inconsistent coordinator task record";
		await expectRefusal(job, `${reason} for firing ${job.id}`, "abort and resolve");
	});

	test.each<Defect>([
		["is missing", () => undefined],
		["has no owner", ({ worker: { owner: _owner, ...worker } }) => worker],
		["belongs to another conversation", ({ worker, other }) => ({ ...worker, conversationId: other })],
		["has another input", ({ worker, input }) => ({ ...worker, input: { ...input, binding: { x: "b" } } })],
	])("refuses resolution when the recorded worker %s", async (_issue, change) => {
		const job = await heldJob("faulted");
		replaceTask(job.disk, job.worker, change(job));
		await expectRefusal(job, "native execution record");
	});

	test("refuses resolution when the worker names another owner", async () => {
		const job = await heldJob("faulted");
		const owner = await job.disk.memory.mintId<TaskId>();
		replaceTask(job.disk, job.worker, { ...job.worker, owner });
		await expectRefusal(job, "native execution record");
	});

	test("refuses resolution when the coordinator has ended but the worker still sleeps", async () => {
		const job = await heldJob("faulted");
		replaceTask(job.disk, job.worker, job.sleeping);
		await expectRefusal(job, /execution.*has not ended/);
	});

	test("refuses resolution when the launch receipt is missing", async () => {
		const job = await heldJob("faulted");
		const id = await launchReceiptId(job);
		job.disk.memory.prepareCommit([{ type: "document.retire", id }]).apply();
		await expectRefusal(job, "missing native launch receipt");
	});

	test("refuses resolution when the launch receipt names the coordinator instead of its worker", async () => {
		const job = await heldJob("faulted");
		await changeReceipt(job, job.coordinator.id);
		await expectRefusal(job, "native execution record");
	});

	test("refuses resolution after the worker ends but before the coordinator settles", async () => {
		const job = await heldJob("sleeping");
		finishWorker(job, { variant: "ok", value: "worker" });
		await expectRefusal(job, /coordinator.*has not ended/);
	});

	test("faults coordinator when worker returns a malformed result envelope and leaves firing resolvable", async () => {
		const malformed: readonly JsonValue[] = [
			"not-an-envelope",
			null,
			{ variant: "ok" },
			{ variant: 1, value: "x" },
			{ variant: "ok", value: "x", extra: true },
		];
		for (const result of malformed) {
			const job = await heldJob("sleeping");
			finishWorker(job, result);
			const { runtime, disk, coordinator, id } = job;
			await inProcess(disk, {}, async ({ harness, settle }) => {
				const inst = runtime.instance(harness, coordinator.conversationId);
				const before = await inst.state(context);
				await settle();
				const outcome = (await harness.getTask(coordinator.id, context))?.state.outcome;
				expect(outcome?.status, JSON.stringify(result)).toBe("faulted");
				if (outcome?.status === "faulted") expect(outcome.error.message).toContain("invalid result envelope");
				expect(await inst.state(context)).toStrictEqual(before);
				await inst.resolve(id, { variant: "ok", value: "fixed" }, context);
				expect((await inst.state(context)).marking[outbox.id]).toStrictEqual(["fixed"]);
			});
		}
	});
});

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type Reservation = {
	readonly runtime: Runtime;
	readonly disk: Disk;
	readonly id: string;
	readonly coordinator: StoredTask;
};
type Job = Reservation & {
	readonly worker: StoredTask;
	readonly sleeping: StoredTask;
	readonly other: ConversationId;
	readonly input: JsonObject;
};
type Defect = [string, (job: Job) => StoredTask | undefined];

function changedInput(change: JsonObject): (job: Job) => StoredTask {
	return ({ coordinator, input }) => ({ ...coordinator, input: { ...input, ...change } });
}

function taskInput(task: StoredTask): JsonObject {
	const { input } = task;
	if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("expected task input");
	return input;
}

async function storedTask(disk: Disk, id: TaskId): Promise<StoredTask> {
	const task = await disk.memory.task(id, context);
	if (task === undefined) throw new Error(`missing task ${String(id)}`);
	return task;
}

async function interruptedRoute(after: "reservation" | "launch"): Promise<Reservation> {
	const { disk, runtime } = jobRuntime({
		places: [inbox, outbox],
		transitions: ["route", "ship"].map((name) => ({
			id: transitionId(name),
			variables: jobHandler.variables,
			guard: () => true,
			inputs: jobHandler.inputs,
			outputs: [{ place: outbox, expression: () => [name] }],
		})),
	});
	const { crashAfterCommit, status } =
		after === "reservation" ? { crashAfterCommit: 3, status: "pending" } : { crashAfterCommit: 6, status: "waiting" };
	const end = await inProcess(disk, { crashAfterCommit }, async ({ harness, settle }) => {
		const instance = runtime.instance(harness, (await harness.root(context)).id);
		await instance.initialize({ [inbox.id]: ["a"] }, context);
		await settle();
	});
	expect(end).toBe("crashed");
	const active = disk.checkedHistory().at(-1)?.activeFirings["route/1"];
	if (!active) throw new Error("expected route reservation");
	const tasks = await disk.memory.scanTasks({}, 10, undefined, context);
	const coordinator = tasks.items.find(({ id }) => id === active.coordinatorTaskId);
	if (!coordinator) throw new Error("expected route coordinator");
	expect(coordinator.state.status).toBe(status);
	return { disk, runtime, coordinator, id: active.id };
}

async function workersOf({ disk, coordinator }: Reservation): Promise<readonly StoredTask[]> {
	const tasks = await disk.memory.scanTasks({ conversationId: coordinator.conversationId }, 10, undefined, context);
	return tasks.items.filter((task) => task.owner === coordinator.id);
}

async function expectLaunchFault(job: Reservation, message: string): Promise<void> {
	await expectCoordinatorFault(job, message);
	expect(await workersOf(job)).toStrictEqual([]);
}

async function expectCoordinatorFault({ disk, coordinator }: Reservation, message: string): Promise<void> {
	await inProcess(disk, {}, async ({ harness, settle }) => {
		const before = await harness.snapshot(netInstanceRecord, coordinator.conversationId, context);
		await settle();
		expect((await harness.getTask(coordinator.id, context))?.state.outcome).toMatchObject({
			status: "faulted",
			error: { message },
		});
		expect(await harness.snapshot(netInstanceRecord, coordinator.conversationId, context)).toStrictEqual(before);
	});
}

async function changeReceipt(job: Reservation, worker: TaskId | null): Promise<void> {
	const id = await launchReceiptId(job);
	const { memory } = job.disk;
	const receipt = await memory.document(id, "current", context);
	if (!receipt) throw new Error("expected launch receipt");
	const value = { ...receipt.value, worker };
	memory
		.prepareCommit([{ type: "document.change", id, content: { kind: "base", version: receipt.version, value } }])
		.apply();
}

async function heldJob(stop: "sleeping" | "faulted"): Promise<Job> {
	const task = defineTask<ExecutionInput, { readonly phase: "run" | "fail" }, HandlerResult>({
		name: `coord-worker:${randomUUID()}`,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: (_running, rt, ctx) => rt.sleepUntil(100, { phase: "fail" }, ctx),
			fail: () => {
				throw new Error("worker failed without result");
			},
		},
		abort: (_running, rt, ctx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	const { runtime, disk } = jobRuntime(net, execution(jobHandler, task));
	const { harness, runReady, settle, close } = await disk.open();
	try {
		const cid = (await harness.root(context)).id;
		const other = (await harness.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
		const inst = runtime.instance(harness, cid);
		await inst.initialize({ [inbox.id]: ["a"] }, context);
		await runReady();
		const [sleeping] = (
			await disk.memory.scanTasks({ conversationId: cid, status: "sleeping" }, 1, undefined, context)
		).items;
		if (sleeping?.owner === undefined) throw new Error("expected sleeping worker");
		if (stop === "faulted") await settle();
		const coordinator = await storedTask(disk, sleeping.owner);
		const worker = await storedTask(disk, sleeping.id);
		const input = taskInput(coordinator);
		if (typeof input.id !== "string") throw new Error("expected firing id");
		return { runtime, disk, id: input.id, input, coordinator, worker, sleeping, other };
	} finally {
		await close();
	}
}

async function launchReceiptId(job: Reservation): Promise<DocumentId> {
	const { memory } = job.disk;
	const receipt = await memory.findDocument(
		{
			kind: "petrus.native-launch",
			key: String(job.coordinator.id),
			scope: { kind: "conversation", conversationId: job.coordinator.conversationId },
		},
		"current",
		context,
	);
	if (receipt === undefined) throw new Error("expected launch receipt");
	return receipt.id;
}

function finishWorker({ disk, worker }: Job, result: JsonValue): void {
	const { memos: _memos, ...record } = worker;
	const value: StoredTask = {
		...record,
		state: { status: "terminal", outcome: { status: "completed", result } },
		endedAt: disk.clock.now(),
	};
	disk.memory.prepareCommit([{ type: "task", value }]).apply();
}

function replaceTask(disk: Disk, task: StoredTask, replacement: StoredTask | undefined): void {
	if (replacement !== undefined) {
		disk.memory.prepareCommit([{ type: "task", value: replacement }]).apply();
		return;
	}
	// Durable has no task deletion operation. Simulate a missing row on reopen.
	const read = disk.memory.task.bind(disk.memory);
	disk.memory.task = (id, ctx) => (id === task.id ? Promise.resolve(undefined) : read(id, ctx));
}

async function expectRefusal(
	{ disk, runtime, id, coordinator }: Job,
	reason: string | RegExp,
	operation: "abort and resolve" | "resolve" = "resolve",
): Promise<void> {
	await inProcess(disk, {}, async ({ harness }) => {
		const inst = runtime.instance(harness, coordinator.conversationId);
		const before = await inst.state(context);
		expect(before.activeFirings[id]).toBeDefined();
		if (operation === "abort and resolve") {
			const abort = inst.abort(id, context);
			await expect(abort).rejects.toThrow(BrokenNetInstance);
			await expect(abort).rejects.toThrow(reason);
			expect(await inst.state(context)).toStrictEqual(before);
		}
		const resolve = inst.resolve(id, { variant: "ok", value: "fixed" }, context);
		if (operation === "abort and resolve") await expect(resolve).rejects.toThrow(BrokenNetInstance);
		await expect(resolve).rejects.toThrow(reason);
		expect(await inst.state(context)).toStrictEqual(before);
	});
}
