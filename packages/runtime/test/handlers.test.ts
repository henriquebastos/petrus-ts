import fc from "fast-check";
import { markingOfIndexed, transitionId } from "@petrus/petri-net";
import { describe, expect, onTestFinished, test } from "vitest";
import type {
	Complete,
	Execution,
	HandlerTransition,
	NetInstance,
	NetInstanceState,
	Operation,
	Reserve,
	RuntimeOptions,
} from "../src/index.ts";
import { createRuntime } from "../src/index.ts";
import { BrokenNetInstance } from "../src/net-instance.ts";
import { viewOf } from "../src/net-instance-view.ts";
import {
	admitCompletion,
	hostBatchProblems,
	operationsFromReserves,
	operationsInFlight,
	startedOperation,
	startedOperations,
} from "../src/operations.ts";
import type { BrokenRun } from "./broken-instance.ts";
import { afterEnqueue, brokenRun, lostPlace, otherNet, restlessJobsNet, shiftedLog } from "./broken-instance.ts";
import type { Disk, Process, TestClock } from "./disk.ts";
import { context, createClock, createDisk } from "./disk.ts";
import type { Service } from "./handler-properties.ts";
import {
	createService,
	finished,
	firstBatch,
	handlerFaultProperty,
	handlerRaceProperty,
	jobsNet,
	jobsOptions,
	plainJobsNet,
	queue,
	receipts,
	refused,
	slots,
	work,
} from "./handler-properties.ts";
import { immediateExecution } from "./native-execution.ts";
import { lastState } from "./properties.ts";

const handlersMap = new Map([[work.id, work]]);

type Opened = {
	readonly disk: Disk;
	readonly process: Process;
	readonly instance: NetInstance;
	readonly service: Service;
};

/**
 * A runtime of the jobs net in the root conversation of a new process, with the service's handler unless `overrides`
 * names others; the test closes its Harness.
 */
async function opened(
	overrides: (service: Service) => Partial<RuntimeOptions> = () => ({}),
	clock: TestClock = createClock(),
): Promise<Opened> {
	const service = createService(() => disk.history());
	const runtime = createRuntime({ ...jobsOptions(service, clock), ...overrides(service) });
	const disk: Disk = createDisk([runtime.extension], clock);
	const process = await disk.open();
	onTestFinished(() => process.harness.close(context));
	const instance = runtime.instance(process.harness, (await process.harness.root(context)).id);
	return { disk, process, instance, service };
}

const started: Reserve = {
	kind: "reserve",
	opId: "work/0",
	transition: work.id,
	binding: { j: "j1", s: "slot" },
	at: 7,
};

describe("operations", () => {
	const secondReserve: Reserve = {
		kind: "reserve",
		opId: "work/3",
		transition: work.id,
		binding: { j: "j2", s: "slot" },
		at: 7,
	};
	const log = [
		started,
		{ kind: "occurrence", transition: transitionId("other"), binding: {}, at: 7 },
		{ kind: "ingress", requestId: "delivery-1", tokens: {}, at: 7 },
		secondReserve,
	] as const;

	test("names each operation by its reserve opId and position in the log", () => {
		expect(startedOperations(log)).toStrictEqual([
			{ id: "work/0", transition: work.id, binding: { j: "j1", s: "slot" } },
			{ id: "work/3", transition: work.id, binding: { j: "j2", s: "slot" } },
		]);
		expect(operationsFromReserves([secondReserve])).toStrictEqual([
			{ id: "work/3", transition: work.id, binding: { j: "j2", s: "slot" } },
		]);
		expect(operationsFromReserves([])).toStrictEqual([]);
	});

	test("finds a started operation by the log index in its id, and nothing for an id of no started operation", () => {
		const view = viewOf({ marking: {}, log });
		expect(startedOperation(view, "work/3")).toStrictEqual({
			id: "work/3",
			transition: work.id,
			binding: { j: "j2", s: "slot" },
		});
		const unknown = ["other/1", "work/1", "work/2", "other/0", "work/03", "work/9", "work"];
		expect(unknown.map((id) => startedOperation(view, id))).toStrictEqual(unknown.map(() => undefined));
	});

	test("an operation is in flight until the log holds its completion", () => {
		const completed: Complete = {
			kind: "complete",
			opId: "work/0",
			transition: work.id,
			variant: "done",
			value: "receipt 1",
			at: 8,
		};
		expect(operationsInFlight([...log, completed]).map((operation) => operation.id)).toStrictEqual(["work/3"]);
	});

	test("completes an operation directly to its variant outputs; the first completion wins", () => {
		const state: NetInstanceState = { marking: {}, log: [started] };
		const value = { variant: "done", value: "receipt 1" };
		const completion: Complete = {
			kind: "complete",
			opId: "work/0",
			transition: work.id,
			variant: "done",
			value: "receipt 1",
			at: 9,
		};
		const admitted = admitCompletion(plainJobsNet, handlersMap, viewOf(state), "work/0", value, 9);
		expect(
			admitted.kind === "applied" && {
				kind: admitted.kind,
				completion: admitted.completion,
				marking: markingOfIndexed(admitted.indexed),
			},
		).toStrictEqual({
			kind: "applied",
			completion,
			marking: { [finished.id]: ["j1"], [receipts.id]: ["receipt 1"], [slots.id]: ["slot"] },
		});
		const later = viewOf({ marking: state.marking, log: [started, completion] });
		expect(
			admitCompletion(plainJobsNet, handlersMap, later, "work/0", { variant: "refused", value: "refused" }, 10),
		).toStrictEqual({ kind: "repeated", completion });
	});

	test("refuses a completion for an unknown operation, missing handler, bad binding, or undeclared result", () => {
		const state: NetInstanceState = { marking: {}, log: [started] };
		expect(() =>
			admitCompletion(plainJobsNet, handlersMap, viewOf(state), "work/1", { variant: "done", value: "receipt" }, 9),
		).toThrow(new BrokenNetInstance("no operation work/1 has started"));
		expect(() =>
			admitCompletion(plainJobsNet, new Map(), viewOf(state), "work/0", { variant: "done", value: "receipt" }, 9),
		).toThrow(new BrokenNetInstance("no handler work in net"));

		const badReserve: Reserve = { kind: "reserve", opId: "work/0", transition: work.id, binding: {}, at: 7 };
		expect(() =>
			admitCompletion(
				plainJobsNet,
				handlersMap,
				viewOf({ marking: {}, log: [badReserve] }),
				"work/0",
				{ variant: "done", value: "receipt 1" },
				9,
			),
		).toThrow(
			new BrokenNetInstance("cannot complete work/0: work: variable j has no value; work: variable s has no value"),
		);

		const otherCompletion = {
			kind: "complete" as const,
			opId: "work/99",
			transition: work.id,
			variant: "done",
			value: "receipt 99",
			at: 8,
		};
		expect(viewOf({ marking: {}, log: [started, otherCompletion] }).completionOf("work/0")).toBeUndefined();

		const message = "invalid result for work/0: work: unknown variant lost";
		expect(() =>
			admitCompletion(plainJobsNet, handlersMap, viewOf(state), "work/0", { variant: "lost", value: null }, 9),
		).toThrow(message);
		const recorded = admitCompletion(
			plainJobsNet,
			handlersMap,
			viewOf(state),
			"work/0",
			{ variant: "refused", value: "refused" },
			9,
		);
		const later = viewOf({ marking: state.marking, log: [started, recorded.completion] });
		expect(() =>
			admitCompletion(plainJobsNet, handlersMap, later, "work/0", { variant: "lost", value: null }, 10),
		).toThrow(message);
	});

	test("a host's batch may not use a reserved completion or start-limit request id prefix", () => {
		expect(hostBatchProblems({ requestId: "c:work/0", tokens: {} })).toStrictEqual([
			"the request id uses a prefix reserved for completions or start-limit increases",
		]);
		expect(hostBatchProblems({ requestId: "start-limit:5", tokens: {} })).toStrictEqual([
			"the request id uses a prefix reserved for completions or start-limit increases",
		]);
		expect(hostBatchProblems({ requestId: "delivery-1", tokens: { [queue.id]: ["j1"] } })).toStrictEqual([]);
	});
});

describe("createRuntime with handlers, examples", () => {
	const binding = { j: "j1", s: "slot" };
	const operation = { id: "work/1", transition: work.id, binding };

	test("reconciles declared net.handlers 1-to-1 with executions", () => {
		const service = createService(() => []);
		const clock = createClock();
		const base = jobsOptions(service, clock);

		// Exact match succeeds and preserves the authored net.
		const matched = createRuntime({ ...base, net: plainJobsNet });
		expect(matched.net).toBe(plainJobsNet);

		// Missing execution for a declared handler throws.
		expect(() => createRuntime({ ...base, net: plainJobsNet, executions: [] })).toThrow(
			"handler work in net.handlers has no matching execution",
		);

		// Extra execution not in net.handlers throws.
		expect(() => createRuntime({ ...base, net: { ...jobsNet, handlers: [] } })).toThrow(
			"execution for work has no matching handler in net.handlers",
		);

		// Duplicate execution for the same handler throws.
		expect(() =>
			createRuntime({ ...base, net: plainJobsNet, executions: [service.execution, service.execution] }),
		).toThrow("duplicate execution for handler work");

		// Mismatched handler object reference throws.
		const clone: HandlerTransition = { ...work };
		expect(() => createRuntime({ ...base, net: { ...jobsNet, handlers: [clone] } })).toThrow(
			"execution for work does not match the handler transition declared in net.handlers",
		);
	});

	test("an enqueue reserves an operation and creates its task in one commit; the task runs, completes and steps until quiet", async () => {
		const { disk, process, instance, service } = await opened(undefined, createClock(5));
		const { fired, reserved } = await instance.enqueue(firstBatch(["j1"]), context);
		expect(fired).toStrictEqual([]);
		expect(reserved).toStrictEqual([{ kind: "reserve", opId: "work/1", transition: work.id, binding, at: 5 }]);
		expect(await instance.inFlight(context)).toStrictEqual([operation]);
		const { tasks } = await process.harness.inspect(context);
		expect(tasks.map(({ record }) => [record.kind, record.input])).toStrictEqual([
			["petrus.coordinator.boundary-v1:jobs", { ...operation, startedAt: 5 }],
		]);
		expect(service.calls().size).toBe(0);
		await process.settle();
		expect(lastState(disk.history()).log.slice(2)).toStrictEqual([
			{
				kind: "complete",
				opId: "work/1",
				transition: work.id,
				variant: "done",
				value: 'receipt "j1" run 1',
				at: 5,
			},
		]);
		expect(await instance.state(context)).toMatchObject({
			marking: { [slots.id]: ["slot", "slot"], [finished.id]: ["j1"], [receipts.id]: ['receipt "j1" run 1'] },
		});
		expect(await instance.inFlight(context)).toStrictEqual([]);
		expect(disk.history()).toHaveLength(2);
	});

	test("the handler tasks end every operation by the variant that its handler returns", async () => {
		const { process, instance, service } = await opened();
		await instance.enqueue(firstBatch(["j1", "j3"]), context);
		await process.settle();
		expect((await instance.state(context)).marking).toStrictEqual({
			[slots.id]: ["slot", "slot"],
			[finished.id]: ["j1"],
			[receipts.id]: ['receipt "j1" run 1'],
			[refused.id]: ["j3"],
		});
		expect([...service.calls()]).toStrictEqual([
			["work/1", 1],
			["work/2", 1],
		]);
	});

	test("each operation runs the handler of its own transition", async () => {
		const other: HandlerTransition<"j"> = {
			id: transitionId("other"),
			variables: { j: queue.colourSet },
			guard: () => true,
			inputs: [{ place: finished, variables: ["j"] }],
			variants: {
				done: { value: queue.colourSet, outputs: [{ place: refused, expression: (_binding, j) => [j] }] },
			},
		};
		const ran: string[] = [];
		const otherHandler = immediateExecution(other, ({ binding, id }) => {
			ran.push(id);
			return Promise.resolve({ variant: "done", value: binding.j ?? null });
		});
		const { process, instance, service } = await opened((jobs) => ({ executions: [otherHandler, jobs.execution] }));
		await instance.enqueue(firstBatch(["j1"]), context);
		await process.settle();
		expect(ran).toStrictEqual(["other/3"]);
		expect([...service.calls()]).toStrictEqual([["work/1", 1]]);
		expect((await instance.state(context)).marking[refused.id]).toStrictEqual(["j1"]);
	});

	test("two runtimes with their own names run their operations side by side in one Harness", async () => {
		const clock = createClock();
		const services = [createService(() => disk.history()), createService(() => disk.history())] as const;
		const runtimes = [
			createRuntime({ ...jobsOptions(services[0], clock), name: "jobs-a" }),
			createRuntime({ ...jobsOptions(services[1], clock), name: "jobs-b" }),
		] as const;
		const disk: Disk = createDisk(
			runtimes.map((runtime) => runtime.extension),
			clock,
		);
		const process = await disk.open();
		onTestFinished(() => process.harness.close(context));
		const root = await process.harness.root(context);
		const other = await process.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const instances = [
			runtimes[0].instance(process.harness, root.id),
			runtimes[1].instance(process.harness, other.id),
		];
		for (const instance of instances) {
			await instance.enqueue(firstBatch(["j1"]), context);
		}
		await process.settle();
		for (const instance of instances) {
			expect(await instance.inFlight(context)).toStrictEqual([]);
			expect((await instance.state(context)).marking[finished.id]).toStrictEqual(["j1"]);
		}
	});

	test("an uncaught native throw is reported once and holds the binding without retrying", async () => {
		const clock = createClock(100);
		const runs: number[] = [];
		const flaky = immediateExecution(work, () => {
			runs.push(clock.now());
			return Promise.reject(new Error("the service is down"));
		});
		const { disk, process, instance } = await opened(() => ({ executions: [flaky] }), clock);
		await instance.enqueue(firstBatch(["j1"]), context);
		await process.runReady();
		expect(disk.reports()).toStrictEqual([new Error("the service is down")]);
		expect(await instance.inFlight(context)).toStrictEqual([operation]);
		await process.settle();
		expect(runs).toStrictEqual([100]);
		expect((await instance.state(context)).marking).toStrictEqual({ [slots.id]: ["slot"] });
		expect(disk.reports()).toHaveLength(1);
	});

	test("a native task catches its expected outage and explicitly sleeps before retrying", async () => {
		const { disk, process, instance, service } = await opened(undefined, createClock(100));
		await instance.enqueue(firstBatch(["j2"]), context);
		await process.runReady();
		expect([...service.calls()]).toStrictEqual([["work/1", 1]]);
		expect(await instance.inFlight(context)).toHaveLength(1);
		expect(process.harness.wake()).toStrictEqual({ active: false, at: 110 });
		await process.settle();
		expect([...service.calls()]).toStrictEqual([["work/1", 2]]);
		expect((await instance.state(context)).marking).toStrictEqual({
			[slots.id]: ["slot", "slot"],
			[finished.id]: ["j2"],
			[receipts.id]: ['receipt "j2" run 2'],
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("a coordinator whose execution was removed faults once without starting work", async () => {
		const clock = createClock();
		const service = createService(() => []);
		const withHandler = createRuntime(jobsOptions(service, clock));
		const withoutHandler = createRuntime({ ...jobsOptions(service, clock), executions: [] });
		const disk = createDisk([withoutHandler.extension], clock);
		const process = await disk.open();
		onTestFinished(() => process.harness.close(context));
		const root = await process.harness.root(context);
		await withHandler.instance(process.harness, root.id).enqueue(firstBatch(["j1"]), context);
		await process.runReady();
		expect(disk.reports()).toStrictEqual([new Error("no execution runs work")]);
		await process.settle();
		expect(disk.reports()).toHaveLength(1);
		expect(service.calls().size).toBe(0);
	});

	/** A handler task that met a broken instance: it ended faulted with one report of `message`, and committed nothing. */
	function faultedOnce(message: string, inFlight: readonly Operation[]): BrokenRun {
		const reports = [`BrokenNetInstance: ${message}`];
		return { settled: "settled", idle: true, reports, task: "faulted", commits: 0, inFlight };
	}

	test("a handler cycle after a worker result pauses at the durable budget without faulting the worker", async () => {
		const spin: HandlerTransition<"j"> = {
			id: transitionId("spin"),
			variables: { j: finished.colourSet },
			guard: () => true,
			inputs: [{ place: finished, variables: ["j"] }],
			variants: {
				again: { value: finished.colourSet, outputs: [{ place: finished, expression: ({ j }) => [j] }] },
			},
		};
		const spinExec = immediateExecution(spin, ({ binding: b }) =>
			Promise.resolve({ variant: "again", value: b.j ?? null }),
		);
		const { disk, process, instance, service } = await opened((jobs) => ({
			executions: [jobs.execution, spinExec],
			startLimit: 4,
		}));
		await instance.enqueue(firstBatch(["j1"]), context);
		await process.settle();
		expect(await instance.budget(context)).toStrictEqual({ ceiling: 4, used: 4, paused: true });
		expect(await instance.inFlight(context)).toStrictEqual([]);
		expect((await instance.state(context)).marking[finished.id]).toStrictEqual(["j1"]);
		expect([...service.calls()]).toStrictEqual([["work/1", 1]]);
		expect(disk.reports()).toStrictEqual([]);
	});

	test("a pure cycle after a worker result faults once at stepLimit without committing", async () => {
		expect(await brokenRun(createRuntime, restlessJobsNet, afterEnqueue(undefined))).toStrictEqual(
			faultedOnce("the net did not become quiet after 1000 steps", [operation]),
		);
	});

	test("a stored log that names no started operation ends the task faulted, reported once, with nothing committed", async () => {
		expect(await brokenRun(createRuntime, jobsNet, afterEnqueue(shiftedLog))).toStrictEqual(
			faultedOnce("no operation work/1 has started", []),
		);
	});

	test("an instance of another net ends the task faulted, reported once, and the operation stays in flight", async () => {
		expect(await brokenRun(createRuntime, jobsNet, afterEnqueue(otherNet))).toStrictEqual(
			faultedOnce("the conversation holds an instance of the net other, not jobs", [operation]),
		);
	});

	test("a stored marking that does not fit the net ends the task faulted, reported once, and the operation stays in flight", async () => {
		expect(await brokenRun(createRuntime, jobsNet, afterEnqueue(lostPlace))).toStrictEqual(
			faultedOnce("invalid stored marking: marking: place lost is not in the net", [operation]),
		);
	});

	test("aborting a handler task ends it as aborted without running the handler, and its operation stays in flight", async () => {
		const { process, instance, service } = await opened();
		await instance.enqueue(firstBatch(["j1"]), context);
		const [task] = (await process.harness.inspect(context)).tasks;
		if (task === undefined) {
			throw new Error("the enqueue created no task");
		}
		const { id } = task.record;
		expect(await process.harness.abortTask(id, context)).toBe("marked");
		await process.settle();
		expect((await process.harness.getTask(id, context))?.state).toMatchObject({
			status: "terminal",
			outcome: { status: "aborted" },
		});
		expect(service.calls().size).toBe(0);
		expect(await instance.inFlight(context)).toStrictEqual([operation]);
	});

	test("a marked coordinator abort preserves the success its native worker chose before cancellation reached it", async () => {
		let entered = (): void => undefined;
		let finish = (): void => undefined;
		const running = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const slow: Execution = immediateExecution(
			work,
			() =>
				new Promise((resolve) => {
					finish = () => {
						resolve({ variant: "done", value: "receipt late" });
					};
					entered();
				}),
		);
		const { disk, process, instance } = await opened(() => ({ executions: [slow] }));
		await instance.enqueue(firstBatch(["j1"]), context);
		process.harness.resume();
		await running;
		const [task] = (await process.harness.inspect(context)).tasks;
		if (task === undefined) {
			throw new Error("the enqueue created no task");
		}
		const aborted = process.harness.abortTask(task.record.id, context);
		finish();
		expect(await aborted).toBe("marked");
		await process.settle();
		expect((await process.harness.getTask(task.record.id, context))?.state).toMatchObject({
			status: "terminal",
			outcome: { status: "aborted" },
		});
		expect(disk.reports()).toStrictEqual([]);
		expect(await instance.inFlight(context)).toStrictEqual([]);
		expect((await instance.state(context)).marking).toStrictEqual({
			[slots.id]: ["slot", "slot"],
			[finished.id]: ["j1"],
			[receipts.id]: ["receipt late"],
		});
	});

	test("refuses a host batch that uses a reserved completion request id prefix, and commits nothing", async () => {
		const { disk, instance } = await opened();
		await expect(instance.enqueue({ requestId: "c:work/0", tokens: {} }, context)).rejects.toThrow(
			new Error(
				"invalid batch c:work/0: the request id uses a prefix reserved for completions or start-limit increases",
			),
		);
		expect(disk.history()).toStrictEqual([]);
	});

	test("refuses a handler transition whose transition id clashes with a plain transition, and names every problem", () => {
		const service = createService(() => []);
		const clash = {
			...jobsNet,
			transitions: [{ id: work.id, variables: {}, guard: () => true, inputs: [], outputs: [] }],
		};
		expect(() => createRuntime({ ...jobsOptions(service, createClock()), net: clash })).toThrow(
			new Error("invalid net: work: id used 2 times"),
		);
	});
});

describe("createRuntime with handlers, simulation", () => {
	test("each job ends once after a crash before or after any commit, and after the service's outage", async () => {
		await fc.assert(handlerFaultProperty(createRuntime));
	});

	test("each operation runs once, at most two at once, under any order of handler ends and a late batch", async () => {
		await fc.assert(handlerRaceProperty(createRuntime));
	});
});
