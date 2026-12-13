import fc from "fast-check";
import type { Binding, Token, Transition } from "@petrus/petri-net";
import {
	addTokensIndexed,
	enabledElements,
	enabledElementsIndexed,
	fire,
	indexMarking,
	markingOfIndexed,
	markingProblems,
	netProblems,
	placeId,
	tokenKey,
	transitionId,
} from "@petrus/petri-net";
import { describe, expect, onTestFinished, test } from "vitest";
import type {
	Execution,
	HandlerTransition,
	Ingress,
	NetInstance,
	NetInstanceState,
	Operation,
	RuntimeOptions,
} from "../src/index.ts";
import { busyPlaceId, createRuntime, resultPlaceId, withHandlers } from "../src/index.ts";
import { resultToken } from "../src/handlers.ts";
import {
	admitResult,
	hostBatchProblems,
	operationsInFlight,
	operationsStartedFrom,
	startedOperation,
	startedOperations,
} from "../src/operations.ts";
import { viewOf } from "../src/net-instance-view.ts";
import { BrokenNetInstance } from "../src/net-instance.ts";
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
import { lastState } from "./properties.ts";
import { immediateExecution } from "./native-execution.ts";

const busy = busyPlaceId(work.id);
const result = resultPlaceId(work.id);
const handlerIds = new Set([work.id]);

function transitionOf(id: string): Transition {
	const found = plainJobsNet.transitions.find((transition) => transition.id === transitionId(id));
	if (found === undefined) {
		throw new Error(`no transition ${id}`);
	}
	return found;
}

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

const started = { kind: "occurrence", transition: work.id, binding: { j: "j1", s: "slot" }, at: 7 } as const;

describe("withHandlers", () => {
	test("the start keeps the read and inhibitor arcs", () => {
		const checked: HandlerTransition<"j" | "s"> = {
			...work,
			inputs: [{ place: queue, variables: ["j"] }],
			reads: [{ place: slots, variables: ["s"] }],
			inhibitors: [{ place: refused, expression: ({ j }) => [j] }],
		};
		const net = withHandlers(jobsNet, [checked]);
		expect(netProblems(net)).toStrictEqual([]);
		const binding = { j: "j1", s: "slot" };
		const initial = firstBatch(["j1"]).tokens;
		expect(enabledElements(net, { [queue.id]: ["j1"] })).toStrictEqual([]);
		expect(enabledElements(net, { ...initial, [refused.id]: ["j1"] })).toStrictEqual([]);
		expect(enabledElements(net, initial)).toStrictEqual([{ transition: work.id, binding }]);
		const [start, end] = net.transitions;
		if (start === undefined || end === undefined) throw new Error("missing work transitions");
		expect(fire(start, binding, initial)).toStrictEqual({
			ok: true,
			value: { [slots.id]: ["slot", "slot"], [busy]: [binding] },
		});
		const done = resultToken(binding, { variant: "done", value: "receipt 1" });
		// Both tests now fail, but the work has already started.
		const changed = { [busy]: [binding], [result]: [done], [refused.id]: ["j1"] };
		expect(fire(end, { busy: binding, result: done }, changed).ok).toBe(true);
	});

	test("makes a handler transition a start transition, a busy place, a result place and an end per variant", () => {
		expect(plainJobsNet.places.map((place) => place.id)).toStrictEqual([
			...jobsNet.places.map((place) => place.id),
			placeId("work:busy"),
			placeId("work:result"),
		]);
		expect(plainJobsNet.transitions.map((transition) => transition.id)).toStrictEqual([
			transitionId("work"),
			transitionId("work:done"),
			transitionId("work:refused"),
		]);
		expect(netProblems(plainJobsNet)).toStrictEqual([]);
		expect(withHandlers(jobsNet, [])).toStrictEqual(jobsNet);
	});

	test("the start puts the binding on the busy place, and the end of its variant produces the outputs", () => {
		const binding = { j: "j1", s: "slot" };
		const begun = fire(transitionOf("work"), binding, firstBatch(["j1"]).tokens);
		expect(begun).toStrictEqual({ ok: true, value: { [slots.id]: ["slot"], [busy]: [binding] } });
		const ended = resultToken(binding, { variant: "done", value: "receipt 1" });
		const marking = { ...(begun.ok ? begun.value : {}), [result]: [ended] };
		expect(fire(transitionOf("work:done"), { busy: binding, result: ended }, marking)).toStrictEqual({
			ok: true,
			value: { [slots.id]: ["slot", "slot"], [finished.id]: ["j1"], [receipts.id]: ["receipt 1"] },
		});
		expect(fire(transitionOf("work:refused"), { busy: binding, result: ended }, marking)).toStrictEqual({
			ok: false,
			error: { kind: "not-a-binding", transition: "work:refused", problems: ["work:refused: the guard is false"] },
		});
	});

	test("the busy place holds only bindings of the transition, and the result place only declared results", () => {
		const binding = { j: "j1", s: "slot" };
		const tokens: readonly Token[] = [
			{ j: "j1", s: "slot" },
			{ j: "j1", s: "spoon" },
			{ j: "j1" },
			["j1", "slot"],
			null,
			"j1",
		];
		const results: readonly Token[] = [
			{ binding, variant: "done", value: "receipt 1" },
			{ binding, variant: "refused", value: "refused" },
			{ binding, variant: "done", value: "refused" },
			{ binding, variant: "lost", value: "receipt 1" },
			{ binding, variant: 1, value: "receipt 1" },
			{ binding: { j: "j1" }, variant: "done", value: "receipt 1" },
			{ binding, variant: "done" },
			{ binding, variant: "done", value: "receipt 1", extra: 1 },
			["binding", "value", "variant"],
		];
		expect(markingProblems(plainJobsNet, { [busy]: tokens, [result]: results })).toStrictEqual([
			'marking: {"j":"j1","s":"spoon"} on work:busy is not in work binding',
			'marking: {"j":"j1"} on work:busy is not in work binding',
			'marking: ["j1","slot"] on work:busy is not in work binding',
			"marking: null on work:busy is not in work binding",
			'marking: "j1" on work:busy is not in work binding',
			'marking: {"binding":{"j":"j1","s":"slot"},"value":"refused","variant":"done"} on work:result is not in work result',
			'marking: {"binding":{"j":"j1","s":"slot"},"value":"receipt 1","variant":"lost"} on work:result is not in work result',
			'marking: {"binding":{"j":"j1","s":"slot"},"value":"receipt 1","variant":1} on work:result is not in work result',
			'marking: {"binding":{"j":"j1"},"value":"receipt 1","variant":"done"} on work:result is not in work result',
			'marking: {"binding":{"j":"j1","s":"slot"},"variant":"done"} on work:result is not in work result',
			'marking: {"binding":{"j":"j1","s":"slot"},"extra":1,"value":"receipt 1","variant":"done"} on work:result is not in work result',
			'marking: ["binding","value","variant"] on work:result is not in work result',
		]);
	});

	test("the busy place of a handler with no variables holds only the empty binding", () => {
		const ping: HandlerTransition = {
			id: transitionId("ping"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: { pong: { value: queue.colourSet, outputs: [] } },
		};
		const plain = withHandlers({ places: [], transitions: [] }, [ping]);
		expect(markingProblems(plain, { [busyPlaceId(ping.id)]: [{}, 5, "j1"] })).toStrictEqual([
			"marking: 5 on ping:busy is not in ping binding",
			'marking: "j1" on ping:busy is not in ping binding',
		]);
	});

	test("an end fires only for a result of its own variant and its own run", () => {
		const done = transitionOf("work:done");
		const binding = { j: "j1", s: "slot" };
		const ended = resultToken(binding, { variant: "done", value: "receipt 1" });
		expect(done.guard({ busy: binding, result: ended })).toBe(true);
		expect(done.guard({ busy: { j: "j2", s: "slot" }, result: ended })).toBe(false);
		expect(
			done.guard({ busy: binding, result: resultToken(binding, { variant: "refused", value: "refused" }) }),
		).toBe(false);
		expect(done.guard({ busy: binding, result: "not a result" })).toBe(false);
		expect(done.guard({ busy: { s: "slot", j: "j1" }, result: ended })).toBe(true);
	});

	test("handler joins preserve matching results and busy arrival order", () => {
		fc.assert(
			fc.property(fc.uniqueArray(fc.nat({ max: 20 }), { minLength: 2, maxLength: 10 }), (ids) => {
				const bindings = ids.map((id) => ({ j: `j${String(id)}`, s: "slot" }));
				const marking = {
					[busy]: bindings,
					[result]: [...bindings]
						.reverse()
						.map(({ j, s }) => resultToken({ s, j }, { variant: "done", value: "receipt 1" })),
				};
				expect(enabledElementsIndexed(indexMarking(plainJobsNet, marking))).toStrictEqual(
					enabledElements(plainJobsNet, marking),
				);
				const keys = transitionOf("work:done").joinKeys;
				bindings.forEach((binding) => {
					expect(keys?.busy?.(binding)).toBe(
						keys?.result?.(resultToken(binding, { variant: "done", value: "receipt 1" })),
					);
				});
			}),
		);
		expect(transitionOf("work:done").joinKeys?.result?.(null)).toBe(tokenKey(null));
		const joinKeys = { j: tokenKey };
		expect(withHandlers(jobsNet, [{ ...work, joinKeys }]).transitions[0]?.joinKeys).toBe(joinKeys);
	});

	test("one handler result checks only its matching run, regardless of the number of busy runs", () => {
		fc.assert(
			fc.property(fc.integer({ min: 2, max: 30 }), (size) => {
				let guards = 0;
				const net = {
					...plainJobsNet,
					transitions: plainJobsNet.transitions.map((transition) => ({
						...transition,
						guard: (binding: Binding) => {
							guards += 1;
							return transition.guard(binding);
						},
					})),
				};
				const bindings = Array.from({ length: size }, (_, j) => ({ j: `j${String(j)}`, s: "slot" }));
				const matching = { s: "slot", j: `j${String(size - 1)}` };
				const ended = resultToken(matching, { variant: "done", value: "receipt 1" });
				const indexed = indexMarking(net, { [busy]: bindings });
				const arrived = addTokensIndexed(indexed, result, [ended]);
				expect(enabledElementsIndexed(arrived)).toStrictEqual([
					{ transition: transitionId("work:done"), binding: { busy: matching, result: ended } },
				]);
				expect(guards).toBeLessThanOrEqual(2);
			}),
		);
	});

	test("an end's arcs throw on a token outside their places, which is a bug in the runtime", () => {
		const [arc] = transitionOf("work:done").outputs;
		const binding: Binding = { j: "j1", s: "slot" };
		const ended = resultToken(binding, { variant: "done", value: "receipt 1" });
		expect(arc?.expression({ busy: binding, result: ended })).toStrictEqual(["j1"]);
		expect(() => arc?.expression({ busy: "j1", result: ended })).toThrow(
			new TypeError('work: "j1" is not a binding'),
		);
		expect(() => arc?.expression({ busy: binding, result: "j1" })).toThrow(
			new TypeError('work: "j1" is not a result'),
		);
	});
});

describe("operations", () => {
	const log = [
		started,
		{ kind: "occurrence", transition: transitionId("other"), binding: {}, at: 7 },
		{ kind: "ingress", requestId: "delivery-1", tokens: {}, at: 7 },
		{ ...started, binding: { j: "j2", s: "slot" } },
	] as const;

	test("names each operation by its transition and its position in the log", () => {
		expect(startedOperations(handlerIds, log)).toStrictEqual([
			{ id: "work/0", transition: work.id, binding: { j: "j1", s: "slot" } },
			{ id: "work/3", transition: work.id, binding: { j: "j2", s: "slot" } },
		]);
	});

	test("the operations that a commit starts are those of the log entries it appends", () => {
		expect(operationsStartedFrom(handlerIds, log.slice(1), 1)).toStrictEqual([
			{ id: "work/3", transition: work.id, binding: { j: "j2", s: "slot" } },
		]);
		expect(operationsStartedFrom(handlerIds, [], log.length)).toStrictEqual([]);
	});

	test("finds a started operation by the log index in its id, and nothing for an id of no started operation", () => {
		const view = viewOf({ marking: {}, log });
		expect(startedOperation(handlerIds, view, "work/3")).toStrictEqual({
			id: "work/3",
			transition: work.id,
			binding: { j: "j2", s: "slot" },
		});
		const unknown = ["other/1", "work/1", "work/2", "other/0", "work/03", "work/9", "work"];
		expect(unknown.map((id) => startedOperation(handlerIds, view, id))).toStrictEqual(unknown.map(() => undefined));
	});

	test("an operation is in flight until the log holds its result", () => {
		const done = [...log, { kind: "ingress", requestId: "result:work/0", tokens: {}, at: 8 } as const];
		expect(operationsInFlight(handlerIds, done).map((operation) => operation.id)).toStrictEqual(["work/3"]);
	});

	test("puts a result on the result place under the operation's request id; the first result counts", () => {
		const state: NetInstanceState = { marking: { [busy]: [started.binding] }, log: [started] };
		const value = { variant: "done", value: "receipt 1" };
		const ingress: Ingress = {
			kind: "ingress",
			requestId: "result:work/0",
			tokens: { [result]: [resultToken(started.binding, value)] },
			at: 9,
		};
		const admitted = admitResult(plainJobsNet, handlerIds, viewOf(state), "work/0", value, 9);
		expect(
			admitted.kind === "applied" && {
				kind: admitted.kind,
				ingress: admitted.ingress,
				marking: markingOfIndexed(admitted.indexed),
			},
		).toStrictEqual({
			kind: "applied",
			ingress,
			marking: { [busy]: [started.binding], [result]: ingress.tokens[result] },
		});
		const later = viewOf({ marking: state.marking, log: [started, ingress] });
		expect(
			admitResult(plainJobsNet, handlerIds, later, "work/0", { variant: "refused", value: "refused" }, 10),
		).toStrictEqual({ kind: "repeated", ingress });
	});

	test("refuses a result for no started operation, or one the transition does not declare, which is a bug", () => {
		const state: NetInstanceState = { marking: { [busy]: [started.binding] }, log: [started] };
		expect(() =>
			admitResult(plainJobsNet, handlerIds, viewOf(state), "work/1", { variant: "done", value: "receipt" }, 9),
		).toThrow(new BrokenNetInstance("no operation work/1 has started"));
		const message =
			'invalid batch result:work/0: marking: {"binding":{"j":"j1","s":"slot"},"value":null,"variant":"lost"} on work:result is not in work result';
		expect(() =>
			admitResult(plainJobsNet, handlerIds, viewOf(state), "work/0", { variant: "lost", value: null }, 9),
		).toThrow(message);
		const recorded = admitResult(
			plainJobsNet,
			handlerIds,
			viewOf(state),
			"work/0",
			{ variant: "refused", value: "refused" },
			9,
		);
		const later = viewOf({ marking: state.marking, log: [started, recorded.ingress] });
		expect(() =>
			admitResult(plainJobsNet, handlerIds, later, "work/0", { variant: "lost", value: null }, 10),
		).toThrow(message);
	});

	test("a host's batch may not use a result request id or fill a place that the runtime owns", () => {
		expect(
			hostBatchProblems(handlerIds, { requestId: "result:work/0", tokens: { [busy]: [], [result]: [] } }),
		).toStrictEqual([
			"the request id uses a prefix reserved for results or start-limit increases",
			"place work:busy is filled only by the runtime",
			"place work:result is filled only by the runtime",
		]);
		expect(hostBatchProblems(handlerIds, { requestId: "delivery-1", tokens: { [queue.id]: ["j1"] } })).toStrictEqual(
			[],
		);
	});
});

describe("createRuntime with handlers, examples", () => {
	const binding = { j: "j1", s: "slot" };
	const operation = { id: "work/1", transition: work.id, binding };

	test("an enqueue starts an operation and creates its task in one commit; the task runs the handler, records its result and steps until quiet", async () => {
		const { disk, process, instance, service } = await opened(undefined, createClock(5));
		const { fired } = await instance.enqueue(firstBatch(["j1"]), context);
		expect(fired).toStrictEqual([{ kind: "occurrence", transition: work.id, binding, at: 5 }]);
		expect(await instance.inFlight(context)).toStrictEqual([operation]);
		const { tasks } = await process.harness.inspect(context);
		expect(tasks.map(({ record }) => [record.kind, record.input])).toStrictEqual([
			["petrus.coordinator.native-v1:jobs", { ...operation, startedAt: 5 }],
		]);
		expect(service.calls().size).toBe(0);
		await process.settle();
		const ended = resultToken(binding, { variant: "done", value: 'receipt "j1" run 1' });
		expect(lastState(disk.history()).log.slice(2)).toStrictEqual([
			{ kind: "ingress", requestId: "result:work/1", tokens: { [result]: [ended] }, at: 5 },
			{
				kind: "occurrence",
				transition: transitionId("work:done"),
				binding: { busy: binding, result: ended },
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
		expect(ran).toStrictEqual(["other/4"]);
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
		expect((await instance.state(context)).marking).toStrictEqual({ [slots.id]: ["slot"], [busy]: [binding] });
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

	test("a cycle after a worker result pauses at the durable budget without faulting the worker", async () => {
		const { disk, process, instance, service } = await opened(() => ({ net: restlessJobsNet, startLimit: 4 }));
		await instance.enqueue(firstBatch(["j1"]), context);
		await process.settle();
		expect(await instance.budget(context)).toStrictEqual({ ceiling: 4, used: 4, paused: true });
		expect(await instance.inFlight(context)).toStrictEqual([]);
		expect((await instance.state(context)).marking[finished.id]).toStrictEqual(["j1"]);
		expect([...service.calls()]).toStrictEqual([["work/1", 1]]);
		expect(disk.reports()).toStrictEqual([]);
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

	test("refuses a host batch that uses a result request id or fills a place the runtime owns, and commits nothing", async () => {
		const { disk, instance } = await opened();
		await expect(
			instance.enqueue({ requestId: "result:work/0", tokens: { [busy]: [{ j: "j1", s: "slot" }] } }, context),
		).rejects.toThrow(
			new Error(
				"invalid batch result:work/0: the request id uses a prefix reserved for results or start-limit increases; place work:busy is filled only by the runtime",
			),
		);
		expect(disk.history()).toStrictEqual([]);
	});

	test("refuses a handler transition whose parts clash with the net, and names every problem", () => {
		const service = createService(() => []);
		const clash = { ...jobsNet, places: [...jobsNet.places, { id: busy, colourSet: queue.colourSet }] };
		expect(() => createRuntime({ ...jobsOptions(service, createClock()), net: clash })).toThrow(
			new Error("invalid net: work:busy: id used 2 times"),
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
