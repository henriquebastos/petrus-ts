import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import type {
	ColourSet,
	HandlerTransition,
	Marking,
	Net,
	Place,
	PlainTransition,
	ReservedElement,
	SelectionPolicy,
} from "@petrus/petri-net";
import { addTokens, definitionOrder, fireStep, placeId, reserveStep, tokensAt, transitionId } from "@petrus/petri-net";
import type { ActiveFiring, NetInstanceSnapshot, Runtime, RuntimeOptions, SourceEvent } from "../src/index.ts";
import type { Faults, TestClock } from "./disk.ts";
import { context, createClock, createDisk, deliverAndSettle, inProcess } from "./disk.ts";
import { sameMarking, verifyRevisionHistory } from "./replay.ts";

/** Any function with the shape of `createRuntime`. Gate fixtures pass broken runtimes here. */
export type RuntimeFactory = (options: RuntimeOptions) => Runtime;

const job: ColourSet = { name: "Job", contains: (token) => token === "j1" || token === "j2" };
export const ready: Place = { id: placeId("ready"), colourSet: job };
export const left: Place = { id: placeId("left"), colourSet: job };
export const right: Place = { id: placeId("right"), colourSet: job };

export const arriveJob: HandlerTransition<never> = {
	id: transitionId("arrive"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		ok: {
			value: job,
			outputs: [{ place: ready, expression: (_b, value) => [value] }],
		},
	},
};

function move(id: string, from: Place, to: Place): PlainTransition<"j"> {
	return {
		id: transitionId(id),
		variables: { j: job },
		guard: () => true,
		inputs: [{ place: from, variables: ["j"] }],
		outputs: [{ place: to, expression: ({ j }) => [j] }],
	};
}

/** Source `arrive` feeds `ready`; two transitions compete for each job token. */
export const contested: Net = {
	places: [ready, left, right],
	transitions: [arriveJob, move("take-left", ready, left), move("take-right", ready, right)],
};

/** Policies that keep, reverse, or cut the candidates to one, so the competing transitions both get to fire. */
const policyArbitrary: fc.Arbitrary<SelectionPolicy> = fc.constantFrom<SelectionPolicy>(
	definitionOrder,
	(enabled) => [...enabled].reverse(),
	(enabled) => enabled.slice(0, 1),
);

/** One crash of the first process: before its storage commit `commit` lands, or right after. */
export type Fault = { readonly kind: keyof Faults; readonly commit: number };

export function faultArbitrary(maxCommit: number): fc.Arbitrary<Fault> {
	return fc.record({
		kind: fc.constantFrom<keyof Faults>("crashAtCommit", "crashAfterCommit"),
		commit: fc.nat({ max: maxCommit }),
	});
}

export function contestedOptions(policy: SelectionPolicy, clock: TestClock): RuntimeOptions {
	return { name: "contested", nonce: randomUUID(), net: contested, policy, clock, executions: [], startLimit: 100 };
}

function jobEvents(jobs: readonly string[]): readonly SourceEvent[] {
	return jobs.map((value) => ({ transition: arriveJob.id, result: { variant: "ok", value } }));
}

const emptySnapshot: NetInstanceSnapshot = {
	net: "",
	graphVersion: "",
	initialized: false,
	marking: {},
	enabled: { kind: "ok", elements: [] },
	activeFirings: {},
	budget: { ceiling: 0, used: 0, paused: false },
	lastChange: null,
};

/** The last committed snapshot, or an empty snapshot when nothing committed. */
export function lastState(history: readonly NetInstanceSnapshot[]): NetInstanceSnapshot {
	return history.at(-1) ?? emptySnapshot;
}

/** At every revision, the marking fits the net and `lastChange` movements replay cleanly. */
export function everyCommitHeld(net: Net, history: readonly NetInstanceSnapshot[]): boolean {
	return verifyRevisionHistory(net, history);
}

// Neither destination feeds another transition, so synchronous steps give the same final marking after each batch.
function expectedDestinations(batches: readonly (readonly string[])[], policy: SelectionPolicy): Marking {
	let marking: Marking = {};
	for (const jobs of batches) {
		marking = addTokens(marking, ready.id, jobs);
		for (;;) {
			const step = fireStep(contested, marking, policy);
			if (step.fired.length === 0) break;
			marking = step.marking;
		}
	}
	return marking;
}

function checkStarts(
	actual: readonly Pick<ActiveFiring, keyof ReservedElement>[],
	expected: readonly ReservedElement[],
	restarts: number,
): void {
	const issue = "reservation differs from the selected step";
	if (actual.length !== expected.length) {
		const count = `expected ${String(expected.length)}, got ${String(actual.length)}`;
		throw new Error(`${issue}: ${count} (restarts: ${String(restarts)})`);
	}
	const wrong = actual.findIndex((start, index) => !isDeepStrictEqual(start, expected[index]));
	if (wrong !== -1) {
		throw new Error(`${issue} at start ${String(wrong + 1)} (restarts: ${String(restarts)})`);
	}
}

function checkSteps(history: readonly NetInstanceSnapshot[], policy: SelectionPolicy, restarts: number): number {
	let before: Marking = {};
	let count = 0;
	for (const snapshot of history) {
		const change = snapshot.lastChange;
		if (change?.kind === "reserve") {
			const expected = reserveStep(contested, before, policy);
			const actual = change.started.map((id) => {
				const firing = snapshot.activeFirings[id];
				if (firing === undefined) throw new Error(`missing reservation ${id}`);
				const { transition, binding, inputs, tests } = firing;
				return { transition, binding, inputs, tests };
			});
			checkStarts(actual, expected.reserved, restarts);
			if (!isDeepStrictEqual(snapshot.marking, expected.marking)) throw new Error("wrong marking after reservation");
			count += actual.length;
		}
		before = snapshot.marking;
	}
	return count;
}

function allJobsMovedOnce(marking: Marking, allJobs: readonly string[]): boolean {
	if (tokensAt(marking, ready.id).length > 0) {
		return false;
	}
	const moved = [...tokensAt(marking, left.id), ...tokensAt(marking, right.id)].map(String).toSorted();
	return JSON.stringify(moved) === JSON.stringify([...allJobs].toSorted());
}

/**
 * Under any crash before or after any commit, delivering source events idempotently via `deliverInTx` and settling
 * produces every job exactly once at the policy's destination, leaves no active firings, and keeps every committed
 * revision self-consistent.
 */
export function crashProperty(
	factory: RuntimeFactory,
): fc.IAsyncProperty<[readonly (readonly string[])[], SelectionPolicy, Fault]> {
	const batchesArbitrary = fc.array(fc.array(fc.constantFrom("j1", "j2"), { minLength: 1, maxLength: 2 }), {
		minLength: 1,
		maxLength: 2,
	});
	return fc.asyncProperty(batchesArbitrary, policyArbitrary, faultArbitrary(12), async (batches, policy, fault) => {
		const clock = createClock(1);
		const runtime = factory(contestedOptions(policy, clock));
		const disk = createDisk([runtime.extension], clock);
		let currentFault: Faults = { [fault.kind]: fault.commit };
		let restarts = 0;
		for (const [index, jobs] of batches.entries()) {
			const opened = await deliverAndSettle(disk, currentFault, runtime, `batch-${String(index)}`, jobEvents(jobs));
			restarts += opened.length - 1;
			currentFault = {};
		}
		const history = disk.checkedHistory();
		if (!everyCommitHeld(contested, history)) return false;
		const jobs = batches.flat();
		let settled = false;
		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			const final = await inst.state(context);
			const scheduling = await inst.scheduling(context);
			settled =
				allJobsMovedOnce(final.marking, jobs) &&
				Object.keys(final.activeFirings).length === 0 &&
				scheduling.status === "idle";
			if (settled && !sameMarking(final.marking, expectedDestinations(batches, policy))) {
				throw new Error(`jobs reached the wrong destinations (restarts: ${String(restarts)})`);
			}
		});
		return checkSteps(history, policy, restarts) === jobs.length && settled;
	});
}

/**
 * Two concurrent deliveries serialized by Durable commits never lose either batch, under any task interleaving.
 */
export function raceProperty(factory: RuntimeFactory): fc.IAsyncProperty<[fc.Scheduler]> {
	return fc.asyncProperty(fc.scheduler(), async (scheduler) => {
		const clock = createClock(1);
		const runtime = factory(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		let finalMarking: Marking = {};
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			const p1 = scheduler.scheduleFunction(async () => inst.deliver(jobEvents(["j1"]), context))();
			const p2 = scheduler.scheduleFunction(async () => inst.deliver(jobEvents(["j2"]), context))();
			await scheduler.waitFor(Promise.all([p1, p2]));
			await settle();
			finalMarking = (await inst.state(context)).marking;
		});
		return (
			everyCommitHeld(contested, disk.checkedHistory()) &&
			sameMarking(finalMarking, { [left.id]: ["j1", "j2"] }) &&
			tokensAt(finalMarking, ready.id).length === 0
		);
	});
}
