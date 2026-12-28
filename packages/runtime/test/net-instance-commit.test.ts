import type { ConversationId, Harness, TaskId } from "@earendil-works/pi-durable";
import type { Net, PlainTransition, Token } from "@petrus/petri-net";
import {
	DEFAULT_RESULT,
	definitionOrder,
	indexMarking,
	markingOfIndexed,
	placeId,
	transitionId,
} from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import type { CompletedFiring, NetInstance, NetInstanceRecord } from "../src/index.ts";
import { BrokenNetInstance, createRuntime, netInstanceRecord } from "../src/index.ts";
import { authoredTestIds } from "../src/runtime.ts";
import { createNetInstanceCache } from "../src/net-instance-cache.ts";
import type { NetInstanceParts, ReserveOutcome, StartCoordinator } from "../src/net-instance-commit.ts";
import {
	cloneMarkingInput,
	cloneSourceEvents,
	completeFiringInTx,
	deliverInTx,
	initializeInTx,
	raiseStartLimitInTx,
	reserveStepInTx,
} from "../src/net-instance-commit.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { arriveJob, contested, contestedOptions, ready } from "./properties.ts";

const arrival = { transition: arriveJob.id, result: { variant: "ok", value: "j1" } };

async function withInstance(run: (instance: NetInstance, harness: Harness) => Promise<void>): Promise<void> {
	const clock = createClock(1);
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	await inProcess(createDisk([runtime.extension], clock), {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		await run(runtime.instance(harness, cid), harness);
	});
}

describe("net-instance commit header checks and graph version pinning", () => {
	test("rejects mismatched net name, graphVersion, and execution model", async () => {
		const clock = createClock(1);
		const rt1 = createRuntime({ ...contestedOptions(definitionOrder, clock), graphVersion: "v1" });
		const rtOtherVersion = createRuntime({ ...contestedOptions(definitionOrder, clock), graphVersion: "v2" });
		const rtOtherName = createRuntime({
			...contestedOptions(definitionOrder, clock),
			name: "other-net",
			graphVersion: "v1",
		});
		const disk = createDisk([rt1.extension], clock);

		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			await rt1
				.instance(harness, cid)
				.deliver([{ transition: arriveJob.id, result: { variant: "ok", value: "j1" } }], context);

			await expect(rtOtherVersion.instance(harness, cid).state(context)).rejects.toThrow(
				"pinned to graph version v1",
			);
			await expect(rtOtherName.instance(harness, cid).state(context)).rejects.toThrow(
				"holds an instance of the net contested",
			);

			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, cid);
				draft.graphVersion = "";
			}, context);
			await expect(rt1.instance(harness, cid).state(context)).rejects.toThrow(
				"initialized net instance is missing graphVersion",
			);
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, cid);
				draft.graphVersion = "v1";
				draft.model = "legacy-v0";
			}, context);
			const invalid = rt1.instance(harness, cid).state(context);
			await expect(invalid).rejects.toThrow(BrokenNetInstance);
			await expect(invalid).rejects.toThrow(
				"the instance uses execution model legacy-v0; create a fresh scheduled-v1 instance",
			);
		});
	});

	test("rejects unknown source transitions in deliver", async () => {
		const clock = createClock(1);
		const rt = createRuntime(contestedOptions(definitionOrder, clock));
		const disk = createDisk([rt.extension], clock);
		await inProcess(disk, {}, async ({ harness }) => {
			const cid = (await harness.root(context)).id;
			await expect(
				rt.instance(harness, cid).deliver([{ transition: transitionId("ghost") }], context),
			).rejects.toThrow("unknown transition ghost");
		});
	});
});

test("empty delivery opens no document and initialization cannot share a commit with delivery", async () => {
	await withInstance(async (instance, harness) => {
		expect(await instance.deliver([], context)).toStrictEqual({ at: 1, firings: [] });
		expect(await harness.snapshot(netInstanceRecord, instance.conversationId, context)).toBeUndefined();
		await expect(
			harness.commit(async (tx) => {
				await instance.initializeInTx(tx, {});
				await instance.deliverInTx(tx, [arrival]);
			}, context),
		).rejects.toThrow("cannot combine deliverInTx");
		await expect(
			harness.commit(async (tx) => {
				await instance.deliverInTx(tx, [arrival]);
				await instance.initializeInTx(tx, {});
			}, context),
		).rejects.toThrow("cannot combine initializeInTx");
		expect(await instance.initialize({}, context)).toMatchObject({ kind: "initialized" });
		expect((await instance.deliver([arrival], context)).firings).toMatchObject([{ id: "arrive/1" }]);
	});
});

test("initialization, inspection and delivery report every invalid token", async () => {
	await withInstance(async (instance, harness) => {
		const marking = { [ready.id]: [1, 2] };
		const problems = "marking: 1 on ready is not in Job; marking: 2 on ready is not in Job";
		await expect(instance.initialize(marking, context)).rejects.toThrow(`invalid initial marking: ${problems}`);
		await instance.initialize({}, context);
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, instance.conversationId);
			draft.marking = marking;
		}, context);
		const error = new BrokenNetInstance(`invalid stored marking: ${problems}`);
		await expect(instance.state(context)).rejects.toThrow(error);
		await expect(instance.deliver([arrival], context)).rejects.toThrow(error);
	});
});

test("a rejected source reports the invalid binding or result and leaves no document", async () => {
	await withInstance(async (instance, harness) => {
		await harness.commit(async (tx) => {
			await expect(
				instance.deliverInTx(tx, [arrival, { ...arrival, binding: { first: 1, second: 2 } }]),
			).rejects.toThrow(
				"cannot fire source arrive: arrive: first is not a variable; arrive: second is not a variable",
			);
			await expect(instance.deliverInTx(tx, [{ transition: arrival.transition }])).rejects.toThrow(
				"cannot fire source arrive: arrive: unknown variant done",
			);
		}, context);
		expect(await harness.snapshot(netInstanceRecord, instance.conversationId, context)).toBeUndefined();
	});
});

test("source envelopes accept null prototypes but reject inherited fields, functions and null", () => {
	const dictionary = { ...arrival };
	Object.setPrototypeOf(dictionary, null);
	expect(cloneSourceEvents([dictionary])).toStrictEqual([arrival]);
	const inherited = { ...arrival };
	Object.setPrototypeOf(inherited, { binding: {} });
	const callable = Object.assign(() => true, arrival);
	Object.setPrototypeOf(callable, null);
	const invalid = "source event must be a plain object with a non-empty string transition";
	for (const event of [inherited, callable, { transition: transitionId("") }]) {
		expect(() => cloneSourceEvents([event])).toThrow(invalid);
	}
	// @ts-expect-error -- JavaScript callers can supply null in a batch.
	expect(() => cloneSourceEvents([null])).toThrow(invalid);
});

test("source envelopes reject empty variants and identify the owner of unexpected fields", () => {
	const extra = { ...arrival, delay: 1 };
	expect(() => cloneSourceEvents([extra])).toThrow('unexpected property "delay" on source event');
	const result = { ...arrival.result, delay: 1 };
	expect(() => cloneSourceEvents([{ ...arrival, result }])).toThrow('unexpected property "delay" on handler result');
	expect(() => cloneSourceEvents([{ ...arrival, result: { variant: "", value: null } }])).toThrow(
		"handler result must be a plain object with a non-empty string variant",
	);
});

test("marking clones require token arrays and keep prototype names as ordinary own places", () => {
	const place = placeId("__proto__");
	const initial = { [place]: ["j1"], [ready.id]: ["j2"] };
	const cloned = cloneMarkingInput(initial);
	expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
	expect(Object.keys(cloned)).toStrictEqual([place, ready.id]);
	expect(Reflect.set(cloned, place, ["j2"])).toBe(true);
	expect(cloned[place]).toStrictEqual(["j2"]);
	expect(Reflect.deleteProperty(cloned, place)).toBe(true);
	expect(Object.hasOwn(cloned, place)).toBe(false);
	expect(initial[place]).toStrictEqual(["j1"]);
	// @ts-expect-error -- A JavaScript caller can supply a string instead of a token array.
	expect(() => cloneMarkingInput({ [ready.id]: "j1" })).toThrow('marking entry for place "ready" must be an array');
});

function partsFor(net: Net = contested): NetInstanceParts {
	return {
		name: "contested",
		graphVersion: "v1",
		net,
		transitionsById: new Map(net.transitions.map((t) => [t.id, t])),
		testIds: authoredTestIds(net),
		policy: definitionOrder,
		startLimit: 1,
		cache: createNetInstanceCache("commit-test"),
	};
}

const request = (): Promise<void> => Promise.resolve();

async function withCommits(
	run: (harness: Harness, cid: ConversationId, start: StartCoordinator) => Promise<void>,
): Promise<void> {
	const disk = createDisk([]);
	await inProcess(disk, {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		await run(harness, cid, () => disk.memory.mintId<TaskId>());
	});
}

function clearNetName(harness: Harness, cid: ConversationId): Promise<void> {
	return harness.commit(async (tx) => {
		const draft = await tx.doc(netInstanceRecord, cid);
		draft.net = "";
	}, context);
}

test("a caught budget error retires a fresh draft but preserves each sign of prior state", async () => {
	await withCommits(async (harness, cid) => {
		const parts = { ...partsFor(), requireInitialization: true };
		const rejectBudget = (): Promise<void> =>
			harness.commit(async (tx) => {
				await expect(raiseStartLimitInTx(tx, cid, parts, 2, 1, request)).rejects.toThrow(
					"missing or uninitialized",
				);
			}, context);
		await rejectBudget();
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toBeUndefined();
		const changes: Partial<NetInstanceRecord>[] = [
			{ net: "prior" },
			{ graphVersion: "prior" },
			{ lastChange: { kind: "budget", at: 1, started: [], completed: [] } },
		];
		for (const change of changes) {
			const stored = { ...netInstanceRecord.definition.initial(), ...change };
			await harness.commit(async (tx) => {
				Object.assign(await tx.doc(netInstanceRecord, cid), stored);
			}, context);
			await rejectBudget();
			expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(stored);
		}
	});
});

test("a budget increase pins the graph before initialization and equal credit leaves stored state alone", async () => {
	await withInstance(async (instance, harness) => {
		const cid = instance.conversationId;
		await instance.raiseStartLimit(101, context);
		const before = await harness.snapshot(netInstanceRecord, cid, context);
		expect(before).toMatchObject({
			net: "contested",
			graphVersion: "contested",
			initialized: false,
			budget: { ceiling: 101 },
		});
		const other = createRuntime({
			...contestedOptions(definitionOrder, createClock()),
			graphVersion: "other",
		}).instance(harness, cid);
		await harness.commit(async (tx) => {
			await expect(other.initializeInTx(tx, {})).rejects.toThrow("pinned to graph version contested");
		}, context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(before);
		await clearNetName(harness, cid);
		await instance.raiseStartLimit(101, context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual({ ...before, net: "" });
	});
});

test("reservation, completion and budget changes reject nonfinite timestamps before opening a draft", async () => {
	await withCommits(async (harness, cid, start) => {
		const parts = partsFor();
		const invalid = new RangeError("timestamp must be a finite number, got NaN");
		await harness.commit(async (tx) => {
			await expect(reserveStepInTx(tx, cid, parts, NaN, start)).rejects.toThrow(invalid);
			// @ts-expect-error -- A JavaScript clock can return a numeric string.
			await expect(reserveStepInTx(tx, cid, parts, "2", start)).rejects.toThrow(
				"timestamp must be a finite number, got 2",
			);
			await expect(completeFiringInTx(tx, cid, parts, "take-left/1", DEFAULT_RESULT, NaN, request)).rejects.toThrow(
				invalid,
			);
			await expect(raiseStartLimitInTx(tx, cid, parts, 2, NaN, request)).rejects.toThrow(invalid);
		}, context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toBeUndefined();
	});
});

test("reservation and completion check the graph and pin the net name on every write", async () => {
	await withCommits(async (harness, cid, start) => {
		const parts = partsFor();
		const other = { ...parts, graphVersion: "other" };
		const stale = "pinned to graph version v1";
		await harness.commit((tx) => initializeInTx(tx, cid, parts, { [ready.id]: ["j1"] }, 1, request), context);
		await expect(harness.commit((tx) => reserveStepInTx(tx, cid, other, 2, start), context)).rejects.toThrow(stale);
		await clearNetName(harness, cid);
		await harness.commit((tx) => reserveStepInTx(tx, cid, parts, 2, start), context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject({
			net: parts.name,
			budget: { used: 1, paused: false },
			lastChange: { kind: "reserve", started: ["take-left/1"] },
			enabled: { kind: "ok", elements: [{ transition: "arrive" }] },
		});
		const complete = (runtime: NetInstanceParts): Promise<CompletedFiring> =>
			harness.commit(
				(tx) => completeFiringInTx(tx, cid, runtime, "take-left/1", DEFAULT_RESULT, 3, request),
				context,
			);
		await expect(complete(other)).rejects.toThrow(stale);
		await clearNetName(harness, cid);
		await complete(parts);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject({
			net: parts.name,
			marking: { left: ["j1"] },
			lastChange: { kind: "complete" },
		});
		await expect(complete(parts)).rejects.toThrow("no active firing take-left/1");
	});
});

test("completion rejects a missing transition or a corrupt binding without removing the reservation", async () => {
	await withCommits(async (harness, cid, start) => {
		const parts = partsFor();
		await harness.commit((tx) => initializeInTx(tx, cid, parts, { [ready.id]: ["j1"] }, 1, request), context);
		await harness.commit((tx) => reserveStepInTx(tx, cid, parts, 2, start), context);
		const id = "take-left/1";
		const complete = (runtime: NetInstanceParts): Promise<CompletedFiring> =>
			harness.commit((tx) => completeFiringInTx(tx, cid, runtime, id, DEFAULT_RESULT, 3, request), context);
		await expect(complete({ ...parts, transitionsById: new Map() })).rejects.toThrow(
			"no consuming transition take-left in net",
		);
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, cid);
			const active = draft.activeFirings[id];
			if (active === undefined) throw new Error("missing reservation");
			active.binding = { wrong: true };
		}, context);
		const before = await harness.snapshot(netInstanceRecord, cid, context);
		await expect(complete(parts)).rejects.toThrow(
			"cannot complete take-left/1: take-left: variable j has no value; take-left: wrong is not a variable",
		);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(before);
	});
});

test("reservation rolls back if a coordinator damages the counter or claims the next firing ID", async () => {
	await withCommits(async (harness, cid, start) => {
		const parts = { ...partsFor(), startLimit: 2 };
		await harness.commit((tx) => initializeInTx(tx, cid, parts, { [ready.id]: ["j1", "j2"] }, 1, request), context);
		const before = await harness.snapshot(netInstanceRecord, cid, context);
		for (const counter of [-1, 1.5, undefined]) {
			const problem =
				counter === undefined ? "firing ID already reserved" : `firing id counter exhausted: ${String(counter)}`;
			const faulty: StartCoordinator = async (tx, conversation, input) => {
				const task = await start(tx, conversation, input);
				const draft = await tx.doc(netInstanceRecord, conversation);
				if (counter === undefined) {
					const id = "take-left/2";
					draft.activeFirings[id] = {
						...input,
						id,
						binding: { j: "j2" },
						coordinatorTaskId: task,
						inputs: [],
						tests: [],
					};
				} else {
					draft.nextFiringId = counter;
				}
				return task;
			};
			await expect(harness.commit((tx) => reserveStepInTx(tx, cid, parts, 2, faulty), context)).rejects.toThrow(
				problem,
			);
			expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(before);
		}
		expect(await harness.commit((tx) => reserveStepInTx(tx, cid, parts, 2, start), context)).toStrictEqual({
			kind: "reserved",
			count: 2,
		});
	});
});

function guardedJobs(guard: PlainTransition<"job">["guard"]): Net {
	const sink: PlainTransition<"job"> = {
		id: transitionId("finish"),
		variables: { job: ready.colourSet },
		inputs: [{ place: ready, variables: ["job"] }],
		guard,
		outputs: [],
	};
	return { places: [ready], transitions: [arriveJob, sink] };
}

test("arrivals and repeated paused or empty selections reuse guards without rewriting an unchanged pause", async () => {
	await withCommits(async (harness, cid, start) => {
		const checks: Token[] = [];
		const parts = partsFor(
			guardedJobs(({ job }) => {
				checks.push(job);
				return true;
			}),
		);
		await harness.commit((tx) => initializeInTx(tx, cid, parts, { [ready.id]: ["j1"] }, 1, request), context);
		const next = { transition: arriveJob.id, result: { variant: "ok", value: "j2" } };
		await harness.commit((tx) => deliverInTx(tx, cid, parts, [next], 2, request), context);
		await clearNetName(harness, cid);
		const reserve = (at: number, policy = definitionOrder): Promise<ReserveOutcome> =>
			harness.commit((tx) => reserveStepInTx(tx, cid, { ...parts, policy }, at, start), context);
		expect(await reserve(3)).toStrictEqual({ kind: "paused" });
		const paused = await harness.snapshot(netInstanceRecord, cid, context);
		expect(paused).toMatchObject({
			net: parts.name,
			budget: { paused: true },
			lastChange: { at: 3, kind: "budget" },
		});
		expect(await reserve(4)).toStrictEqual({ kind: "paused" });
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(paused);
		expect(await reserve(5, () => [])).toStrictEqual({ kind: "empty" });
		const resumed = await harness.snapshot(netInstanceRecord, cid, context);
		expect(resumed).toMatchObject({ budget: { paused: false }, lastChange: { kind: "budget", at: 5 } });
		expect(await reserve(6, () => [])).toStrictEqual({ kind: "empty" });
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toStrictEqual(resumed);
		expect(await reserve(7, (elements) => elements.slice(0, 1))).toStrictEqual({ kind: "reserved", count: 1 });
		expect(await reserve(8)).toStrictEqual({ kind: "paused" });
		expect(checks).toStrictEqual(["j1", "j2"]);
	});
});

test("an empty stamp prevents reuse of a stale index for admission and selection", async () => {
	await withCommits(async (harness, cid, start) => {
		const parts = partsFor();
		const stale = (): void => {
			parts.cache.put(cid, { stamp: "", indexed: indexMarking(parts.net, { [ready.id]: ["j2"] }) });
		};
		stale();
		await harness.commit((tx) => deliverInTx(tx, cid, parts, [arrival], 1, request), context);
		const cached = parts.cache.take(cid);
		if (cached === undefined) throw new Error("expected an index after delivery");
		expect(markingOfIndexed(cached.indexed)).toStrictEqual({ ready: ["j1"] });
		stale();
		await harness.commit(async (tx) => {
			const draft = await tx.doc(netInstanceRecord, cid);
			draft.stamp = "";
			await reserveStepInTx(tx, cid, parts, 2, start);
		}, context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject({
			activeFirings: { "take-left/2": { binding: { j: "j1" } } },
		});
	});
});

test("inspection faults during initialization clear the stamp and discard a rolled-back index", async () => {
	await withCommits(async (harness, cid) => {
		const parts = partsFor(
			guardedJobs(({ job }) => {
				if (job === "j1") throw Object.assign(new Error(), { message: 1 });
				return true;
			}),
		);
		await expect(
			harness.commit(async (tx) => {
				await initializeInTx(tx, cid, parts, {}, 1, request);
				throw new Error("rollback");
			}, context),
		).rejects.toThrow("rollback");
		const fault = { stamp: "", enabled: { kind: "error", message: "error without string message" } };
		await harness.commit((tx) => initializeInTx(tx, cid, parts, { [ready.id]: ["j1"] }, 2, request), context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject(fault);
		expect(parts.cache.take(cid)).toBeUndefined();
	});
});

test("a downstream guard error on a warm index clears the stamp but keeps the delivery", async () => {
	await withCommits(async (harness, cid) => {
		const parts = partsFor(
			guardedJobs(() => {
				throw new Error("guard failed");
			}),
		);
		await harness.commit((tx) => initializeInTx(tx, cid, parts, {}, 1, request), context);
		await harness.commit((tx) => deliverInTx(tx, cid, parts, [arrival], 2, request), context);
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject({
			marking: { ready: ["j1"] },
			stamp: "",
			enabled: { kind: "error", message: "guard failed" },
		});
		expect(parts.cache.take(cid)).toBeUndefined();
	});
});

test("a failed guard refresh keeps the reservation and invalidates the index", async () => {
	await withCommits(async (harness, cid, start) => {
		const queue = { id: placeId("queue"), colourSet: { name: "pair", contains: () => true } };
		const take: PlainTransition<"pair"> = {
			id: transitionId("take"),
			variables: { pair: queue.colourSet },
			inputs: [{ place: queue, variables: ["pair"] }],
			outputs: [],
			guard: ({ pair }) => {
				if (pair !== null && typeof pair === "object" && Object.keys(pair)[0] === "second") {
					throw new Error("next pair");
				}
				return true;
			},
		};
		const parts = partsFor({ places: [queue], transitions: [take] });
		const remaining = { second: 2, first: 1 };
		await harness.commit(
			(tx) => initializeInTx(tx, cid, parts, { [queue.id]: [{ first: 1, second: 2 }, remaining] }, 1, request),
			context,
		);
		expect(await harness.commit((tx) => reserveStepInTx(tx, cid, parts, 2, start), context)).toStrictEqual({
			kind: "reserved",
			count: 1,
		});
		expect(await harness.snapshot(netInstanceRecord, cid, context)).toMatchObject({
			marking: { queue: [remaining] },
			activeFirings: { "take/1": { id: "take/1", transition: "take", startedAt: 2 } },
			budget: { used: 1 },
			stamp: "",
			enabled: { kind: "error", message: "next pair" },
			lastChange: { kind: "reserve", started: ["take/1"] },
		});
		expect(parts.cache.take(cid)).toBeUndefined();
	});
});
