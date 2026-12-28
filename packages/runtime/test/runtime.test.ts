import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { BindingElement } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { Execution, Runtime } from "../src/index.ts";
import { createRuntime } from "../src/index.ts";
import { immediateExecution } from "./native-execution.ts";
import { context, createClock, createDisk, deliverOnce, inProcess, testReceiptsDoc } from "./disk.ts";
import {
	arriveJob,
	contested,
	contestedOptions,
	crashProperty,
	left,
	raceProperty,
	ready,
	right,
} from "./properties.ts";

describe("runtime core properties and lifecycle", () => {
	test("crashProperty holds for createRuntime under any crash before or after any commit", async () => {
		await fc.assert(crashProperty(createRuntime), { numRuns: 20 });
	});

	test("raceProperty holds for createRuntime under concurrent deliveries", async () => {
		await fc.assert(raceProperty(createRuntime), { numRuns: 15 });
	});

	test("a scheduler checkpoint counts both starts in one step", async () => {
		const clock = createClock(1);
		const runtime = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		const events = ["j1", "j2"].map((value) => ({ transition: arriveJob.id, result: { variant: "ok", value } }));
		const end = await inProcess(disk, { crashAfterCommit: 3 }, async ({ harness, settle }) => {
			await deliverOnce(harness, runtime, "orders", events);
			await settle();
		});
		expect(end).toBe("crashed");
		const reserved = disk.checkedHistory().at(-1);
		expect(reserved?.lastChange).toMatchObject({ kind: "reserve", started: ["take-left/3", "take-left/4"] });
		const tasks = await disk.memory.scanTasks({}, 10, undefined, context);
		const scheduler = tasks.items.find((task) => task.kind === "petrus.scheduler.scheduled-v1:contested");
		expect(scheduler?.state).toMatchObject({ status: "running", checkpoint: { phase: "select", starts: 2 } });
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const instance = await deliverOnce(harness, runtime, "orders", events);
			await settle();
			const state = await instance.state(context);
			expect(state.budget.used).toBe(2);
			expect(state.marking[left.id]?.toSorted()).toStrictEqual(["j1", "j2"]);
		});
	});

	test("a policy that returns an immutable array still starts the selected job", async () => {
		class Selection extends Array<BindingElement> {
			constructor(items: readonly BindingElement[]) {
				super(...items);
				Object.freeze(this);
			}
		}
		const clock = createClock();
		const runtime = createRuntime(contestedOptions((enabled) => new Selection(enabled), clock));
		await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, settle }) => {
			const instance = await deliverOnce(harness, runtime, "orders", [
				{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } },
			]);
			await settle();
			const state = await instance.state(context);
			expect(state.marking).toStrictEqual({ [left.id]: ["j1"] });
			expect(state.budget.used).toBe(1);
		});
	});

	test("a simulated restart retains the original receipt and rejects a conflicting delivery", async () => {
		const clock = createClock(1);
		const runtime = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		const events = [{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }];
		await inProcess(disk, {}, async ({ harness, settle }) => {
			await deliverOnce(harness, runtime, "order", events);
			await settle();
		});
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const instance = await deliverOnce(harness, runtime, "order", events);
			await expect(deliverOnce(harness, runtime, "order", [])).rejects.toThrow("conflicting delivery for order");
			await settle();
			expect((await harness.snapshot(testReceiptsDoc, instance.conversationId, context))?.receipts).toStrictEqual({
				order: JSON.stringify(events),
			});
			expect((await instance.state(context)).marking).toStrictEqual({ [left.id]: ["j1"] });
		});
	});

	test("initialize sets initial marking once, is idempotent, and rejects invalid markings", async () => {
		const clock = createClock(5);
		const runtime = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);

			await expect(inst.initialize({ [placeId("ghost")]: ["j1"] }, context)).rejects.toThrow(
				"invalid initial marking",
			);
			expect(await inst.initialize({}, context)).toStrictEqual({ kind: "initialized", at: 5, marking: {} });
			expect(await inst.initialize({ [ready.id]: ["j1"] }, context)).toStrictEqual({
				kind: "already-initialized",
				marking: {},
			});
			await settle();
			expect((await inst.state(context)).marking).toStrictEqual({});
		});
	});

	test("empty delivery returns cleanly and non-source transition delivery rejects", async () => {
		const clock = createClock(1);
		const runtime = createRuntime(contestedOptions((enabled) => [...enabled].reverse(), clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			expect(await inst.deliver([], context)).toStrictEqual({ at: 1, firings: [] });
			expect(() => {
				// @ts-expect-error -- A JavaScript caller can supply an array-like object instead of a batch.
				return inst.deliver({ length: 0 }, context);
			}).toThrow("source events must be an array");
			const consuming = contested.transitions[1];
			if (consuming === undefined) throw new Error("expected consuming transition");
			await expect(inst.deliver([{ transition: consuming.id }], context)).rejects.toThrow(
				"has consuming inputs and cannot be fired as a host source",
			);
			await inst.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);
			await settle();
			expect((await inst.state(context)).marking).toStrictEqual({ [right.id]: ["j1"] });
			expect((await inst.state(context)).marking[left.id]).toBeUndefined();
		});
	});

	test("rejects reads and inhibitors without consuming inputs even when a plain or typed transition produces tokens", () => {
		const options = contestedOptions(definitionOrder, createClock());
		const arc = { place: ready, expression: () => ["j1"] };
		const plain = { id: arriveJob.id, variables: {}, guard: () => true, inputs: [], outputs: [arc] };
		for (const source of [plain, arriveJob]) {
			const net = { places: [ready], transitions: [source] };
			expect(createRuntime({ ...options, net }).net).toBe(net);
			for (const tests of [{ reads: [arc] }, { inhibitors: [arc] }]) {
				expect(() =>
					createRuntime({ ...options, net: { ...net, transitions: [{ ...source, ...tests }] } }),
				).toThrow();
			}
		}
	});

	test("an empty iterator cannot hide an undeclared read or inhibitor endpoint", () => {
		const options = contestedOptions(definitionOrder, createClock());
		const input = { place: ready, expression: () => ["j1"] };
		const hidden = Object.freeze(
			Object.defineProperty([{ ...input, place: left }], Symbol.iterator, { value: () => [].values() }),
		);
		const route = { id: transitionId("route"), variables: {}, guard: () => true, inputs: [input], outputs: [] };
		for (const tests of [{ inhibitors: hidden }, { reads: hidden }]) {
			const net = { places: [ready], transitions: [{ ...route, ...tests }] };
			expect(() => createRuntime({ ...options, net })).toThrow("route: place left is not in the net");
		}
	});

	test("rejects an empty runtime name or graph version independently", () => {
		const options = contestedOptions(definitionOrder, createClock());
		for (const identity of [
			{ name: "", graphVersion: "orders-v1" },
			{ name: "orders", graphVersion: "" },
		]) {
			expect(() => createRuntime({ ...options, ...identity })).toThrow(
				new RangeError("runtime name and graphVersion must be non-empty strings"),
			);
		}
	});

	test("each execution must name a unique transition object from this net", () => {
		const options = contestedOptions(definitionOrder, createClock());
		const transition = { ...arriveJob, inputs: [{ place: ready, expression: () => ["j1"] }] };
		const net = { ...contested, transitions: [transition] };
		const worker = immediateExecution(transition, () => Promise.resolve({ variant: "ok", value: "j2" }));
		const register = (...executions: Execution[]): Runtime => createRuntime({ ...options, net, executions });
		expect(register(worker).net).toBe(net);
		expect(() => register(worker, worker)).toThrow("duplicate execution for transition arrive");
		expect(() => register({ ...worker, transition: { ...transition, id: transitionId("outside") } })).toThrow(
			"execution for outside has no matching transition in net",
		);
		expect(() => register({ ...worker, transition: { ...transition } })).toThrow(
			"execution for arrive does not match the transition declared in net",
		);
	});

	test("invalid ceiling increases leave an unopened instance uninitialized", async () => {
		const clock = createClock();
		const runtime = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness }) => {
			const inst = runtime.instance(harness, (await harness.root(context)).id);
			for (const ceiling of [100.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
				expect(() => inst.raiseStartLimit(ceiling, context)).toThrow(
					new RangeError("the start ceiling must be a nonnegative safe integer"),
				);
			}
			expect(await inst.state(context)).toMatchObject({
				initialized: false,
				budget: { ceiling: 100, used: 0 },
				lastChange: null,
			});
			expect(disk.checkedHistory()).toHaveLength(0);
		});
	});

	test("missing managed state reports a named instance fault", async () => {
		const clock = createClock();
		const runtime = createRuntime({ ...contestedOptions(definitionOrder, clock), requireInitialization: true });
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness }) => {
			const inst = runtime.instance(harness, (await harness.root(context)).id);
			await expect(inst.state(context)).rejects.toMatchObject({ name: "BrokenNetInstance" });
		});
	});

	test("validates startLimit ceiling and netProblems at runtime creation", () => {
		const clock = createClock(0);
		expect(() => createRuntime({ ...contestedOptions(definitionOrder, clock), startLimit: -1 })).toThrow(RangeError);
		expect(() => createRuntime({ ...contestedOptions(definitionOrder, clock), startLimit: 1.5 })).toThrow(RangeError);
		expect(() =>
			createRuntime({
				name: "bad-net",
				nonce: randomUUID(),
				net: { places: [ready, ready, left, left], transitions: [] },
				policy: definitionOrder,
				clock,
				startLimit: 10,
			}),
		).toThrow("invalid net: ready: id used 2 times; left: id used 2 times");
	});
});
