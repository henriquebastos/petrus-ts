import { randomUUID } from "node:crypto";
import { defineTask } from "@earendil-works/pi-durable";
import fc from "fast-check";
import type { ColourSet, Marking, Net, Place, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, tokenKey, transitionId } from "@petrus/petri-net";
import type {
	ActiveFiring,
	CompletedFiring,
	Execution,
	ExecutionInput,
	HandlerResult,
	HandlerTransition,
	NetInstanceSnapshot,
	RuntimeOptions,
	SourceEvent,
} from "../src/index.ts";
import { execution } from "../src/index.ts";
import type { Disk, TestClock } from "./disk.ts";
import { context, createClock, createDisk, deliverAndSettle, inProcess } from "./disk.ts";
import type { Fault, RuntimeFactory } from "./properties.ts";
import { everyCommitHeld, faultArbitrary, lastState } from "./properties.ts";

const job: ColourSet = { name: "Job", contains: (token) => typeof token === "string" && /^j\d+$/.test(token) };
const slot: ColourSet = { name: "Slot", contains: (token) => token === "slot" };
const receipt: ColourSet = {
	name: "Receipt",
	contains: (token) => typeof token === "string" && token.startsWith("receipt "),
};
const reason: ColourSet = { name: "Reason", contains: (token) => token === "refused" };

export const queue: Place = { id: placeId("queue"), colourSet: job };
export const slots: Place = { id: placeId("slots"), colourSet: slot };
export const finished: Place = { id: placeId("finished"), colourSet: job };
export const receipts: Place = { id: placeId("receipts"), colourSet: receipt };
export const refused: Place = { id: placeId("refused"), colourSet: job };

export const enqueueJobSource: HandlerTransition<never> = {
	id: transitionId("enqueue_job"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		ok: { value: job, outputs: [{ place: queue, expression: (_b, value) => [value] }] },
	},
};

export const addSlotSource: HandlerTransition<never> = {
	id: transitionId("add_slot"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		ok: { value: slot, outputs: [{ place: slots, expression: (_b, value) => [value] }] },
	},
};

/**
 * Work on one job takes the job and a slot. The outside service ends it as `done` with a receipt, or as `refused`;
 * either way the slot comes back, so two slots let at most two handlers run at once.
 */
export const work: HandlerTransition<"j" | "s"> = {
	id: transitionId("work"),
	variables: { j: job, s: slot },
	guard: () => true,
	inputs: [
		{ place: queue, variables: ["j"] },
		{ place: slots, variables: ["s"] },
	],
	variants: {
		done: {
			value: receipt,
			outputs: [
				{ place: finished, expression: ({ j }) => [j] },
				{ place: slots, expression: ({ s }) => [s] },
				{ place: receipts, expression: (_binding, value) => [value] },
			],
		},
		refused: {
			value: reason,
			outputs: [
				{ place: refused, expression: ({ j }) => [j] },
				{ place: slots, expression: ({ s }) => [s] },
			],
		},
	},
};

/** Unified authored net with sources and the `work` handler. */
export const jobsNet: Net = {
	places: [queue, slots, finished, receipts, refused],
	transitions: [enqueueJobSource, addSlotSource, work],
};

/** First host delivery: all jobs and two slots in one atomic batch. */
export function firstEvents(jobs: readonly string[]): readonly SourceEvent[] {
	return [
		...jobs.map((value) => ({ transition: enqueueJobSource.id, result: { variant: "ok", value } })),
		{ transition: addSlotSource.id, result: { variant: "ok", value: "slot" } },
		{ transition: addSlotSource.id, result: { variant: "ok", value: "slot" } },
	];
}

const lateEvents: readonly SourceEvent[] = [
	{ transition: enqueueJobSource.id, result: { variant: "ok", value: "j4" } },
];

export function jobsOptions(service: Service, clock: TestClock): RuntimeOptions {
	return {
		name: "jobs",
		nonce: randomUUID(),
		net: jobsNet,
		policy: definitionOrder,
		clock,
		executions: [service.execution],
		startLimit: 100,
	};
}

class Outage extends Error {
	override readonly name = "Outage";
}

export type Service = {
	readonly execution: Execution;
	readonly calls: () => ReadonlyMap<string, number>;
	readonly effects: () => ReadonlyMap<string, Token>;
	readonly early: () => readonly string[];
	readonly mostAtOnce: () => number;
};

/** Collects every internal firing reserved across the revision history. */
export function reservedFirings(history: readonly NetInstanceSnapshot[]): readonly ActiveFiring[] {
	const seen = new Map<string, ActiveFiring>();
	for (const snapshot of history) {
		collectReservedFrom(snapshot, seen);
	}
	return [...seen.values()];
}

function collectReservedFrom(snapshot: NetInstanceSnapshot, seen: Map<string, ActiveFiring>): void {
	const change = snapshot.lastChange;
	if (change?.kind !== "reserve") return;
	for (const id of change.started) {
		addActiveFiring(snapshot.activeFirings[id], seen);
	}
}

function addActiveFiring(firing: ActiveFiring | undefined, seen: Map<string, ActiveFiring>): void {
	if (firing !== undefined && !seen.has(firing.id)) {
		seen.set(firing.id, firing);
	}
}

/** Collects every internal firing completed across the revision history. */
export function completedInternalFirings(history: readonly NetInstanceSnapshot[]): readonly CompletedFiring[] {
	const result: CompletedFiring[] = [];
	for (const snapshot of history) {
		if (snapshot.lastChange?.kind === "complete") {
			result.push(...snapshot.lastChange.completed);
		}
	}
	return result;
}

export function createService(
	history: () => readonly NetInstanceSnapshot[],
	pause: () => Promise<void> = () => Promise.resolve(),
): Service {
	const calls = new Map<string, number>();
	const effects = new Map<string, Token>();
	const receiptsByOperation = new Map<string, string>();
	const early: string[] = [];
	let running = 0;
	let mostAtOnce = 0;
	let outage = true;
	const run = async ({ binding, id: operationId }: ExecutionInput): Promise<HandlerResult> => {
		const committed = reservedFirings(history());
		if (!committed.some(({ id, binding: b }) => id === operationId && tokenKey(b) === tokenKey(binding))) {
			early.push(operationId);
		}
		const count = (calls.get(operationId) ?? 0) + 1;
		calls.set(operationId, count);
		running += 1;
		mostAtOnce = Math.max(mostAtOnce, running);
		await pause();
		running -= 1;
		return answer(binding.j ?? null, operationId, count);
	};
	const native = defineTask<ExecutionInput, { readonly phase: "run" }, HandlerResult>({
		name: `jobs-test:${randomUUID()}`,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async ({ input }, runtime, ctx) => {
				let result: HandlerResult;
				try {
					result = await run(input);
				} catch (error) {
					if (!(error instanceof Outage)) throw error;
					await runtime.sleepUntil(runtime.now() + 10, { phase: "run" }, ctx);
					return;
				}
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
			},
		},
		abort: async (_task, runtime, ctx) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});
	function answer(j: Token, operationId: string, count: number): HandlerResult {
		if (j === "j2" && outage) {
			outage = false;
			throw new Outage("the service is down");
		}
		if (j === "j3") {
			return { variant: "refused", value: "refused" };
		}
		effects.set(operationId, j);
		const first = receiptsByOperation.get(operationId) ?? `receipt ${tokenKey(j)} run ${String(count)}`;
		receiptsByOperation.set(operationId, first);
		return { variant: "done", value: first };
	}
	return {
		execution: execution(work, native),
		calls: () => calls,
		effects: () => effects,
		early: () => early,
		mostAtOnce: () => mostAtOnce,
	};
}

function expectedMarking(jobs: readonly string[]): string {
	const done = jobs.filter((j) => j !== "j3");
	return sortedMarking({
		[slots.id]: ["slot", "slot"],
		...(done.length > 0 ? { [finished.id]: done, [receipts.id]: done.map(() => "receipt") } : {}),
		...(jobs.includes("j3") ? { [refused.id]: ["j3"] } : {}),
	});
}

function sortedMarking(marking: Marking): string {
	return JSON.stringify(
		Object.entries(marking)
			.map(([place, tokens]) => [
				place,
				(place === receipts.id ? tokens.map(() => "receipt") : tokens).map(tokenKey).sort(),
			])
			.sort(([a], [b]) => String(a).localeCompare(String(b))),
	);
}

function handlersHeld(
	net: Net,
	history: readonly NetInstanceSnapshot[],
	service: Service,
	jobs: readonly string[],
): boolean {
	const final = lastState(history);
	const stranded = Object.keys(final.activeFirings).find((id) => !service.calls().has(id));
	if (stranded !== undefined) {
		throw new Error(`reserved firing ${stranded} never reached the service`);
	}
	return (
		everyCommitHeld(net, history) &&
		sortedMarking(final.marking) === expectedMarking(jobs) &&
		Object.keys(final.activeFirings).length === 0 &&
		operationsHeld(history, service, jobs.length)
	);
}

function operationsHeld(history: readonly NetInstanceSnapshot[], service: Service, jobCount: number): boolean {
	const [early] = service.early();
	if (early !== undefined) {
		throw new Error(`the service ran before reservation committed: ${early}`);
	}
	const started = reservedFirings(history);
	const completed = completedInternalFirings(history).map(({ id }) => id);
	const jobOf = new Map(started.map((operation) => [operation.id, operation.binding.j]));
	return (
		started.length === jobCount &&
		JSON.stringify(completed.toSorted()) === JSON.stringify(started.map(({ id }) => id).toSorted()) &&
		[...service.effects()].every(([id, j]) => jobOf.get(id) === j)
	);
}

const jobsArbitrary: fc.Arbitrary<readonly string[]> = fc.shuffledSubarray(["j1", "j2", "j3", "j4"], {
	minLength: 1,
});

export function handlerFaultProperty(factory: RuntimeFactory): fc.IAsyncProperty<[readonly string[], Fault]> {
	return fc.asyncProperty(jobsArbitrary, faultArbitrary(64), async (jobs, fault) => {
		const clock = createClock();
		const service = createService(() => disk.history());
		const runtime = factory(jobsOptions(service, clock));
		const disk: Disk = createDisk([runtime.extension], clock);
		await deliverAndSettle(disk, { [fault.kind]: fault.commit }, runtime, "first", firstEvents(jobs));
		return handlersHeld(runtime.net, disk.checkedHistory(), service, jobs);
	});
}

export function handlerRaceProperty(factory: RuntimeFactory): fc.IAsyncProperty<[readonly string[], fc.Scheduler]> {
	const initialJobs = fc.shuffledSubarray(["j1", "j2", "j3"], { minLength: 1 });
	return fc.asyncProperty(initialJobs, fc.scheduler(), async (jobs, scheduler) => {
		const clock = createClock();
		const service = createService(
			() => disk.history(),
			() => scheduler.schedule(Promise.resolve()),
		);
		const runtime = factory(jobsOptions(service, clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await inst.deliver(firstEvents(jobs), context);
			const late = scheduler.scheduleFunction(async () => inst.deliver(lateEvents, context))();
			await scheduler.waitFor(Promise.all([late, settle()]));
			await settle();
		});
		return (
			handlersHeld(runtime.net, disk.checkedHistory(), service, [...jobs, "j4"]) &&
			disk.reports().length === 0 &&
			service.mostAtOnce() <= 2
		);
	});
}
