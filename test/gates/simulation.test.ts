import fc from "fast-check";
import { expect, test } from "vitest";
import type { SelectionPolicy } from "../../packages/petri-net/src/index.ts";
import { definitionOrder } from "../../packages/petri-net/src/index.ts";
import { createRuntime } from "../../packages/runtime/src/index.ts";
import type { Disk } from "../../packages/runtime/test/disk.ts";
import { context, createClock, createDisk, deliverAndSettle } from "../../packages/runtime/test/disk.ts";
import type { Fault, RuntimeFactory } from "../../packages/runtime/test/properties.ts";
import { crashProperty, everyCommitHeld, lastState, raceProperty } from "../../packages/runtime/test/properties.ts";
import type { Service } from "../../packages/runtime/test/handler-properties.ts";
import {
	createService,
	firstEvents,
	handlerFaultProperty,
	jobsNet,
	jobsOptions,
} from "../../packages/runtime/test/handler-properties.ts";
import { delayFaultProperty } from "../../packages/runtime/test/delay-properties.ts";
import { createEarlyDueRuntime } from "../../fixtures/simulation/early-due-runtime.ts";
import { createLostDueRuntime } from "../../fixtures/simulation/lost-due-runtime.ts";
import { createFromRunRuntime } from "../../fixtures/simulation/from-run-runtime.ts";
import { abortFaultProperty, sleepingAbortProperty } from "../../packages/runtime/test/abort-properties.ts";
import { createDueOnAbortRuntime } from "../../fixtures/simulation/due-on-abort-runtime.ts";
import { createLostAbortRuntime } from "../../fixtures/simulation/lost-abort-runtime.ts";
import { createWrongTaskAbortRuntime } from "../../fixtures/simulation/wrong-task-abort-runtime.ts";
import { createEarlyStartRuntime } from "../../fixtures/simulation/early-start-runtime.ts";
import { createForgetfulRuntime } from "../../fixtures/simulation/forgetful-runtime.ts";
import { createIdBlindRuntime } from "../../fixtures/simulation/id-blind-runtime.ts";
import { createLateTaskRuntime } from "../../fixtures/simulation/late-task-runtime.ts";
import { createSplitCommitRuntime } from "../../fixtures/simulation/split-commit-runtime.ts";
import { createStaleReadRuntime } from "../../fixtures/simulation/stale-read-runtime.ts";
import { createTimedResultRuntime } from "../../fixtures/simulation/timed-result-runtime.ts";
import { createUncaughtThrowRuntime } from "../../fixtures/simulation/uncaught-throw-runtime.ts";
import { createRetryEveryThrowRuntime } from "../../fixtures/simulation/retry-every-throw-runtime.ts";
import { afterEnqueue, brokenRun, otherNet } from "../../packages/runtime/test/broken-instance.ts";

/** The property itself said "inconsistent", so a crash in the harness cannot pass for a found defect. */
const propertyVerdict = "Error: Property failed by returning false";

test("the crash property finds the runtime that acknowledges batches but never writes them", async () => {
	const result = await fc.check(crashProperty(createForgetfulRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("the crash property finds the runtime that admits source events without requesting durable scheduling", async () => {
	const result = await fc.check(crashProperty(createSplitCommitRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("the crash property finds the runtime that adds a batch sent again after a crash twice", async () => {
	const result = await fc.check(crashProperty(createIdBlindRuntime), {
		examples: [[[["j1"]], definitionOrder, { kind: "crashAfterCommit", commit: 1 }]],
	});
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

const afterAcceptance: Fault = { kind: "crashAfterCommit", commit: 1 };
const ignorePolicy: RuntimeFactory = (options) => createRuntime({ ...options, policy: definitionOrder });

test("the crash property rejects definition order when reverse selection should route the job right", async () => {
	const reverse: SelectionPolicy = (enabled) => [...enabled].reverse();
	const scenario: [string[][], SelectionPolicy, Fault] = [[["j1"]], reverse, afterAcceptance];
	expect(await crashProperty(createRuntime).run(scenario)).toBeNull();
	expect(await crashProperty(ignorePolicy).run(scenario)).toStrictEqual({
		error: new Error("jobs reached the wrong destinations (restarts: 1)"),
	});
});

test("the crash property rejects two jobs reserved together under a one-at-a-time policy", async () => {
	const one: SelectionPolicy = (enabled) => enabled.slice(0, 1);
	const scenario: [string[][], SelectionPolicy, Fault] = [[["j1", "j2"]], one, afterAcceptance];
	expect(await crashProperty(createRuntime).run(scenario)).toBeNull();
	expect(await crashProperty(ignorePolicy).run(scenario)).toStrictEqual({
		error: new Error("reservation differs from the selected step: expected 1, got 2 (restarts: 1)"),
	});
});

test("the crash property rejects reversed binding order even when both jobs reach the same destination", async () => {
	const lastJobFirst: SelectionPolicy = (enabled) => enabled.filter((e) => e.transition === "take-left").reverse();
	const scenario: [string[][], SelectionPolicy, Fault] = [[["j1", "j2"]], lastJobFirst, afterAcceptance];
	expect(await crashProperty(createRuntime).run(scenario)).toBeNull();
	expect(await crashProperty(ignorePolicy).run(scenario)).toStrictEqual({
		error: new Error("reservation differs from the selected step at start 1 (restarts: 1)"),
	});
});

test("the scheduler finds the runtime that commits a change made from a read outside the commit", async () => {
	const result = await fc.check(raceProperty(createStaleReadRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

const afterReservation: Fault = { kind: "crashAfterCommit", commit: 3 };

type JobRun = { readonly disk: Disk; readonly service: Service };

async function singleJob(factory: RuntimeFactory, fault?: Fault): Promise<JobRun> {
	const clock = createClock();
	const service = createService(() => disk.history());
	const runtime = factory(jobsOptions(service, clock));
	const disk = createDisk([runtime.extension], clock);
	const faults = fault === undefined ? {} : { [fault.kind]: fault.commit };
	const opened = await deliverAndSettle(disk, faults, runtime, "first", firstEvents(["j1"]));
	expect(opened).toHaveLength(fault === undefined ? 1 : 2);
	expect(everyCommitHeld(jobsNet, disk.checkedHistory())).toBe(true);
	return { disk, service };
}

function expectSettled(disk: Disk, service: Service): void {
	const final = lastState(disk.history());
	expect(final.activeFirings).toStrictEqual({});
	expect(final.marking).toStrictEqual({ slots: ["slot", "slot"], finished: ["j1"], receipts: ['receipt "j1" run 1'] });
	expect([...service.effects()]).toStrictEqual([["work/4", "j1"]]);
}

test("the worker first calls the service after reservation commits", async () => {
	const { disk, service } = await singleJob(createRuntime);
	expect(service.early()).toStrictEqual([]);
	expect([...service.calls()]).toStrictEqual([["work/4", 1]]);
	expect(disk.reports()).toStrictEqual([]);
	expectSettled(disk, service);
});

test("the fault property finds the runtime that runs a handler before the commit that starts it lands", async () => {
	const { disk, service } = await singleJob(createEarlyStartRuntime);
	expect(service.early()).toStrictEqual(["work/4"]);
	expect([...service.calls()]).toStrictEqual([["work/4", 2]]);
	expect(disk.reports()).toStrictEqual([]);
	expectSettled(disk, service);
	expect(await handlerFaultProperty(createEarlyStartRuntime).run([["j1"], afterReservation])).toStrictEqual({
		error: new Error("the service ran before reservation committed: work/4"),
	});
});

test("the late coordinator settles without a crash", async () => {
	const { disk, service } = await singleJob(createLateTaskRuntime);
	expect(disk.reports()).toStrictEqual([]);
	expect(disk.history().map(({ lastChange, budget }) => [lastChange?.kind, budget.ceiling])).toStrictEqual([
		["external", 100],
		["reserve", 100],
		["budget", 101],
		["complete", 101],
	]);
	expectSettled(disk, service);
});

test("the late coordinator settles if the crash precedes reservation or follows coordinator creation", async () => {
	for (const commit of [2, 4]) {
		const { disk, service } = await singleJob(createLateTaskRuntime, { kind: "crashAfterCommit", commit });
		expectSettled(disk, service);
	}
});

test("an atomic coordinator survives a crash after reservation", async () => {
	const { disk, service } = await singleJob(createRuntime, afterReservation);
	expectSettled(disk, service);
});

test("a crash finds the runtime that creates the coordinators of reserved firings in a second commit", async () => {
	const { disk, service } = await singleJob(createLateTaskRuntime, afterReservation);
	const final = lastState(disk.history());
	expect(final.lastChange).toMatchObject({ kind: "reserve", started: ["work/4"] });
	expect(Object.keys(final.activeFirings)).toStrictEqual(["work/4"]);
	expect(service.calls().size).toBe(0);
	const tasks = await disk.memory.scanTasks({}, 2, undefined, context);
	expect(tasks.items).toMatchObject([
		{ kind: "petrus.scheduler.scheduled-v1:jobs", state: { status: "terminal", outcome: { status: "completed" } } },
	]);
	expect(await handlerFaultProperty(createLateTaskRuntime).run([["j1"], afterReservation])).toStrictEqual({
		error: new Error("reserved firing work/4 never reached the service"),
	});
});

test("the fault property finds the runtime that records a result under a request id that is not the operation's", async () => {
	expect(await handlerFaultProperty(createRuntime).run([["j1"], afterReservation])).toBeNull();
	const result = await handlerFaultProperty(createTimedResultRuntime).run([["j1"], afterReservation]);
	expect(result).toMatchObject({
		error: {
			name: "AggregateError",
			message: "unreadable committed net revisions",
			errors: [{ name: "BrokenNetInstance", message: "firing ID work/4@0 is inconsistent with the firing counter" }],
		},
	});
});

test("the outage finds the runtime that drops the authored task's explicit retry", async () => {
	const result = await fc.check(handlerFaultProperty(createUncaughtThrowRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("an instance of another net finds the runtime whose handler task retries a broken net instance for ever", async () => {
	const run = await brokenRun(createRetryEveryThrowRuntime, jobsNet, afterEnqueue(otherNet));
	expect({ settled: run.settled, idle: run.idle, reports: run.reports.length, task: run.task }).toStrictEqual({
		settled: "Error: the tasks still sleep after 1000 clock moves",
		idle: false,
		reports: 1000,
		task: "sleeping",
	});
});

test("the delay property finds the runtime that records a delayed result at once", async () => {
	const result = await fc.check(delayFaultProperty(createEarlyDueRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("the delay property finds the runtime whose due phase ends the task without the result", async () => {
	const result = await fc.check(delayFaultProperty(createLostDueRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("an outage after a crash finds the runtime that counts a delay from the handler's run", async () => {
	const result = await fc.check(delayFaultProperty(createFromRunRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});

test("an abort finds the runtime whose aborted task ends without its result", async () => {
	const result = await fc.check(abortFaultProperty(createLostAbortRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: "Error: settlement lost or replaced the native worker's result",
	});
});

test("an abort of a sleeping task finds the runtime that records the delayed result instead", async () => {
	const result = await fc.check(sleepingAbortProperty(createDueOnAbortRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: "Error: settlement lost or replaced the native worker's result",
	});
});

test("two operations in flight find the runtime that aborts a task other than the one named", async () => {
	const result = await fc.check(abortFaultProperty(createWrongTaskAbortRuntime));
	expect({ failed: result.failed, reason: String(result.errorInstance) }).toStrictEqual({
		failed: true,
		reason: propertyVerdict,
	});
});
