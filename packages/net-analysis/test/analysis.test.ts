import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { BindingElement, ColourSet, Marking, Net, Place, PlaceId, Transition } from "@petrus/petri-net";
import { enabledElements, fire, fireStep, placeId, tokensAt, transitionId } from "@petrus/petri-net";
import type { StateSpace, Unbounded } from "../src/index.ts";
import { boundedness, noDeadTransitions, deadlockFreedom, exploreStateSpace, placeInvariant } from "../src/index.ts";
import { weightedSum } from "../src/invariant.ts";
import { markingKey, pathTo } from "../src/state-space.ts";
import type { ModelState, PtNet } from "./nets.ts";
import {
	countsOf,
	leastDistance,
	modelEnables,
	modelReachable,
	plainTransition,
	ptNetArbitrary,
	ptPlaces,
	toNet,
	unitMarking,
	unitPlace,
} from "./nets.ts";

const processColour: ColourSet = { name: "Process", contains: (token) => token === "p1" || token === "p2" };
const lockColour: ColourSet = { name: "Lock", contains: (token) => token === "lock" };
const waiting: Place = { id: placeId("waiting"), colourSet: processColour };
const mutex: Place = { id: placeId("mutex"), colourSet: lockColour };
const inside: Place = { id: placeId("inside"), colourSet: processColour };
const finished: Place = { id: placeId("finished"), colourSet: processColour };

const enter: Transition<"p" | "l"> = {
	id: transitionId("enter"),
	variables: { p: processColour, l: lockColour },
	guard: () => true,
	inputs: [
		{ place: waiting, variables: ["p"] },
		{ place: mutex, variables: ["l"] },
	],
	outputs: [{ place: inside, expression: ({ p }) => [p] }],
};

function leave(givesLockBack: boolean): Transition<"p"> {
	return {
		id: transitionId("leave"),
		variables: { p: processColour },
		guard: () => true,
		inputs: [{ place: inside, variables: ["p"] }],
		outputs: [
			{ place: finished, expression: ({ p }) => [p] },
			{ place: mutex, expression: () => (givesLockBack ? ["lock"] : []) },
		],
	};
}

function mutualExclusion(givesLockBack: boolean): Net {
	return { places: [waiting, mutex, inside, finished], transitions: [enter, leave(givesLockBack)] };
}

const initial: Marking = { [waiting.id]: ["p1", "p2"], [mutex.id]: ["lock"] };
const allFinished = (marking: Marking): boolean => tokensAt(marking, finished.id).length === 2;
const lockOrInside = {
	weights: { [mutex.id]: 1, [inside.id]: 1 },
	constant: 1,
};
const limits = { maxStates: 1000 };

function element(transition: string, binding: BindingElement["binding"]): BindingElement {
	return { transition: transitionId(transition), binding };
}

describe("examples", () => {
	test("proves the mutual exclusion net bounded, free of deadlock, with no dead transition and one lock holder", () => {
		const space = exploreStateSpace(mutualExclusion(true), initial, limits);
		expect(space.complete).toBe(true);
		expect(space.markings).toHaveLength(8);
		expect(boundedness(space)).toStrictEqual({
			status: "proved",
			bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 },
		});
		expect(deadlockFreedom(space, allFinished)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitions(space)).toStrictEqual({ status: "proved" });
		expect(placeInvariant(space, lockOrInside)).toStrictEqual({ status: "proved" });
	});

	test("refutes a lock that is never given back with a shortest path to the deadlock and to the broken sum", () => {
		const space = exploreStateSpace(mutualExclusion(false), initial, limits);
		const path = [element("enter", { p: "p1", l: "lock" }), element("leave", { p: "p1" })];
		const stopped = { [waiting.id]: ["p2"], [finished.id]: ["p1"] };
		expect(deadlockFreedom(space, allFinished)).toStrictEqual({ status: "refuted", path, marking: stopped });
		expect(placeInvariant(space, lockOrInside)).toStrictEqual({
			status: "refuted",
			path,
			marking: stopped,
			sum: 0n,
			expected: 1n,
		});
	});

	test("refutes an invariant whose constant the initial marking does not give, with an empty path", () => {
		const space = exploreStateSpace(mutualExclusion(true), initial, limits);
		expect(placeInvariant(space, { ...lockOrInside, constant: 2 })).toStrictEqual({
			status: "refuted",
			path: [],
			marking: initial,
			sum: 1n,
			expected: 2n,
		});
		expect(placeInvariant(space, { ...lockOrInside, constant: undefined })).toStrictEqual({ status: "proved" });
	});

	test("finds the deadlock of two philosophers who each take the left fork first", () => {
		const forks = [unitPlace("fork0"), unitPlace("fork1")] as const;
		const seats = [seat("0", forks[0], forks[1]), seat("1", forks[1], forks[0])];
		const net: Net = {
			places: [...forks, ...seats.flatMap(({ places }) => places)],
			transitions: seats.flatMap(({ transitions }) => transitions),
		};
		const start = unitMarking([...forks, ...seats.map(({ think }) => think)].map((place) => [place, 1] as const));
		const space = exploreStateSpace(net, start, limits);
		expect(deadlockFreedom(space, () => false)).toStrictEqual({
			status: "refuted",
			path: [element("take_left0", {}), element("take_left1", {})],
			marking: unitMarking(seats.map(({ left }) => [left, 1] as const)),
		});
		expect(boundedness(space).status).toBe("proved");
		expect(noDeadTransitions(space)).toStrictEqual({ status: "proved" });
	});

	test("refutes an invariant with weights near 2^53, whose sums a float would round to the same number", () => {
		const [a, b, c, d] = [unitPlace("a"), unitPlace("b"), unitPlace("c"), unitPlace("d")] as const;
		const net: Net = { places: [a, b, c, d], transitions: [plainTransition("t", [[c, 1]], [[b, 1]])] };
		const start = unitMarking([a, b, c, d].map((place) => [place, 1] as const));
		const big = Number.MAX_SAFE_INTEGER;
		const weights = { [a.id]: big, [b.id]: 1, [d.id]: -big };
		const verdict = placeInvariant(exploreStateSpace(net, start, limits), { weights, constant: 1 });
		expect(verdict).toMatchObject({ status: "refuted", path: [element("t", {})], sum: 2n, expected: 1n });
	});

	test("refutes boundedness with a pump that adds a token each time it fires", () => {
		const source = unitPlace("source");
		const sink = unitPlace("sink");
		const net: Net = {
			places: [source, sink],
			transitions: [
				plainTransition(
					"emit",
					[[source, 1]],
					[
						[source, 1],
						[sink, 1],
					],
				),
			],
		};
		const space = exploreStateSpace(net, unitMarking([[source, 1]]), { maxStates: 5 });
		expect(space.complete).toBe(false);
		expect(boundedness(space)).toStrictEqual({
			status: "refuted",
			place: sink.id,
			prefix: [],
			pump: [element("emit", {})],
		});
	});

	test("cannot decide a counter whose markings never cover each other, nor checks that need every marking", () => {
		const number: ColourSet = { name: "Number", contains: (token) => typeof token === "number" };
		const counter: Place = { id: placeId("counter"), colourSet: number };
		const unused = unitPlace("unused");
		const count: Transition<"n"> = {
			id: transitionId("count"),
			variables: { n: number },
			guard: () => true,
			inputs: [{ place: counter, variables: ["n"] }],
			outputs: [{ place: counter, expression: ({ n }) => [typeof n === "number" ? n + 1 : 0] }],
		};
		const never = plainTransition("never", [[unused, 1]], []);
		const space = exploreStateSpace(
			{ places: [counter, unused], transitions: [count, never] },
			{ [counter.id]: [0] },
			{ maxStates: 3 },
		);
		const reason = "the search stopped at its limit of 3 states before it found every reachable marking";
		expect(space.markings).toStrictEqual([{ counter: [0] }, { counter: [1] }, { counter: [2] }]);
		expect(space.successors).toHaveLength(2);
		expect(boundedness(space)).toStrictEqual({ status: "unknown", reason });
		expect(deadlockFreedom(space, () => false)).toStrictEqual({ status: "unknown", reason });
		expect(noDeadTransitions(space)).toStrictEqual({ status: "unknown", reason });
		expect(placeInvariant(space, { weights: { [counter.id]: 1 }, constant: 1 })).toStrictEqual({
			status: "unknown",
			reason,
		});
	});

	test("cannot decide tokens that grow in value: a larger marking that does not hold the tokens of an ancestor is no pump", () => {
		const number: ColourSet = { name: "Number", contains: (token) => typeof token === "number" };
		const values: Place = { id: placeId("values"), colourSet: number };
		const split: Transition<"n"> = {
			id: transitionId("split"),
			variables: { n: number },
			guard: () => true,
			inputs: [{ place: values, variables: ["n"] }],
			outputs: [{ place: values, expression: ({ n }) => (typeof n === "number" ? [n + 1, n + 1] : []) }],
		};
		const space = exploreStateSpace(
			{ places: [values], transitions: [split] },
			{ [values.id]: [0] },
			{ maxStates: 6 },
		);
		expect(space.markings.map((marking) => tokensAt(marking, values.id).length)).toStrictEqual([1, 2, 3, 4, 4, 5]);
		expect(boundedness(space).status).toBe("unknown");
	});

	test("refuses a search limit that is not a positive integer and an invariant with a fraction", () => {
		const net = mutualExclusion(true);
		for (const maxStates of [0, -1, 1.5, Number.NaN]) {
			expect(() => exploreStateSpace(net, initial, { maxStates })).toThrow(
				new RangeError(`maxStates must be a positive integer, not ${String(maxStates)}`),
			);
		}
		const space = exploreStateSpace(net, initial, { maxStates: 1 });
		expect(space.markings).toHaveLength(1);
		expect(() =>
			placeInvariant(space, { weights: { [mutex.id]: 1, [inside.id]: 0.1 }, constant: undefined }),
		).toThrow(new RangeError("the weights and the constant of a place invariant must be integers: 1, 0.1, 0"));
		expect(() => placeInvariant(space, { weights: { [mutex.id]: 1 }, constant: 0.5 })).toThrow(RangeError);
	});

	test("one state stands for markings that differ only in empty places or the order of places, tokens and object keys", () => {
		const one: Marking = { [placeId("b")]: [{ x: 1, y: 2 }, 3], [placeId("a")]: [true] };
		const other: Marking = { [placeId("a")]: [true], [placeId("b")]: [3, { y: 2, x: 1 }] };
		const fewer: Marking = { [placeId("a")]: [true], [placeId("b")]: [3] };
		expect(markingKey(one)).toBe(markingKey(other));
		expect(markingKey({ ...one, [placeId("c")]: [] })).toBe(markingKey(other));
		expect(markingKey(one)).not.toBe(markingKey(fewer));
		expect(markingKey({ [placeId("a")]: [1], [placeId("b")]: [2] })).not.toBe(
			markingKey({ [placeId("a")]: [2], [placeId("b")]: [1] }),
		);
	});
});

/** One philosopher who takes the fork on the left, then the next one, eats, and gives both back. */
type Seat = {
	readonly think: Place;
	readonly left: Place;
	readonly places: readonly Place[];
	readonly transitions: readonly Transition[];
};

function seat(index: string, own: Place, next: Place): Seat {
	const think = unitPlace(`think${index}`);
	const left = unitPlace(`left${index}`);
	const eat = unitPlace(`eat${index}`);
	return {
		think,
		left,
		places: [think, left, eat],
		transitions: [
			plainTransition(
				`take_left${index}`,
				[
					[think, 1],
					[own, 1],
				],
				[[left, 1]],
			),
			plainTransition(
				`take_right${index}`,
				[
					[left, 1],
					[next, 1],
				],
				[[eat, 1]],
			),
			plainTransition(
				`release${index}`,
				[[eat, 1]],
				[
					[think, 1],
					[own, 1],
					[next, 1],
				],
			),
		],
	};
}

function replay(net: Net, from: Marking, path: readonly BindingElement[]): Marking {
	return path.reduce((marking, { transition, binding }) => {
		const found = net.transitions.find(({ id }) => id === transition);
		const fired = found === undefined ? undefined : fire(found, binding, marking);
		if (fired?.ok !== true) {
			throw new Error(`${transition} is not enabled on the path`);
		}
		return fired.value;
	}, from);
}

/** The pump fires twice from where the prefix ends; the second time it adds tokens again, more on its place. */
function expectPump(net: Net, start: Marking, verdict: Unbounded): void {
	const once = replay(net, start, verdict.pump);
	const twice = replay(net, once, verdict.pump);
	const growth = countsOf(twice).map((count, index) => count - (countsOf(once)[index] ?? 0));
	expect(growth.every((added) => added >= 0)).toBe(true);
	expect(tokensAt(twice, verdict.place).length).toBeGreaterThan(tokensAt(once, verdict.place).length);
}

function finiteModel(model: PtNet): readonly ModelState[] | undefined {
	return modelReachable(model, 300);
}

function vectorSet(states: readonly ModelState[]): ReadonlySet<string> {
	return new Set(states.map(({ vector }) => JSON.stringify(vector)));
}

function explored(space: StateSpace): ReadonlySet<string> {
	return new Set(space.markings.map((marking) => JSON.stringify(countsOf(marking))));
}

describe("properties on place/transition nets, against an independent model", () => {
	test.prop([ptNetArbitrary])("finds exactly the reachable markings that the model finds", (model) => {
		const { net, initial: start } = toNet(model);
		const reachable = finiteModel(model);
		fc.pre(reachable !== undefined);
		const space = exploreStateSpace(net, start, { maxStates: 400 });
		expect(space.complete).toBe(true);
		expect(explored(space)).toStrictEqual(vectorSet(reachable));
		expect(space.markings).toHaveLength(reachable.length);
	});

	test.prop([ptNetArbitrary])(
		"every edge is a firing, and the path to every state replays to its marking",
		(model) => {
			const { net, initial: start } = toNet(model);
			const space = exploreStateSpace(net, start, { maxStates: 40 });
			for (const { from, element: occurrence, to } of space.successors.flat()) {
				expect(markingKey(replay(net, space.markings[from] ?? {}, [occurrence]))).toBe(
					markingKey(space.markings[to] ?? {}),
				);
			}
			for (const [state, marking] of space.markings.entries()) {
				expect(markingKey(replay(net, start, pathTo(space, state)))).toBe(markingKey(marking));
			}
		},
	);

	test.prop([ptNetArbitrary, fc.integer({ min: 1, max: 60 })])(
		"proves the model's bounds, and an unbounded verdict pumps: the pump fires again and adds tokens",
		(model, maxStates) => {
			const { net, initial: start } = toNet(model);
			const space = exploreStateSpace(net, start, { maxStates });
			const verdict = boundedness(space);
			const reachable = finiteModel(model);
			expect(verdict.status === "refuted" && reachable !== undefined).toBe(false);
			if (verdict.status === "refuted") {
				expectPump(net, replay(net, start, verdict.prefix), verdict);
			}
			if (verdict.status === "proved") {
				const bounds = ptPlaces.map((_, index) =>
					Math.max(...(reachable ?? []).map(({ vector }) => vector[index] ?? 0)),
				);
				expect(ptPlaces.map(({ id }) => verdict.bounds[id])).toStrictEqual(bounds);
			}
		},
	);

	test.prop([ptNetArbitrary])(
		"refutes deadlock freedom and finds dead transitions exactly when the model does",
		(model) => {
			const { net, initial: start } = toNet(model);
			const reachable = finiteModel(model);
			fc.pre(reachable !== undefined);
			const vectors = reachable.map(({ vector }) => vector);
			const enables = modelEnables;
			const space = exploreStateSpace(net, start, { maxStates: 400 });
			const deadlock = deadlockFreedom(space, () => false);
			const stops = (vector: readonly number[]): boolean =>
				model.transitions.every(({ pre }) => !enables(vector, pre));
			expect(deadlock.status).toBe(vectors.some(stops) ? "refuted" : "proved");
			if (deadlock.status === "refuted") {
				expect(enabledElements(net, replay(net, start, deadlock.path))).toStrictEqual([]);
				expect(deadlock.path).toHaveLength(leastDistance(reachable, stops) ?? -1);
			}
			const dead = model.transitions.flatMap(({ pre }, index) =>
				vectors.some((vector) => enables(vector, pre)) ? [] : [transitionId(`t${String(index)}`)],
			);
			expect(noDeadTransitions(space)).toStrictEqual(
				dead.length === 0 ? { status: "proved" } : { status: "refuted", transitions: dead },
			);
		},
	);

	const weight = fc.oneof(
		fc.integer({ min: -2, max: 2 }),
		fc.constantFrom(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1),
	);

	test.prop([ptNetArbitrary, fc.array(weight, { minLength: 4, maxLength: 4 })])(
		"proves a place invariant exactly when every reachable marking of the model gives the initial sum, for any safe weights",
		(model, weightRow) => {
			const { net, initial: start } = toNet(model);
			const reachable = finiteModel(model);
			fc.pre(reachable !== undefined);
			const weights: Record<PlaceId, number> = Object.fromEntries(
				ptPlaces.map(({ id }, index) => [id, weightRow[index] ?? 0]),
			);
			const sum = (vector: readonly number[]): bigint =>
				vector.reduce((total, count, index) => total + BigInt(count) * BigInt(weightRow[index] ?? 0), 0n);
			const breaks = (vector: readonly number[]): boolean => sum(vector) !== sum(model.initial);
			const holds = !reachable.some(({ vector }) => breaks(vector));
			const verdict = placeInvariant(exploreStateSpace(net, start, { maxStates: 400 }), {
				weights,
				constant: undefined,
			});
			expect(verdict.status).toBe(holds ? "proved" : "refuted");
			if (verdict.status === "refuted") {
				expect(weightedSum(weights, replay(net, start, verdict.path))).toBe(verdict.sum);
				expect(verdict.path).toHaveLength(leastDistance(reachable, breaks) ?? -1);
			}
		},
	);

	test.prop([ptNetArbitrary, fc.array(fc.nat({ max: 20 }), { maxLength: 8 }), fc.integer({ min: 1, max: 6 })])(
		"every marking that steps of any policy reach is a state, so step semantics reach nothing more",
		(model, picks, length) => {
			const { net, initial: start } = toNet(model);
			fc.pre(finiteModel(model) !== undefined);
			const states = new Set(exploreStateSpace(net, start, { maxStates: 400 }).markings.map(markingKey));
			// The policy picks elements in any order, and may pick one twice.
			const policy = (enabled: readonly BindingElement[]): readonly BindingElement[] =>
				enabled.length === 0 ? [] : picks.flatMap((pick) => enabled[pick % enabled.length] ?? []);
			let marking = start;
			for (let step = 0; step < length; step += 1) {
				marking = fireStep(net, marking, policy).marking;
				expect(states.has(markingKey(marking))).toBe(true);
			}
		},
	);
});
