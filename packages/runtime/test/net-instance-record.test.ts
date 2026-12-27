import type { JsonValue } from "@earendil-works/chord/json";
import { describe, expect, test } from "vitest";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { CompletedFiring } from "../src/index.ts";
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
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { arriveJob, contestedOptions } from "./properties.ts";

const fallbackBudget = { ceiling: 10, used: 0, paused: false };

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
