import { randomUUID } from "node:crypto";
import { defineTask } from "@earendil-works/pi-durable";
import fc from "fast-check";
import type { ColourSet, Net, Place, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, tokenKey, tokensAt, transitionId } from "@petrus/petri-net";
import type {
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
import { createClock, createDisk, deliverAndSettle } from "./disk.ts";
import { completedInternalFirings, reservedFirings } from "./handler-properties.ts";
import { completeSaved } from "./native-execution.ts";
import type { Fault, RuntimeFactory } from "./properties.ts";
import { everyCommitHeld, faultArbitrary, lastState } from "./properties.ts";

const reminder: ColourSet = { name: "Reminder", contains: (token) => typeof token === "string" && /^r\d$/.test(token) };

export const requested: Place = { id: placeId("requested"), colourSet: reminder };
export const reminded: Place = { id: placeId("reminded"), colourSet: reminder };

const requestReminderSource: HandlerTransition<never> = {
	id: transitionId("request_reminder"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		ok: { value: reminder, outputs: [{ place: requested, expression: (_b, value) => [value] }] },
	},
};

function remindTransition(output: (value: Token) => readonly Token[] = (value) => [value]): HandlerTransition<"r"> {
	return {
		id: transitionId("remind"),
		variables: { r: reminder },
		guard: () => true,
		inputs: [{ place: requested, variables: ["r"] }],
		variants: {
			elapsed: { value: reminder, outputs: [{ place: reminded, expression: (_binding, value) => output(value) }] },
		},
	};
}

type ReminderSchedule = { readonly delayMs: number; readonly result: HandlerResult };
type Checkpoint = { readonly phase: "run" } | { readonly phase: "due"; readonly result: HandlerResult };

export function reminderHandler(
	answer: (r: Token, run: number) => ReminderSchedule,
	transition: HandlerTransition<"r"> = remindTransition(),
): Execution & { readonly runs: () => number } {
	let runs = 0;
	const task = defineTask<ExecutionInput, Checkpoint, HandlerResult>({
		name: `reminder-test:${randomUUID()}`,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async ({ input }, runtime, ctx) => {
				runs += 1;
				const { delayMs, result } = answer(input.binding.r ?? null, runs);
				if (!Number.isFinite(delayMs) || delayMs < 0) {
					throw new RangeError(
						`a delay must be a finite number of milliseconds, at least 0, not ${String(delayMs)}`,
					);
				}
				await runtime.sleepUntil(input.startedAt + delayMs, { phase: "due", result }, ctx);
			},
			due: completeSaved,
		},
		abort: async (_task, runtime, ctx) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});
	return {
		...execution(transition, task),
		runs: () => runs,
	};
}

export function elapsedAfter(r: Token, delayMs: number): ReminderSchedule {
	return { delayMs, result: { variant: "elapsed", value: r } };
}

export function reminderEvents(keys: readonly string[]): readonly SourceEvent[] {
	return keys.map((value) => ({ transition: requestReminderSource.id, result: { variant: "ok", value } }));
}

export function remindersOptions(handler: Execution, clock: TestClock): RuntimeOptions {
	const net: Net = { places: [requested, reminded], transitions: [requestReminderSource, handler.transition] };
	return {
		name: "reminders",
		nonce: randomUUID(),
		net,
		policy: definitionOrder,
		clock,
		executions: [handler],
		startLimit: 100,
	};
}

function resultsOnTime(
	history: readonly NetInstanceSnapshot[],
	delays: ReadonlyMap<string, number>,
	opened: readonly number[],
): boolean {
	const started = reservedFirings(history);
	const completedById = new Map(completedInternalFirings(history).map((firing) => [firing.id, firing]));
	return started.every((operation) => {
		const recorded = completedById.get(operation.id);
		return countedOnTime(
			recorded?.completedAt,
			operation.startedAt + delayOf(delays, operation.binding.r ?? null),
			opened,
		);
	});
}

function countedOnTime(at: number | undefined, due: number, opened: readonly number[]): boolean {
	return at === due || (at !== undefined && at > due && opened.includes(at));
}

function delaysHeld(
	net: Net,
	history: readonly NetInstanceSnapshot[],
	delays: ReadonlyMap<string, number>,
	opened: readonly number[],
): boolean {
	const final = lastState(history);
	const sorted = (place: Place): string => JSON.stringify(tokensAt(final.marking, place.id).map(tokenKey).sort());
	return (
		everyCommitHeld(net, history) &&
		sorted(reminded) === JSON.stringify([...delays.keys()].map(tokenKey).sort()) &&
		sorted(requested) === "[]" &&
		resultsOnTime(history, delays, opened)
	);
}

const delaysArbitrary: fc.Arbitrary<ReadonlyMap<string, number>> = fc
	.uniqueArray(fc.tuple(fc.constantFrom("r1", "r2", "r3"), fc.nat({ max: 50 })), {
		minLength: 1,
		selector: ([r]) => r,
	})
	.map((entries) => new Map(entries));

function delayOf(delays: ReadonlyMap<string, number>, r: Token): number {
	return typeof r === "string" ? (delays.get(r) ?? Number.NaN) : Number.NaN;
}

export function delayFaultProperty(
	factory: RuntimeFactory,
): fc.IAsyncProperty<[ReadonlyMap<string, number>, Fault, number]> {
	return fc.asyncProperty(
		delaysArbitrary,
		faultArbitrary(48),
		fc.nat({ max: 60 }),
		async (delays, fault, outageMs) => {
			const clock = createClock(100);
			const handler = reminderHandler((r) => elapsedAfter(r, delayOf(delays, r)));
			const runtime = factory(remindersOptions(handler, clock));
			const disk: Disk = createDisk([runtime.extension], clock);
			const opened = await deliverAndSettle(
				disk,
				{ [fault.kind]: fault.commit },
				runtime,
				"first",
				reminderEvents([...delays.keys()]),
				outageMs,
			);
			return delaysHeld(runtime.net, disk.history(), delays, opened);
		},
	);
}
