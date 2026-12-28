import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { HandlerTransition, PlainTransition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import { createRuntime } from "../src/index.ts";
import { elapsedAfter, reminded, reminderHandler, remindersOptions, requested } from "./delay-properties.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import {
	createService,
	finished,
	firstEvents,
	handlerFaultProperty,
	handlerRaceProperty,
	jobsOptions,
	receipts,
	refused,
	slots,
} from "./handler-properties.ts";

const approved = { ...requested, id: placeId("approved") };
const held = { ...requested, id: placeId("held") };
const waiting = { ...requested, id: placeId("waiting") };
const dispatch: HandlerTransition<"r"> = {
	id: transitionId("dispatch:reminder"),
	variables: { r: approved.colourSet },
	guard: () => true,
	inputs: [{ place: requested, expression: () => ["r1"] }],
	reads: [
		{ place: approved, variables: ["r"] },
		{ place: approved, expression: () => [] },
	],
	inhibitors: [{ place: held, expression: ({ r }) => [r] }],
	variants: {
		elapsed: {
			value: reminded.colourSet,
			outputs: [{ place: reminded, expression: ({ r }, result) => [r, result] }],
		},
	},
};
const withdraw: PlainTransition<"r"> = {
	id: transitionId("withdraw"),
	variables: { r: approved.colourSet },
	guard: () => true,
	inputs: [{ place: approved, variables: ["r"] }],
	outputs: [{ place: held, expression: ({ r }) => [r] }],
};
const clearWait: PlainTransition<"r"> = {
	id: transitionId("clear-wait"),
	variables: { r: waiting.colourSet },
	guard: () => true,
	inputs: [{ place: waiting, variables: ["r"] }],
	inhibitors: [{ place: requested, expression: ({ r }) => [r] }],
	outputs: [],
};

describe("handler transitions: faults, concurrency, variants, and retries", () => {
	test("a handler cannot start without the read token or while its inhibitor matches", async () => {
		const clock = createClock();
		const worker = reminderHandler((r) => elapsedAfter(r, 20), dispatch);
		const net = { places: [requested, approved, held, reminded], transitions: [dispatch] };
		for (const marking of [{}, { [approved.id]: ["r2"], [held.id]: ["r2"] }]) {
			const runtime = createRuntime({ ...remindersOptions(worker, clock), net });
			await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, settle }) => {
				const instance = runtime.instance(harness, (await harness.root(context)).id);
				const initial = { ...marking, [requested.id]: ["r1"] };
				await instance.initialize(initial, context);
				await settle();
				const state = await instance.state(context);
				expect(state.marking).toStrictEqual(initial);
				expect(state.budget.used).toBe(0);
			});
		}
	});

	test("a handler keeps its read binding and test evidence through restart after both tests stop passing", async () => {
		const clock = createClock(10);
		const worker = reminderHandler((r) => elapsedAfter(r, 20), dispatch);
		const net = {
			places: [requested, approved, held, waiting, reminded],
			transitions: [withdraw, dispatch, clearWait],
		};
		const runtime = createRuntime({ ...remindersOptions(worker, clock), net });
		const disk = createDisk([runtime.extension], clock);
		const start = {
			id: "dispatch:reminder/1",
			transition: dispatch.id,
			binding: { r: "r2" },
			startedAt: 10,
			inputs: [{ arcId: "input:dispatch%3Areminder:0", place: requested.id, tokens: ["r1"] }],
			tests: [
				{ kind: "read", arcId: "read:dispatch%3Areminder:0", place: approved.id, tokens: ["r2"] },
				{ kind: "read", arcId: "read:dispatch%3Areminder:1", place: approved.id, tokens: [] },
				{ kind: "inhibitor", arcId: "inhibitor:dispatch%3Areminder:0", place: held.id, tokens: ["r2"] },
			],
		};
		await inProcess(disk, {}, async ({ harness, runReady }) => {
			const instance = runtime.instance(harness, (await harness.root(context)).id);
			await instance.initialize({ [requested.id]: ["r1"], [approved.id]: ["r2"], [waiting.id]: ["r1"] }, context);
			await runReady();
			const steps = disk.checkedHistory().filter(({ lastChange }) => lastChange?.kind === "reserve");
			expect(steps.map(({ lastChange }) => lastChange?.started)).toStrictEqual([
				[start.id, "withdraw/2"],
				["clear-wait/3"],
			]);
			expect(steps[0]?.marking).toStrictEqual({ waiting: ["r1"] });
			expect(steps[0]?.activeFirings).toMatchObject({
				[start.id]: start,
				"withdraw/2": { inputs: [{ arcId: "input:withdraw:0", place: approved.id, tokens: ["r2"] }], tests: [] },
			});
			expect(steps[1]?.activeFirings).toMatchObject({
				[start.id]: start,
				"clear-wait/3": {
					inputs: [{ arcId: "input:clear-wait:0", place: waiting.id, tokens: ["r1"] }],
					tests: [{ kind: "inhibitor", arcId: "inhibitor:clear-wait:0", place: requested.id, tokens: ["r1"] }],
				},
			});
			expect(worker.runs()).toBe(1);
			expect((await instance.state(context)).marking).toStrictEqual({ held: ["r2"] });
		});

		const reopened = createRuntime({ ...remindersOptions(worker, clock), net });
		await inProcess(createDisk([reopened.extension], clock, disk.memory), {}, async ({ harness, settle }) => {
			const instance = reopened.instance(harness, (await harness.root(context)).id);
			expect(await instance.inFlight(context)).toMatchObject([start]);
			await settle();
			const state = await instance.state(context);
			expect(worker.runs()).toBe(1);
			expect(state.activeFirings).toStrictEqual({});
			expect(state.marking).toStrictEqual({ held: ["r2"], reminded: ["r2", "r2"] });
			expect(state.lastChange).toStrictEqual({
				kind: "complete",
				at: 30,
				started: [],
				completed: [
					{
						...start,
						variant: "elapsed",
						value: "r2",
						completedAt: 30,
						outputs: [
							{ arcId: "output:dispatch%3Areminder:elapsed:0", place: reminded.id, tokens: ["r2", "r2"] },
						],
					},
				],
			});
		});
	});

	test("handlerFaultProperty holds for createRuntime under crashes and service outages", async () => {
		await fc.assert(handlerFaultProperty(createRuntime), { numRuns: 15 });
	});

	test("handlerRaceProperty holds for createRuntime under concurrent arrivals and slot limits", async () => {
		await fc.assert(handlerRaceProperty(createRuntime), { numRuns: 15 });
	});

	test("routes done and refused variants to their respective output places and returns slots", async () => {
		const clock = createClock(10);
		const service = createService(() => disk.history());
		const runtime = createRuntime(jobsOptions(service, clock));
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await inst.deliver(firstEvents(["j1", "j3"]), context);
			await settle();
			const state = await inst.state(context);
			expect(state.marking[finished.id]).toStrictEqual(["j1"]);
			expect(state.marking[refused.id]).toStrictEqual(["j3"]);
			expect(state.marking[slots.id]).toStrictEqual(["slot", "slot"]);
			expect(state.marking[receipts.id]).toHaveLength(1);
			expect(await inst.inFlight(context)).toStrictEqual([]);
		});
	});
});
