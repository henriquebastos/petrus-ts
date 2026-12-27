import { randomUUID } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Harness, JsonObject, TaskRecord } from "@earendil-works/pi-durable";
import { defineTask } from "@earendil-works/pi-durable";
import fc from "fast-check";
import type { ColourSet, Marking, Net, Place, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, tokenKey } from "@petrus/petri-net";
import type {
	CompletedFiring,
	Execution,
	ExecutionInput,
	HandlerResult,
	HandlerTransition,
	NetInstanceSnapshot,
	ResultArc,
	RuntimeOptions,
	SourceEvent,
} from "../src/index.ts";
import { execution } from "../src/index.ts";
import type { Disk, Faults, TestClock } from "./disk.ts";
import { context, createClock, createDisk, deliverOnce, inProcess } from "./disk.ts";
import {
	addSlotSource,
	completedInternalFirings,
	enqueueJobSource,
	finished,
	queue,
	reservedFirings,
	slots,
	work as jobsWork,
} from "./handler-properties.ts";
import { completed, completeSaved } from "./native-execution.ts";
import type { Fault, RuntimeFactory } from "./properties.ts";
import { everyCommitHeld, faultArbitrary, lastState } from "./properties.ts";

const finishedArc: ResultArc<"j" | "s"> = { place: finished, expression: ({ j }) => [j] };
const slotBack: ResultArc<"j" | "s"> = { place: slots, expression: ({ s }) => [s] };
const unit: ColourSet = { name: "Unit", contains: (token) => token === null };

export const cancelled: Place = { id: placeId("cancelled"), colourSet: queue.colourSet };

export const work: HandlerTransition<"j" | "s"> = {
	...jobsWork,
	variants: {
		done: { value: queue.colourSet, outputs: [finishedArc, slotBack] },
		aborted: { value: unit, outputs: [{ place: cancelled, expression: ({ j }) => [j] }, slotBack] },
	},
};

const workNet: Net = {
	places: [queue, slots, finished, cancelled],
	transitions: [enqueueJobSource, addSlotSource, work],
};

export function jobsEvents(jobs: readonly string[], slotCount: number): readonly SourceEvent[] {
	return [
		...jobs.map((value) => ({ transition: enqueueJobSource.id, result: { variant: "ok", value } })),
		...Array.from({ length: slotCount }, () => ({
			transition: addSlotSource.id,
			result: { variant: "ok", value: "slot" },
		})),
	];
}

export function workOptions(handler: Execution, clock: TestClock): RuntimeOptions {
	return {
		name: "work",
		nonce: randomUUID(),
		net: workNet,
		policy: definitionOrder,
		clock,
		executions: [handler],
		startLimit: 200,
	};
}

function untilAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		const abort = (): void => {
			reject(new Error("the work was aborted", { cause: signal.reason }));
		};
		if (signal.aborted) {
			abort();
		}
		signal.addEventListener("abort", abort, { once: true });
	});
}

export function workHandler(
	pause: () => Promise<void>,
	delays: ReadonlyMap<string, number> = new Map(),
): Execution & { readonly ran: () => readonly string[] } {
	const ran: string[] = [];
	type Checkpoint = { readonly phase: "run" } | { readonly phase: "due"; readonly result: HandlerResult };
	const task = defineTask<ExecutionInput, Checkpoint, HandlerResult>({
		name: `abort-test:${randomUUID()}`,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async ({ input }, runtime, ctx) => {
				ran.push(input.id);
				await Promise.race([pause(), untilAborted(runtime.signal)]);
				const j = input.binding.j ?? null;
				const result: HandlerResult = { variant: "done", value: j };
				const delayMs = typeof j === "string" ? delays.get(j) : undefined;
				if (delayMs !== undefined) {
					await runtime.sleepUntil(input.startedAt + delayMs, { phase: "due", result }, ctx);
				} else {
					await runtime.commit(() => completed(result), ctx);
				}
			},
			due: completeSaved,
		},
		abort: async (_task, runtime, ctx) => {
			await runtime.commit(() => completed({ variant: "aborted", value: null }), ctx);
		},
	});
	return {
		...execution(work, task),
		ran: () => ran,
	};
}

function abortedOperations(history: readonly NetInstanceSnapshot[]): ReadonlySet<string> {
	return new Set(
		completedInternalFirings(history)
			.filter((firing) => firing.variant === "aborted")
			.map(({ id }) => id),
	);
}

type Aborts = { readonly called: Set<string>; readonly marked: Set<string> };

function endMarking(marking: Marking): string {
	const ended: readonly Token[] = [...(marking[finished.id] ?? []), ...(marking[cancelled.id] ?? [])];
	const rest = Object.entries(marking).filter(([place]) => place !== finished.id && place !== cancelled.id);
	return JSON.stringify(
		[["ended", ended] as const, ...rest]
			.filter(([, tokens]) => tokens.length > 0)
			.map(([place, tokens]) => [place, tokens.map(tokenKey).sort()])
			.sort(),
	);
}

function abortsHeld(
	net: Net,
	history: readonly NetInstanceSnapshot[],
	jobs: readonly string[],
	aborts: Aborts,
	liveTasks: number,
): boolean {
	const final = lastState(history);
	return (
		everyCommitHeld(net, history) &&
		endMarking(final.marking) === endMarking({ [finished.id]: jobs, [slots.id]: ["slot", "slot"] }) &&
		allEnded(history, final, liveTasks) &&
		abortedAsCalled(history, aborts)
	);
}

function allEnded(history: readonly NetInstanceSnapshot[], final: NetInstanceSnapshot, liveTasks: number): boolean {
	return (
		Object.keys(final.activeFirings).length === 0 &&
		liveTasks === 0 &&
		completedInternalFirings(history).length === reservedFirings(history).length
	);
}

function abortedAsCalled(history: readonly NetInstanceSnapshot[], aborts: Aborts): boolean {
	const aborted = abortedOperations(history);
	return [...aborted].every((id) => aborts.called.has(id));
}

const runArbitrary = fc.record({
	jobs: fc.shuffledSubarray(["j1", "j2", "j3"], { minLength: 1 }),
	delays: fc.dictionary(fc.constantFrom("j1", "j2", "j3"), fc.nat({ max: 20 })),
	aborted: fc.subarray(["j1", "j2", "j3"]),
});

type Run = { readonly jobs: string[]; readonly delays: Record<string, number>; readonly aborted: string[] };
type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

function objectValue(value: JsonValue | undefined): JsonObject {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("the native task did not store an object");
	}
	return value;
}

function nativeResult(worker: StoredTask): JsonObject {
	const { state } = worker;
	if (state.status !== "terminal" || state.outcome.status !== "completed") {
		throw new Error("the native worker did not choose a result");
	}
	return objectValue(state.outcome.result);
}

function nativeResultHeld(worker: StoredTask, completedById: ReadonlyMap<string, CompletedFiring>): boolean {
	const id = objectValue(worker.input).id;
	if (typeof id !== "string") throw new Error("the worker has no operation id");
	const result = nativeResult(worker);
	const firing = completedById.get(id);
	return (
		firing !== undefined &&
		firing.variant === result.variant &&
		tokenKey(firing.value) === tokenKey(result.value ?? null)
	);
}

async function verifyNativeResults(harness: Harness, history: readonly NetInstanceSnapshot[]): Promise<void> {
	const conversationId = (await harness.root(context)).id;
	const records = await harness.commit((tx) => tx.scanTasks({ conversationId }, 100), context);
	if (records.next !== undefined) throw new Error("the finite workload exceeded one page of tasks");
	const workers = records.items.filter(({ kind }) => kind.startsWith("abort-test:"));
	const completedById = new Map(completedInternalFirings(history).map((firing) => [firing.id, firing]));
	if (!workers.every((worker) => nativeResultHeld(worker, completedById))) {
		throw new Error("settlement lost or replaced the native worker's result");
	}
}

export function sleepingAbortProperty(factory: RuntimeFactory): fc.IAsyncProperty<[number]> {
	return fc.asyncProperty(fc.integer({ min: 1, max: 20 }), async (delay) => {
		const clock = createClock();
		const worker = workHandler(() => Promise.resolve(), new Map([["j1", delay]]));
		const runtime = factory(workOptions(worker, clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.deliver(jobsEvents(["j1"], 1), context);
			await runReady();
			const [firing] = await instance.inFlight(context);
			const records = await harness.commit((tx) => tx.scanTasks({}, 100), context);
			if (firing === undefined || !records.items.some((task) => task.state.status === "sleeping")) {
				throw new Error("the worker must sleep before cancellation");
			}
			await instance.abort(firing.id, context);
			await settle();
			await verifyNativeResults(harness, disk.history());
		});
	});
}

export function abortFaultProperty(factory: RuntimeFactory): fc.IAsyncProperty<[fc.Scheduler, Run, Fault]> {
	return fc.asyncProperty(fc.scheduler(), runArbitrary, faultArbitrary(64), async (scheduler, run, fault) => {
		const clock = createClock();
		const handler = workHandler(
			() => scheduler.schedule(Promise.resolve(), "work"),
			new Map(Object.entries(run.delays)),
		);
		const runtime = factory(workOptions(handler, clock));
		const disk: Disk = createDisk([runtime.extension], clock);
		const aborts: Aborts = { called: new Set(), marked: new Set() };
		let liveTasks = Number.NaN;
		let faults: Faults = { [fault.kind]: fault.commit };
		const events = jobsEvents(run.jobs, 2);
		for (let processes = 0; processes < 4; processes += 1) {
			const body = inProcess(disk, faults, async ({ harness, runReady, settle }) => {
				const instance = await deliverOnce(harness, runtime, "first", events);
				// Let the scheduler reserve enabled work before attempting aborts.
				const abortInFlight = async (): Promise<void> => {
					await runReady();
					const calls = (await instance.inFlight(context))
						.filter(
							({ id, binding: { j } }) =>
								typeof j === "string" && run.aborted.includes(j) && !aborts.marked.has(id),
						)
						.map(async (operation) => {
							await scheduler.schedule(Promise.resolve(), "abort");
							aborts.called.add(operation.id);
							if ((await instance.abort(operation.id, context)) === "marked") {
								aborts.marked.add(operation.id);
							}
						});
					for (const call of calls) {
						call.catch(() => undefined);
					}
					await settle();
					await Promise.all(calls);
				};
				await abortInFlight();
				await abortInFlight();
				await settle();
				await verifyNativeResults(harness, disk.history());
				for (const operation of await instance.inFlight(context)) {
					if (!aborts.called.has(operation.id)) throw new Error("an unrequested operation lost its result");
					await instance.resolve(operation.id, { variant: "aborted", value: null }, context);
				}
				await settle();
				liveTasks = (await harness.inspect(context)).tasks.length;
			});
			if ((await scheduler.waitFor(body)) === "done") {
				break;
			}
			faults = {};
		}
		return abortsHeld(runtime.net, disk.history(), run.jobs, aborts, liveTasks);
	});
}
