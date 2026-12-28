import type { JsonValue } from "@earendil-works/chord/json";
import { describe, expect, test } from "vitest";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { CompletedFiring, NetInstanceRecord, TestEvidence } from "../src/index.ts";
import {
	BrokenNetInstance,
	CHECKPOINT_INTERVAL,
	createRuntime,
	EXECUTION_MODEL,
	netInstanceRecord,
	parseNetInstanceRecord,
} from "../src/index.ts";
import {
	assertStoredInstance,
	checkedStoredBudget,
	jsonObject,
	markingOf,
	readNetInstanceSnapshot,
	replayMarkingJournal,
	storeCompleted,
} from "../src/net-instance-record.ts";
import { elapsedAfter, reminded, reminderHandler, remindersOptions, requested } from "./delay-properties.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { arriveJob, contestedOptions, ready } from "./properties.ts";

const fallbackBudget = { ceiling: 10, used: 0, paused: false };

type StoredTests = NetInstanceRecord["activeFirings"][string]["tests"];

const emptyRead = { kind: "read" as const, arcId: "read:remind:0", place: reminded.id, tokens: [] };
const boundRead = { ...emptyRead, arcId: "read:remind:1", tokens: ["r2"] };
const inhibitor = { kind: "inhibitor" as const, arcId: "inhibitor:remind:0", place: reminded.id, tokens: ["r3", "r4"] };
function shadowTraversal<T>(arcs: readonly T[]): readonly T[] {
	return Object.freeze(Object.defineProperty(arcs, "forEach", { value: () => undefined }));
}

const wrongCount = "wrong test count for remind/1";
const wrongRead = "test does not match read:remind:1";
const wrongInhibitor = "test does not match inhibitor:remind:0";
const wrongBinding = "wrong read binding on read:remind:1";
const invalidTests: Record<string, readonly [tests: StoredTests, message: string]> = {
	missing: [[emptyRead, boundRead], wrongCount],
	extra: [[emptyRead, boundRead, inhibitor, inhibitor], wrongCount],
	reversed: [[boundRead, emptyRead, inhibitor], "test does not match read:remind:0"],
	kind: [[emptyRead, { ...boundRead, kind: "inhibitor" }, inhibitor], wrongRead],
	place: [[emptyRead, { ...boundRead, place: requested.id }, inhibitor], wrongRead],
	arcId: [[emptyRead, { ...boundRead, arcId: "read:remind:2" }, inhibitor], wrongRead],
	inhibitorKind: [[emptyRead, boundRead, { ...inhibitor, kind: "read" }], wrongInhibitor],
	inhibitorPlace: [[emptyRead, boundRead, { ...inhibitor, place: requested.id }], wrongInhibitor],
	inhibitorId: [[emptyRead, boundRead, { ...inhibitor, arcId: "inhibitor:remind:1" }], wrongInhibitor],
	colour: [[emptyRead, boundRead, { ...inhibitor, tokens: ["r3", 4] }], "invalid token on inhibitor:remind:0"],
	wrongValue: [[emptyRead, { ...boundRead, tokens: ["r1"] }, inhibitor], wrongBinding],
	missingValue: [[emptyRead, { ...boundRead, tokens: [] }, inhibitor], wrongBinding],
	extraValue: [[emptyRead, { ...boundRead, tokens: ["r2", "r2"] }, inhibitor], wrongBinding],
};

test.each(["active", "completed"])(
	"live state checks %s test evidence against the net without repeating expressions",
	async (phase) => {
		const clock = createClock();
		let calls = 0;
		const worker = reminderHandler((r) => elapsedAfter(r, 10), {
			id: transitionId("remind"),
			variables: { r: requested.colourSet },
			guard: () => true,
			inputs: [{ place: requested, expression: () => ["r1"] }],
			reads: shadowTraversal([
				{
					place: reminded,
					expression: () => {
						calls += 1;
						return [];
					},
				},
				{ place: reminded, variables: ["r"] },
			]),
			inhibitors: shadowTraversal([
				{
					place: reminded,
					expression: () => {
						calls += 1;
						return ["r3", "r4"];
					},
				},
			]),
			variants: { elapsed: { value: reminded.colourSet, outputs: [] } },
		});
		const runtime = createRuntime(remindersOptions(worker, clock));
		await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.initialize({ [requested.id]: ["r1"], [reminded.id]: ["r2"] }, context);
			await runReady();
			const before = calls;
			expect(before).toBeGreaterThan(0);
			if (phase === "completed") await settle();
			const write = (tests: StoredTests, binding: Record<string, string>): Promise<void> =>
				harness.commit(async (tx) => {
					const draft = await tx.doc(netInstanceRecord, cid);
					const firing = phase === "active" ? draft.activeFirings["remind/1"] : draft.lastChange?.completed[0];
					if (firing === undefined) throw new Error("missing reminder");
					firing.tests = tests;
					firing.binding = binding;
				}, context);
			const state = await instance.state(context);
			const valid = [emptyRead, boundRead, inhibitor];
			if (phase === "active") expect(state.activeFirings).toMatchObject({ "remind/1": { tests: valid } });
			else expect(state.lastChange).toMatchObject({ kind: "complete", completed: [{ tests: valid }] });
			for (const [defect, [tests, message]] of Object.entries(invalidTests)) {
				await write(tests, { r: "r2" });
				await expect(instance.state(context), defect).rejects.toThrow(new BrokenNetInstance(message));
			}
			await write(valid, {});
			await expect(instance.state(context)).rejects.toThrow(new BrokenNetInstance(wrongBinding));
			expect(calls).toBe(before);
		});
	},
);

test.each(["active", "completed"])(
	"live %s firings with tests use consuming arcs in declaration order",
	async (phase) => {
		const clock = createClock();
		let calls = 0;
		const empty = {
			place: requested,
			expression: () => {
				calls += 1;
				return [];
			},
		};
		const worker = reminderHandler((r) => elapsedAfter(r, 10), {
			id: transitionId("send:%"),
			variables: { r: requested.colourSet },
			guard: ({ r }) => r === "r1",
			inputs: shadowTraversal([
				empty,
				{ place: requested, variables: ["r"] },
				empty,
				{ place: requested, expression: () => ["r2"] },
			]),
			reads: [empty],
			inhibitors: [{ place: reminded, expression: () => ["r1"] }],
			variants: { elapsed: { value: reminded.colourSet, outputs: [{ place: reminded, expression: () => ["r1"] }] } },
		});
		const runtime = createRuntime(remindersOptions(worker, clock));
		await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.initialize({ [requested.id]: ["r1", "r2"] }, context);
			await runReady();
			if (phase === "completed") await settle();
			const before = calls;
			expect(before).toBeGreaterThan(0);
			const first = { arcId: "input:send%3A%25:1", place: requested.id, tokens: ["r1"] };
			const second = { ...first, arcId: "input:send%3A%25:3", tokens: ["r2"] };
			const output = { ...first, arcId: "output:send%3A%25:elapsed:0", place: reminded.id };
			const read = async (): Promise<CompletedFiring["inputs"] | undefined> => {
				const state = await instance.state(context);
				const firing = phase === "active" ? state.activeFirings["send:%/1"] : state.lastChange?.completed[0];
				return firing?.inputs;
			};
			await expect(read()).resolves.toStrictEqual([first, second]);
			const write = (inputs: NetInstanceRecord["activeFirings"][string]["inputs"]): Promise<void> =>
				harness.commit(async (tx) => {
					const draft = await tx.doc(netInstanceRecord, cid);
					const firing = phase === "active" ? draft.activeFirings["send:%/1"] : draft.lastChange?.completed[0];
					if (firing === undefined) throw new Error("missing reminder");
					firing.inputs = inputs;
				}, context);
			for (const inputs of [[second], [{ ...first, arcId: "input:send%3A%25:0", tokens: [] }, first]]) {
				await write(inputs);
				await expect(read()).resolves.toStrictEqual(inputs);
			}
			for (const inputs of [
				[output],
				[first, output],
				[first, { ...output, tokens: [] }],
				[second, first],
				[first, first],
				[{ ...first, place: reminded.id }],
				[{ ...first, arcId: "input:other:1" }],
				[{ ...first, arcId: "input:send%3A%25:4" }],
				[{ ...first, arcId: "input:send:%:1" }],
			]) {
				await write(inputs);
				await expect(read()).rejects.toThrow(new BrokenNetInstance("invalid consuming arcs for send:%/1"));
			}
			for (const inputs of [[], [{ ...first, tokens: [] }]]) {
				await write(inputs);
				await expect(read()).rejects.toThrow(new BrokenNetInstance("a firing with tests must consume a token"));
			}
			expect(calls).toBe(before);
		});
	},
);

test("a firing without tests cannot use an output as its consuming arc", async () => {
	const clock = createClock();
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness, settle }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		await instance.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);
		await settle();
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, cid);
			const completed = draft.lastChange?.completed[0];
			if (completed === undefined) throw new Error("missing completion");
			completed.inputs = completed.outputs;
		}, context);
		await expect(instance.state(context)).rejects.toThrow(
			new BrokenNetInstance("invalid consuming arcs for take-left/2"),
		);
	});
});

test.each(["take-left", "missing"])("an external revision cannot name %s as a source", async (transition) => {
	const clock = createClock();
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		await instance.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, cid);
			const change = draft.lastChange;
			const source = change?.completed[0];
			if (!change || !source) throw new Error("expected arrival");
			source.transition = transition;
			source.id = transition + "/1";
			change.started = [source.id];
		}, context);
		await expect(instance.state(context)).rejects.toThrow(
			new BrokenNetInstance("no source transition " + transition + " in net"),
		);
	});
});

test("source outputs cannot use an authored test ID even when the reader never fired", async () => {
	const clock = createClock();
	class Hidden<T> extends Array<T> {
		override [Symbol.iterator](): ArrayIterator<T> {
			return [].values();
		}
	}
	const opts = contestedOptions(definitionOrder, clock);
	const arc = { place: ready, expression: () => ["j1"] };
	const reader = {
		id: transitionId("wait:job"),
		variables: {},
		guard: () => false,
		inputs: [arc],
		outputs: [],
		reads: new Hidden(arc, arc),
		inhibitors: new Hidden(arc, arc),
	};
	const runtime = createRuntime({
		...opts,
		net: { ...opts.net, transitions: new Hidden<typeof arriveJob | typeof reader>(arriveJob, reader) },
	});
	await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		await instance.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);
		for (const arcId of ["read:wait%3Ajob:1", "inhibitor:wait%3Ajob:1"]) {
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, cid);
				const output = draft.lastChange?.completed[0]?.outputs[0];
				if (output === undefined) throw new Error("missing output");
				output.arcId = arcId;
			}, context);
			const stored = await harness.snapshot(netInstanceRecord, cid, context);
			expect(parseNetInstanceRecord(stored, fallbackBudget).lastChange?.completed[0]?.outputs[0]?.arcId).toBe(arcId);
			await expect(instance.state(context)).rejects.toThrow(
				new BrokenNetInstance("test arc " + arcId + " cannot move tokens"),
			);
		}
	});
});

test("live and historical revisions reject test evidence on a source completion", async () => {
	const clock = createClock();
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		const event = { transition: arriveJob.id, result: { variant: "ok", value: "j1" } };
		const delivered = await instance.deliver([event, event], context);
		expect(delivered.firings.map(({ tests }) => tests)).toStrictEqual([[], []]);
		expect((await instance.state(context)).lastChange?.completed).toStrictEqual(delivered.firings);
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, cid);
			const source = draft.lastChange?.completed[1];
			if (source === undefined) throw new Error("missing second source");
			source.tests = [{ kind: "read", arcId: "read:arrive:0", place: "ready", tokens: ["j1"] }];
		}, context);
		const stored = await harness.snapshot(netInstanceRecord, cid, context);
		expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(BrokenNetInstance);
		await expect(instance.state(context)).rejects.toThrow(BrokenNetInstance);
	});
});

describe("firing evidence in one stored revision", () => {
	const route = {
		id: "route/1",
		transition: transitionId("route"),
		binding: {},
		startedAt: 1,
		inputs: [{ arcId: "input:route:0", place: placeId("paid"), tokens: ["order"] }],
		tests: [],
	};
	const revision = {
		...netInstanceRecord.definition.initial(),
		net: "orders",
		graphVersion: "orders-v1",
		initialized: true,
		nextFiringId: 4,
		sourceFirings: 2,
		budget: { ...fallbackBudget, used: 2 },
		activeFirings: { [route.id]: { ...route, coordinatorTaskId: 7 } },
		lastChange: { kind: "budget", at: 5, started: [], completed: [] },
	};
	const latest = { ...route, id: "route/4", startedAt: 5, coordinatorTaskId: 9 };
	const withLatest = { ...revision, activeFirings: { [latest.id]: latest } };
	const result = { completedAt: 5, variant: "done", value: null, outputs: [] };
	const sink = { ...route, ...result, id: "route/2" };
	const pay = { ...sink, id: "pay/3", transition: "pay", startedAt: 5, inputs: [] };
	const repeat = { ...pay, id: "pay/4" };
	const afterSink = {
		...revision,
		nextFiringId: 2,
		sourceFirings: 1,
		budget: { ...fallbackBudget, used: 1 },
		activeFirings: {},
		lastChange: { kind: "complete", at: 5, started: [], completed: [sink] },
	};

	test("requires lastChange on initialized stored revisions even after a sink empties the marking", () => {
		const initial = netInstanceRecord.definition.initial();
		expect(parseNetInstanceRecord(initial, fallbackBudget).lastChange).toBeNull();
		expect(parseNetInstanceRecord(afterSink, fallbackBudget).lastChange).toStrictEqual(afterSink.lastChange);
		expect(() => parseNetInstanceRecord({ ...afterSink, lastChange: null }, fallbackBudget)).toThrow(
			new BrokenNetInstance("initialized net instance is missing lastChange"),
		);
	});

	test("live and historical markings detach nested tokens even at a place named __proto__", () => {
		const items = [true, 3];
		const marking = { ["__proto__"]: [{ items }] };
		Object.setPrototypeOf(marking, null);
		const live = markingOf(marking);
		const historical = parseNetInstanceRecord({ ...revision, marking }, fallbackBudget);
		items.length = 0;
		const expected = { ["__proto__"]: [{ items: [true, 3] }] };
		expect(live).toStrictEqual(expected);
		expect(historical.marking).toStrictEqual(expected);
		expect(Object.getOwnPropertyDescriptor(live, "__proto__")).toStrictEqual(
			Object.getOwnPropertyDescriptor(historical.marking, "__proto__"),
		);
	});

	test("historical input movements and test evidence reject missing token positions", () => {
		const sparse = ["order"];
		Reflect.deleteProperty(sparse, 0);
		const input = { arcId: "input:route:0", place: "paid", tokens: sparse };
		const evidence = { ...input, arcId: "read:route:0", place: "approved", kind: "read" };
		for (const changes of [{ inputs: [input] }, { tests: [evidence] }]) {
			const stored = {
				...revision,
				activeFirings: { [route.id]: { ...revision.activeFirings[route.id], ...changes } },
			};
			expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(
				new BrokenNetInstance("stored token list is sparse"),
			);
		}
	});

	test("requires a graph version after initialization", () => {
		expect(parseNetInstanceRecord(afterSink, fallbackBudget).graphVersion).toBe("orders-v1");
		expect(() => parseNetInstanceRecord({ ...afterSink, graphVersion: "" }, fallbackBudget)).toThrow(
			new BrokenNetInstance("initialized net instance revision is missing graphVersion"),
		);
	});

	test("requires a plain stored budget with a safe ceiling that covers all starts", () => {
		const full = { ...revision.budget, ceiling: 2 };
		expect(parseNetInstanceRecord({ ...revision, budget: full }, fallbackBudget).budget).toStrictEqual(full);
		const nonPlain = { ...full };
		Object.setPrototypeOf(nonPlain, {});
		for (const budget of [nonPlain, { ...full, ceiling: 1 }, { ...full, ceiling: Number.MAX_SAFE_INTEGER + 1 }]) {
			expect(() => parseNetInstanceRecord({ ...revision, budget }, fallbackBudget)).toThrow(
				new BrokenNetInstance("stored net instance budget is malformed"),
			);
		}
	});

	test("counts source firings and all internal starts, including completed firings", () => {
		expect(parseNetInstanceRecord(revision, fallbackBudget).budget.used).toBe(2);
		for (const nextFiringId of [3, 5]) {
			expect(() => parseNetInstanceRecord({ ...revision, nextFiringId }, fallbackBudget)).toThrow(
				new BrokenNetInstance("firing counter does not match source firings and committed starts"),
			);
		}
	});

	test("counts visible firings against the correct totals", () => {
		const reserved = { kind: "reserve", at: 1, started: [route.id], completed: [] };
		const external = { kind: "external", at: 5, started: [pay.id, repeat.id], completed: [pay, repeat] };
		const insufficient = [
			{ ...revision, nextFiringId: 1, sourceFirings: 1, budget: fallbackBudget, lastChange: reserved },
			{ ...revision, nextFiringId: 1, sourceFirings: 1, budget: fallbackBudget },
			{ ...afterSink, activeFirings: revision.activeFirings },
			{ ...revision, sourceFirings: 1, budget: { ...fallbackBudget, used: 3 }, lastChange: external },
			{ ...revision, sourceFirings: 4, budget: fallbackBudget, lastChange: external },
		];
		for (const stored of insufficient) {
			expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(
				new BrokenNetInstance("stored counts do not cover the visible source and internal firings"),
			);
		}
	});

	test("no firings precede initialization", () => {
		const empty = { ...revision, activeFirings: {}, budget: fallbackBudget, nextFiringId: 0, sourceFirings: 0 };
		const init = { ...empty, lastChange: { ...empty.lastChange, kind: "init" } };
		for (const stored of [init, { ...empty, initialized: false }]) {
			expect(parseNetInstanceRecord(stored, fallbackBudget).budget.used).toBe(0);
			expect(() => parseNetInstanceRecord({ ...stored, nextFiringId: 1, sourceFirings: 1 }, fallbackBudget)).toThrow(
				new BrokenNetInstance("firing counter must be zero at or before initialization"),
			);
		}
	});

	test("rejects an active firing stored under a different ID", () => {
		expect(parseNetInstanceRecord(revision, fallbackBudget).activeFirings).toStrictEqual(revision.activeFirings);
		const activeFirings = { [sink.id]: revision.activeFirings[route.id] };
		expect(() => parseNetInstanceRecord({ ...revision, activeFirings }, fallbackBudget)).toThrow(
			new BrokenNetInstance("active firing ID does not match its key"),
		);
	});

	test("checks the transition and firing number even when the active ID matches its key", () => {
		expect(parseNetInstanceRecord(withLatest, fallbackBudget).activeFirings).toStrictEqual(withLatest.activeFirings);
		for (const id of ["other/4", "route/5"]) {
			const activeFirings = { [id]: { ...latest, id } };
			expect(() => parseNetInstanceRecord({ ...revision, activeFirings }, fallbackBudget)).toThrow(
				new BrokenNetInstance(`firing ID ${id} is inconsistent with the firing counter`),
			);
		}
	});

	test.each([
		{ kind: "reserve", started: [], completed: [] },
		{ kind: "reserve", started: [route.id, sink.id], completed: [] },
		{ kind: "reserve", started: [route.id, route.id], completed: [] },
		{ kind: "complete", started: [], completed: [] },
		{ kind: "complete", started: [], completed: [sink, pay] },
		{ kind: "complete", started: [route.id], completed: [sink] },
		{ kind: "external", started: [], completed: [] },
		{ kind: "external", started: [pay.id], completed: [pay, repeat] },
		{ kind: "external", started: [pay.id, repeat.id], completed: [pay] },
		{ kind: "external", started: [pay.id, repeat.id], completed: [repeat, pay] },
		{ kind: "external", started: [pay.id, "refund/4"], completed: [pay, repeat] },
		{ kind: "external", started: [pay.id, pay.id], completed: [pay, pay] },
		{ kind: "init", started: [route.id], completed: [] },
		{ kind: "init", started: [], completed: [sink] },
		{ kind: "budget", started: [route.id], completed: [] },
		{ kind: "budget", started: [], completed: [sink] },
	])("rejects inconsistent $kind evidence (case %#)", (change) => {
		const stored = { ...revision, lastChange: { ...change, at: 5 } };
		expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(
			new BrokenNetInstance(`inconsistent firing evidence for ${change.kind} change`),
		);
	});

	test("a reservation cannot also complete an earlier firing", () => {
		const reserve = { kind: "reserve", at: 5, started: [latest.id], completed: [] };
		expect(parseNetInstanceRecord({ ...withLatest, lastChange: reserve }, fallbackBudget).lastChange).toStrictEqual(
			reserve,
		);
		const lastChange = { ...reserve, completed: [sink] };
		expect(() => parseNetInstanceRecord({ ...withLatest, lastChange }, fallbackBudget)).toThrow(
			new BrokenNetInstance("inconsistent firing evidence for reserve change"),
		);
	});

	test("a completion or budget change cannot claim the latest active firing as a start", () => {
		for (const change of [
			{ kind: "complete", completed: [sink] },
			{ kind: "budget", completed: [] },
		]) {
			const current = { ...change, at: 5, started: [] };
			expect(
				parseNetInstanceRecord({ ...withLatest, lastChange: current }, fallbackBudget).lastChange,
			).toStrictEqual(current);
			const lastChange = { ...current, started: [latest.id] };
			expect(() => parseNetInstanceRecord({ ...withLatest, lastChange }, fallbackBudget)).toThrow(
				new BrokenNetInstance(`inconsistent firing evidence for ${change.kind} change`),
			);
		}
	});

	test("a reservation must name the latest starts in order even when older firings are active", () => {
		const stored = {
			...revision,
			nextFiringId: 2,
			sourceFirings: 0,
			activeFirings: { ...revision.activeFirings, [sink.id]: { ...route, id: sink.id, coordinatorTaskId: 8 } },
		};
		const read = (started: readonly string[]): readonly string[] | undefined => {
			const lastChange = { kind: "reserve", at: 1, started, completed: [] };
			return parseNetInstanceRecord({ ...stored, lastChange }, fallbackBudget).lastChange?.started;
		};
		expect(read([sink.id])).toStrictEqual([sink.id]);
		expect(read([route.id, sink.id])).toStrictEqual([route.id, sink.id]);
		const invalid = new BrokenNetInstance("inconsistent firing evidence for reserve change");
		expect(() => read([route.id, "missing/2"])).toThrow(invalid);
		expect(() => read([route.id])).toThrow(invalid);
		expect(() => read([sink.id, route.id])).toThrow(invalid);
		expect(() => read([sink.id, sink.id])).toThrow(invalid);
	});

	test("rejects reversed or skipped source IDs even when starts and completions agree", () => {
		const first = { ...pay, id: "pay/1", startedAt: 2, completedAt: 2 };
		const hold = { ...pay, id: "hold/2", transition: "hold" };
		const stored = { ...revision, nextFiringId: 3, sourceFirings: 3, budget: fallbackBudget, activeFirings: {} };
		const read = (completed: readonly (typeof pay)[]): readonly string[] | undefined => {
			const started = completed.map(({ id }) => id);
			const lastChange = { kind: "external", at: 5, started, completed };
			return parseNetInstanceRecord({ ...stored, lastChange }, fallbackBudget).lastChange?.started;
		};
		expect(read([first, hold, pay])).toStrictEqual(["pay/1", "hold/2", "pay/3"]);
		const invalid = new BrokenNetInstance("inconsistent firing evidence for external change");
		expect(() => read([pay, hold, first])).toThrow(invalid);
		expect(() => read([first, pay])).toThrow(invalid);
		expect(() => read([hold])).toThrow(invalid);
	});

	test("rejects reused firing numbers across active and completed transitions", () => {
		const post = { ...route, id: "post/2", transition: "post", coordinatorTaskId: 8 };
		const stored = { ...revision, nextFiringId: 2, activeFirings: { [post.id]: post } };
		const source = { ...pay, id: "pay/2" };
		const external = {
			...stored,
			sourceFirings: 1,
			budget: { ...fallbackBudget, used: 1 },
			lastChange: { kind: "external", at: 5, started: [source.id], completed: [source] },
		};
		const internal = {
			...stored,
			sourceFirings: 0,
			lastChange: { kind: "complete", at: 5, started: [], completed: [sink] },
		};
		for (const record of [external, internal]) {
			expect(() => parseNetInstanceRecord(record, fallbackBudget)).toThrow(
				new BrokenNetInstance("firing number 2 is used more than once"),
			);
		}
	});

	test("rejects two active transitions with the same firing number", () => {
		const post = { ...route, id: "post/1", transition: "post", coordinatorTaskId: 8 };
		const stored = {
			...revision,
			activeFirings: { ...revision.activeFirings, [post.id]: post },
		};
		expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(
			new BrokenNetInstance("firing number 1 is used more than once"),
		);
	});

	test("live state rejects an active firing that reuses a source firing number", async () => {
		const clock = createClock();
		const runtime = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([runtime.extension], clock);
		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			const instance = runtime.instance(harness, cid);
			await instance.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);
			const status = await instance.scheduling(context);
			if (status.status !== "scheduled") throw new Error("expected scheduled selection");
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, cid);
				const source = draft.lastChange?.completed[0];
				if (source === undefined || draft.lastChange === null) throw new Error("missing source firing");
				draft.nextFiringId = 2;
				draft.budget = { ...fallbackBudget, used: 1 };
				source.id = "arrive/2";
				draft.lastChange.started = [source.id];
				draft.activeFirings["take-left/2"] = {
					id: "take-left/2",
					transition: "take-left",
					binding: { j: "j2" },
					startedAt: 0,
					inputs: [{ arcId: "input:take-left:0", place: "ready", tokens: ["j2"] }],
					tests: [],
					coordinatorTaskId: status.taskId,
				};
			}, context);
			await expect(instance.state(context)).rejects.toThrow("firing number 2 is used more than once");
		});
	});

	test("rejects a firing that is both active and completed in the same revision", () => {
		const stored = {
			...revision,
			nextFiringId: 1,
			sourceFirings: 0,
			budget: { ...fallbackBudget, used: 1 },
		};
		const completed = [{ ...route, ...result }];
		for (const kind of ["external", "complete"]) {
			const started = kind === "external" ? [route.id] : [];
			const lastChange = { kind, at: 5, started, completed };
			expect(() => parseNetInstanceRecord({ ...stored, lastChange }, fallbackBudget)).toThrow(
				new BrokenNetInstance("completed firing route/1 is still active"),
			);
		}
	});

	test.each(["route/0", "route/1.5", "route/5", "route/02", "other/2"])(
		"rejects a completed ID outside the transition or firing counter: %s",
		(id) => {
			const lastChange = { kind: "complete", at: 5, started: [], completed: [{ ...sink, id }] };
			expect(() => parseNetInstanceRecord({ ...revision, lastChange }, fallbackBudget)).toThrow(
				new BrokenNetInstance(`firing ID ${id} is inconsistent with the firing counter`),
			);
		},
	);

	test("preserves the original test evidence when storing and reading a completion", () => {
		const firing: CompletedFiring = {
			...sink,
			tests: [
				{ arcId: "read:route:0", kind: "read", place: "approved", tokens: [{ order: 3 }] },
				{ arcId: "inhibitor:route:0", kind: "inhibitor", place: "hold", tokens: [] },
			],
		};
		const stored = storeCompleted(firing);
		const snapshot = readNetInstanceSnapshot(
			{ ...afterSink, lastChange: { kind: "complete", at: 5, started: [], completed: [stored] } },
			fallbackBudget,
		);
		stored.tests.length = 0;
		expect(snapshot.lastChange?.completed).toStrictEqual([firing]);
	});

	test("a recorded test cannot move tokens on this firing or another one", () => {
		const arcId = "read:route:0";
		const tests = [{ ...emptyRead, arcId }];
		const movement = { arcId, place: "paid", tokens: ["order"] };
		const active = { ...route, coordinatorTaskId: 7 };
		const activeFirings = { [route.id]: { ...active, tests } };
		const batch = {
			kind: "external",
			at: 5,
			started: [pay.id, repeat.id],
			completed: [pay, { ...repeat, outputs: [movement] }],
		};
		const complete = { ...afterSink.lastChange, completed: [{ ...sink, tests, inputs: [movement] }] };
		for (const record of [
			{ ...revision, activeFirings, lastChange: batch },
			{ ...afterSink, lastChange: complete },
			{
				...revision,
				activeFirings: { [route.id]: { ...active, inputs: [movement] } },
				lastChange: { ...complete, completed: [{ ...sink, tests }] },
			},
		]) {
			expect(() => parseNetInstanceRecord(record, fallbackBudget)).toThrow(
				new BrokenNetInstance("test arc " + arcId + " cannot move tokens"),
			);
		}
	});

	test.each(["active", "completed"])("historical %s tests use consecutive IDs with reads first", (phase) => {
		const transition = "route:%";
		const inputs = [{ arcId: "input:route%3A%25:0", place: "paid", tokens: ["order"] }];
		const read = { ...emptyRead, arcId: "read:route%3A%25:0" };
		const nextRead = { ...read, arcId: "read:route%3A%25:1" };
		const thirdRead = { ...read, arcId: "read:route%3A%25:2" };
		const absent = { ...inhibitor, arcId: "inhibitor:route%3A%25:0" };
		const nextAbsent = { ...absent, arcId: "inhibitor:route%3A%25:1" };
		const parse = (tests: StoredTests): readonly TestEvidence[] | undefined => {
			const firing = { ...route, id: transition + "/1", transition, inputs, tests };
			if (phase === "active") {
				const activeFirings = { [firing.id]: { ...firing, coordinatorTaskId: 7 } };
				return parseNetInstanceRecord({ ...revision, activeFirings }, fallbackBudget).activeFirings[firing.id]
					?.tests;
			}
			const lastChange = { ...afterSink.lastChange, completed: [{ ...firing, ...result }] };
			return parseNetInstanceRecord({ ...afterSink, lastChange }, fallbackBudget).lastChange?.completed[0]?.tests;
		};
		for (const tests of [[read], [absent], [read, nextRead, thirdRead, absent, nextAbsent]]) {
			expect(parse(tests)).toStrictEqual(tests);
		}
		for (const tests of [
			[absent, read],
			[read, absent, nextRead],
			[nextRead],
			[read, thirdRead],
			[read, nextAbsent],
			[read, read],
			[read, absent, absent],
			[read, inhibitor],
			[{ ...read, kind: "inhibitor" as const }],
			[{ ...read, arcId: "read:route:%:0" }],
			[{ ...read, arcId: "read:route%3A%25:00" }],
		]) {
			expect(() => parse(tests)).toThrow(new BrokenNetInstance("invalid test sequence for route:%/1"));
		}
	});

	test("active and completed tests require a consumed token", () => {
		const tests = [{ ...emptyRead, arcId: "read:route:0" }];
		const emptyInput = { arcId: "input:route:0", place: "paid", tokens: [] };
		for (const inputs of [[], [emptyInput]]) {
			const activeFirings = { [route.id]: { ...latest, id: route.id, inputs, tests } };
			const completed = [{ ...sink, inputs, tests }];
			for (const stored of [
				{ ...revision, activeFirings },
				{ ...afterSink, lastChange: { ...afterSink.lastChange, completed } },
			]) {
				expect(() => parseNetInstanceRecord(stored, fallbackBudget)).toThrow(
					new BrokenNetInstance("a firing with tests must consume a token"),
				);
			}
		}
	});

	test("a historical source cannot claim a consumed input", () => {
		const lastChange = {
			kind: "external",
			at: 5,
			started: [pay.id, repeat.id],
			completed: [pay, { ...repeat, inputs: route.inputs }],
		};
		expect(() => parseNetInstanceRecord({ ...revision, lastChange }, fallbackBudget)).toThrow(
			new BrokenNetInstance("source firing pay/4 cannot have inputs or tests"),
		);
	});
	test("accepts repeated sources in order and a sink completion while another firing stays active", () => {
		const batch = { kind: "external", at: 5, started: [pay.id, repeat.id], completed: [pay, repeat] };
		const completion = { kind: "complete", at: 5, started: [], completed: [sink] };
		for (const lastChange of [batch, completion]) {
			const parsed = parseNetInstanceRecord({ ...revision, lastChange }, fallbackBudget);
			expect(parsed.lastChange).toStrictEqual(lastChange);
			expect(parsed.activeFirings).toStrictEqual(revision.activeFirings);
		}
	});
});

describe("netInstanceRecord schema, checkpoints, and journal replay", () => {
	test("configures rewindable history with periodic checkpoints", () => {
		expect(netInstanceRecord.definition).toMatchObject({
			kind: "petrus.net-instance",
			version: 2,
			history: "rewindable",
		});
		expect(netInstanceRecord.definition.initial()).toMatchObject({ model: "scheduled-v1", stamp: "" });
		expect(
			netInstanceRecord.definition.checkpointWhen(netInstanceRecord.definition.initial(), [], {
				deltasSinceBase: CHECKPOINT_INTERVAL - 1,
			}),
		).toBe(false);
		expect(
			netInstanceRecord.definition.checkpointWhen(netInstanceRecord.definition.initial(), [], {
				deltasSinceBase: CHECKPOINT_INTERVAL,
			}),
		).toBe(true);
	});

	test("live and historical records require nonnegative safe firing counters", () => {
		const initial = netInstanceRecord.definition.initial();
		assertStoredInstance(initial);
		expect(parseNetInstanceRecord(initial, fallbackBudget).initialized).toBe(false);
		for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
			for (const counters of [{ nextFiringId: count }, { sourceFirings: count }]) {
				const record = { ...initial, ...counters };
				expect(() => {
					assertStoredInstance(record);
				}).toThrow(new BrokenNetInstance("stored net instance record does not match the scheduled-v1 schema"));
				expect(() => parseNetInstanceRecord(record, fallbackBudget)).toThrow(
					new BrokenNetInstance("stored net instance revision does not match the scheduled-v1 schema"),
				);
			}
		}
	});

	test("accepts the last safe firing number after initialization", () => {
		const stored = netInstanceRecord.definition.initial();
		stored.net = "orders";
		stored.graphVersion = "orders-v1";
		stored.initialized = true;
		stored.budget = fallbackBudget;
		stored.nextFiringId = Number.MAX_SAFE_INTEGER;
		stored.sourceFirings = Number.MAX_SAFE_INTEGER;
		stored.lastChange = { kind: "budget", at: 12, started: [], completed: [] };
		assertStoredInstance(stored);
		expect(parseNetInstanceRecord(stored, fallbackBudget).budget.used).toBe(0);
	});

	test("a parsed revision cannot replace a missing initialized budget with fresh credit", () => {
		const initial = netInstanceRecord.definition.initial();
		expect(parseNetInstanceRecord(initial, fallbackBudget).budget).toStrictEqual(fallbackBudget);
		const budget = { ...fallbackBudget, ceiling: 7 };
		expect(parseNetInstanceRecord({ ...initial, budget }, fallbackBudget).budget).toStrictEqual(budget);
		const initialized = {
			...initial,
			net: "orders",
			graphVersion: "orders-v1",
			initialized: true,
			lastChange: { kind: "init", at: 1, started: [], completed: [] },
		};
		expect(parseNetInstanceRecord({ ...initialized, budget }, fallbackBudget).budget).toStrictEqual(budget);
		expect(() => parseNetInstanceRecord(initialized, fallbackBudget)).toThrow(
			new BrokenNetInstance("initialized net instance is missing budget"),
		);
	});

	test("only a missing budget before initialization can use the fallback", () => {
		for (const missing of [null, undefined]) {
			expect(checkedStoredBudget(false, missing, fallbackBudget)).toStrictEqual(fallbackBudget);
			expect(() => checkedStoredBudget(true, missing, fallbackBudget)).toThrow(
				new BrokenNetInstance("initialized net instance is missing budget"),
			);
		}
		const invalidPause = { ...fallbackBudget };
		Reflect.set(invalidPause, "paused", 0);
		for (const budget of [{ ...fallbackBudget, used: -1 }, invalidPause]) {
			expect(() => checkedStoredBudget(false, budget, fallbackBudget)).toThrow(
				new BrokenNetInstance("stored net instance budget is malformed"),
			);
		}
	});

	test("parseNetInstanceRecord parses valid snapshots including active firings, errors, and completed firings", () => {
		const raw = {
			net: "orders",
			graphVersion: "v2",
			model: EXECUTION_MODEL,
			initialized: true,
			stamp: "s1",
			nextFiringId: 3,
			sourceFirings: 1,
			budget: { ceiling: 10, used: 2, paused: false },
			marking: { paid: ["o1"] },
			enabled: { kind: "error", message: "guard failed" },
			activeFirings: {
				"route/2": {
					id: "route/2",
					transition: "route",
					binding: { o: "o1" },
					startedAt: 10,
					inputs: [{ arcId: "input:route:0", place: "paid", tokens: ["o1"] }],
					tests: [{ arcId: "read:route:0", kind: "read", place: "approved", tokens: ["o1"] }],
					coordinatorTaskId: 7,
				},
			},
			lastChange: {
				kind: "complete",
				at: 20,
				started: [],
				completed: [
					{
						id: "route/1",
						transition: "route",
						binding: { o: "o0" },
						startedAt: 5,
						completedAt: 20,
						inputs: [{ arcId: "input:route:0", place: "paid", tokens: ["o0"] }],
						tests: [{ arcId: "inhibitor:route:0", kind: "inhibitor", place: "hold", tokens: [] }],
						variant: "done",
						value: null,
						outputs: [{ arcId: "output:route:done:0", place: "shipped", tokens: ["o0"] }],
					},
				],
			},
		};
		const parsed = parseNetInstanceRecord(raw, fallbackBudget);
		expect(parsed.graphVersion).toBe("v2");
		expect(parsed.enabled).toStrictEqual({ kind: "error", message: "guard failed" });
		expect(parsed.activeFirings["route/2"]?.tests).toHaveLength(1);
		expect(parsed.lastChange?.completed[0]?.outputs).toHaveLength(1);
	});

	test("parseNetInstanceRecord rejects bad schemas, unsupported models, and non-finite numbers", () => {
		expect(() => parseNetInstanceRecord(null, fallbackBudget)).toThrow(BrokenNetInstance);
		expect(() =>
			parseNetInstanceRecord({ ...netInstanceRecord.definition.initial(), model: "old-v0" }, fallbackBudget),
		).toThrow("unsupported net instance model old-v0");
		expect(() =>
			parseNetInstanceRecord(
				{ ...netInstanceRecord.definition.initial(), marking: { a: [Number.NaN] } },
				fallbackBudget,
			),
		).toThrow("non-finite number");
		expect(() =>
			parseNetInstanceRecord(
				{ ...netInstanceRecord.definition.initial(), marking: { a: [undefined] } },
				fallbackBudget,
			),
		).toThrow("not a JSON value");
	});

	test("requires a plain stored marking with an array of tokens at each place", () => {
		const stored = netInstanceRecord.definition.initial();
		stored.marking = { paid: ["order"] };
		expect(markingOf(stored.marking)).toStrictEqual({ paid: ["order"] });
		Reflect.set(stored.marking, "paid", "order");
		expect(() => markingOf(stored.marking)).toThrow(
			new BrokenNetInstance("stored marking for place paid must be an array"),
		);
		const inherited = { paid: ["order"] };
		Object.setPrototypeOf(inherited, { pending: [] });
		for (const invalid of [[], null, undefined, inherited]) {
			Reflect.set(stored, "marking", invalid);
			expect(() => {
				assertStoredInstance(stored);
			}).toThrow(new BrokenNetInstance("stored marking must be a plain object"));
			expect(() => markingOf(stored.marking)).toThrow(
				new BrokenNetInstance("stored marking must be a plain object"),
			);
		}
	});

	test("historical revisions reject sparse token lists and non-JSON records", () => {
		const sparse: unknown[] = [1];
		Reflect.deleteProperty(sparse, 0);
		const shell = netInstanceRecord.definition.initial();
		const inherited = { paid: [1] };
		Object.setPrototypeOf(inherited, { pending: [] });
		for (const marking of [{ paid: sparse }, { paid: [{ items: sparse }] }]) {
			expect(() => parseNetInstanceRecord({ ...shell, marking }, fallbackBudget)).toThrow(
				new BrokenNetInstance("stored token list is sparse"),
			);
		}
		expect(() => parseNetInstanceRecord({ ...shell, marking: { paid: [inherited] } }, fallbackBudget)).toThrow(
			new BrokenNetInstance("stored token is not a JSON value"),
		);
		expect(() => parseNetInstanceRecord({ ...shell, marking: inherited }, fallbackBudget)).toThrow(
			new BrokenNetInstance("stored marking must be a plain object"),
		);
	});

	test("stored bindings normalize negative zero to JSON zero", () => {
		expect(jsonObject({ offset: -0 }).offset).toBe(0);
	});

	test("rejects holes, undefined values and non-finite numbers inside stored tokens", () => {
		const items: JsonValue[] = [1];
		const marking = { paid: [{ items }] };
		expect(markingOf(marking)).toStrictEqual({ paid: [{ items: [1] }] });
		Reflect.deleteProperty(items, 0);
		expect(() => markingOf(marking)).toThrow(new RangeError("sparse arrays are not valid JSON"));
		Reflect.set(items, 0, undefined);
		expect(() => markingOf(marking)).toThrow(new RangeError("undefined is not valid JSON"));
		items[0] = Number.POSITIVE_INFINITY;
		expect(() => markingOf(marking)).toThrow(new RangeError("non-finite number Infinity is not valid JSON"));
	});

	test("replays marking journal append, remove, and drop operations cleanly", () => {
		const marking: Record<string, JsonValue[]> = {};
		const a = placeId("a");
		replayMarkingJournal(marking, [
			{ kind: "append", place: a, tokens: [{ k: [1, 2] }, "x"] },
			{ kind: "append", place: a, tokens: [true] },
			{ kind: "remove", place: a, index: 1 },
		]);
		expect(marking).toStrictEqual({ a: [{ k: [1, 2] }, true] });
		replayMarkingJournal(marking, [{ kind: "drop", place: a }]);
		expect(marking).toStrictEqual({});
		expect(jsonObject({ a: [1, { b: null }] })).toStrictEqual({ a: [1, { b: null }] });
	});
});
