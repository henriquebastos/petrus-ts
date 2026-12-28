import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type {
	Binding,
	BindingElement,
	ColourSet,
	Marking,
	Net,
	Place,
	PlaceId,
	Token,
	Transition,
	PlainTransition,
} from "@petrus/petri-net";
import {
	enabledElements,
	fire,
	fireStep,
	isHandlerTransition,
	placeId,
	tokensAt,
	transitionId,
} from "@petrus/petri-net";
import type { StateSpace, Unbounded } from "../src/index.ts";
import {
	boundedness,
	deadlockFreedom,
	exploreStateSpace,
	minimalSemiflows,
	noDeadTransitions,
	placeInvariant,
	structuralInvariant,
} from "../src/index.ts";
import { weightedSum } from "../src/invariant.ts";
import { cloneMarking, cloneToken, markingKey, pathTo } from "../src/state-space.ts";
import type { ModelState, PtNet } from "./nets.ts";
import {
	countsOf,
	incidenceOf,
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

function leave(givesLockBack: boolean): PlainTransition<"p"> {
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

	test("a retained parent witnesses an atomic firing when the next binding exceeds the limit", () => {
		const net: Net = { places: [waiting, mutex, inside], transitions: [enter] };
		const space = exploreStateSpace(net, initial, { maxStates: 2 });
		expect(space.complete).toBe(false);
		expect(space.successors).toStrictEqual([]);
		expect(space.parents[1]?.element).toStrictEqual(element("enter", { p: "p1", l: "lock" }));
		expect(noDeadTransitions(space)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitions(exploreStateSpace(net, initial, { maxStates: 1 })).status).toBe("unknown");
	});

	test("a read and an unchanged input loop back to the initial state", () => {
		const see: Transition = {
			id: transitionId("see"),
			variables: {},
			guard: () => true,
			inputs: [{ place: waiting, expression: () => ["p1"] }],
			reads: [{ place: mutex, expression: () => ["lock"] }],
			outputs: [{ place: waiting, expression: () => ["p1"] }],
		};
		const space = exploreStateSpace(
			{ places: [mutex, waiting], transitions: [see] },
			{ [mutex.id]: ["lock"], [waiting.id]: ["p1"] },
			{ maxStates: 1 },
		);
		expect(space.complete).toBe(true);
		expect(space.markings).toHaveLength(1);
		expect(space.successors).toStrictEqual([[{ from: 0, to: 0, element: element("see", {}) }]]);
	});

	test("takes no pump whose added tokens an inhibitor arc of the pump tests", () => {
		const count = unitPlace("count");
		const inhibitors = [{ place: finished, expression: ({ p }: Binding<"p">) => [p] }];
		Object.defineProperty(inhibitors, Symbol.iterator, { value: () => [][Symbol.iterator]() });
		const reserve: Transition<"p"> = {
			id: transitionId("reserve"),
			variables: { p: processColour },
			guard: () => true,
			inputs: [{ place: waiting, variables: ["p"] }],
			inhibitors,
			outputs: [{ place: inside, expression: ({ p }) => [p] }],
		};
		const record: Transition<"p"> = {
			...leave(false),
			id: transitionId("record"),
			outputs: [
				{ place: waiting, expression: ({ p }) => [p] },
				{ place: finished, expression: ({ p }) => [p] },
				{ place: count, expression: () => [null] },
			],
		};
		const drain = plainTransition("drain", [[count, 1]], []);
		const net: Net = { places: [count, waiting, inside, finished], transitions: [reserve, record, drain] };
		const start = { [waiting.id]: ["p2"] };
		expect(boundedness(exploreStateSpace(net, start, { maxStates: 3 }))).toStrictEqual({
			status: "unknown",
			reason:
				"the search stopped at its limit of 3 states before it found every reachable marking. The inhibitor arc from (finished) to [reserve] prevents a sequence that adds tokens from repeating",
		});
		expect(boundedness(exploreStateSpace(net, start, limits)).status).toBe("proved");
	});

	test("a pump may add another key on the tested place, even if the prefix tests the added key", () => {
		const once: Transition = {
			id: transitionId("once"),
			variables: {},
			guard: () => true,
			inputs: [{ place: mutex, expression: () => ["lock"] }],
			inhibitors: [
				{
					place: finished,
					expression() {
						return this.place === finished ? ["p1"] : [];
					},
				},
			],
			outputs: [
				{ place: mutex, expression: () => ["lock"] },
				{ place: finished, expression: () => ["p1"] },
			],
		};
		const again: Transition = {
			...once,
			id: transitionId("again"),
			reads: [{ place: finished, expression: () => ["p1"] }],
			inhibitors: [{ place: finished, expression: () => ["p2"] }],
		};
		const net: Net = { places: [mutex, finished], transitions: [once, again] };
		expect(boundedness(exploreStateSpace(net, { [mutex.id]: ["lock"] }, { maxStates: 3 }))).toStrictEqual({
			status: "refuted",
			place: finished.id,
			prefix: [element("once", {})],
			pump: [element("again", {})],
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

	test("snapshots the initial marking deeply so caller mutations cannot corrupt a explored state space", () => {
		const anyColour: ColourSet = { name: "Any", contains: () => true };
		const box: Place = { id: placeId("box"), colourSet: anyColour };
		const net: Net = { places: [box], transitions: [] };
		const nested = { tags: ["a", "b"], count: 1 };
		const nestedList = [1, 2];
		const emptyList: Token[] = [];
		const protoToken = Object.fromEntries([["__proto__", 7]]);
		const tokens: (typeof nested | typeof nestedList | typeof emptyList | typeof protoToken | null | string)[] = [
			nested,
			nestedList,
			emptyList,
			protoToken,
			null,
		];
		const start = { [box.id]: tokens };
		const space = exploreStateSpace(net, start, { maxStates: 10 });
		nested.tags.push("mutated");
		nested.count = 99;
		nestedList.push(3);
		emptyList.push(4);
		tokens.push("extra");
		expect(space.markings[0]).toStrictEqual({
			[box.id]: [{ tags: ["a", "b"], count: 1 }, [1, 2], [], Object.fromEntries([["__proto__", 7]]), null],
		});
		expect(JSON.stringify(space.markings[0]?.[box.id]?.[0])).toBe('{"tags":["a","b"],"count":1}');
	});

	test("clones deeply nested tokens iteratively and detaches newly reached markings from output objects", () => {
		const anyColour: ColourSet = { name: "Any", contains: () => true };
		const src: Place = { id: placeId("src"), colourSet: anyColour };
		const out: Place = { id: placeId("out"), colourSet: anyColour };
		let deepArray: Token = 1;
		for (let i = 0; i < 1000; i += 1) {
			deepArray = [deepArray];
		}
		let deepObject: Token = "leaf";
		for (let i = 0; i < 500; i += 1) {
			deepObject = { v: deepObject };
		}
		const deepSpace = exploreStateSpace(
			{ places: [src], transitions: [] },
			{ [src.id]: [deepArray, deepObject] },
			{ maxStates: 5 },
		);
		expect(deepSpace.markings).toHaveLength(1);
		expect(markingKey(deepSpace.markings[0] ?? {})).toBe(markingKey({ [src.id]: [deepArray, deepObject] }));

		// cloneToken itself handles 10,000-deep arrays and objects iteratively without recursion.
		let deeperArray: Token = 1;
		let deeperObject: Token = "leaf";
		for (let i = 0; i < 10_000; i += 1) {
			deeperArray = [deeperArray];
			deeperObject = { v: deeperObject };
		}
		expect(cloneToken(deeperArray) !== deeperArray).toBe(true);
		expect(cloneToken(deeperObject) !== deeperObject).toBe(true);

		// Mutating a caller-owned output object after exploration cannot break boundedness refutation.
		const sharedOutput = { tag: "a" };
		const emit: Transition = {
			id: transitionId("emit"),
			variables: {},
			guard: () => true,
			inputs: [{ place: src, expression: () => [null] }],
			outputs: [
				{ place: src, expression: () => [null] },
				{ place: out, expression: () => [sharedOutput] },
			],
		};
		const space = exploreStateSpace(
			{ places: [src, out], transitions: [emit] },
			{ [src.id]: [null] },
			{ maxStates: 3 },
		);
		sharedOutput.tag = "mutated";
		expect(space.markings[1]).toStrictEqual({ [src.id]: [null], [out.id]: [{ tag: "a" }] });
		expect(boundedness(space).status).toBe("refuted");
	});

	test("copies DAG-shared tokens in linear time while preserving sharing and caller-mutation isolation", () => {
		// Check sharing before a copy without it would expand billions of nodes.
		const sharedLeaf = { count: 1 };
		const p1 = placeId("p1");
		const p2 = placeId("p2");
		const clonedMarking = cloneMarking({ [p1]: [sharedLeaf], [p2]: [sharedLeaf] });
		sharedLeaf.count = 99;
		expect(clonedMarking[p1]?.[0]).toBe(clonedMarking[p2]?.[0]);
		expect(clonedMarking[p1]?.[0]).toStrictEqual({ count: 1 });

		const leaf = [1];
		let dag: Token = leaf;
		for (let i = 0; i < 31; i += 1) {
			dag = [dag, dag];
		}
		const clonedDag = cloneToken(dag);
		leaf.push(2);
		expect(clonedDag !== dag).toBe(true);
		expectSharedDagLeaf(clonedDag, 31, [1]);
	});
});

function isTokenList(value: Token): value is readonly Token[] {
	return Array.isArray(value);
}

function expectSharedDagLeaf(root: Token, depth: number, expectedLeaf: Token): void {
	let cursor: Token = root;
	for (let i = 0; i < depth; i += 1) {
		if (!isTokenList(cursor)) {
			throw new Error("expected array node in DAG");
		}
		expect(cursor[0]).toBe(cursor[1]);
		cursor = cursor[0] ?? null;
	}
	expect(cursor).toStrictEqual(expectedLeaf);
}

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
		const fired = found === undefined || isHandlerTransition(found) ? undefined : fire(found, binding, marking);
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
				model.transitions.every((transition) => !enables(vector, transition));
			expect(deadlock.status).toBe(vectors.some(stops) ? "refuted" : "proved");
			if (deadlock.status === "refuted") {
				expect(enabledElements(net, replay(net, start, deadlock.path))).toStrictEqual([]);
				expect(deadlock.path).toHaveLength(leastDistance(reachable, stops) ?? -1);
			}
			const dead = model.transitions.flatMap((transition, index) =>
				vectors.some((vector) => enables(vector, transition)) ? [] : [transitionId(`t${String(index)}`)],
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

describe("structural invariants", () => {
	const lockIncidence = {
		places: [waiting.id, mutex.id, inside.id, finished.id],
		changes: new Map([
			[
				transitionId("enter"),
				new Map([
					[waiting.id, -1],
					[mutex.id, -1],
					[inside.id, 1],
				]),
			],
			[
				transitionId("leave"),
				new Map([
					[inside.id, -1],
					[finished.id, 1],
					[mutex.id, 1],
				]),
			],
		]),
	};

	test("proves an invariant that each transition keeps, from the initial marking alone, and decides nothing else", () => {
		expect(structuralInvariant(lockIncidence, initial, lockOrInside)).toStrictEqual({ status: "proved" });
		expect(structuralInvariant(lockIncidence, initial, { ...lockOrInside, constant: undefined })).toStrictEqual({
			status: "proved",
		});
		expect(structuralInvariant(lockIncidence, initial, { ...lockOrInside, constant: 2 })).toStrictEqual({
			status: "unknown",
			reason: "the initial marking gives the sum 1",
		});
		expect(
			structuralInvariant(lockIncidence, initial, { weights: { [mutex.id]: 1, [finished.id]: 2 }, constant: 1 }),
		).toStrictEqual({ status: "unknown", reason: "transition enter changes the sum by -1" });
		expect(() => structuralInvariant(lockIncidence, initial, { weights: {}, constant: 0.5 })).toThrow(RangeError);
		// BigInt takes 2^60 as it is, so only the check of safe integers refuses it.
		expect(() =>
			structuralInvariant(lockIncidence, initial, { weights: { [mutex.id]: 2 ** 60 }, constant: 1 }),
		).toThrow("the weights and the constant of a place invariant must be integers");
	});

	test("lists the minimal semiflows of the lock net, and gives up past its limit of rows", () => {
		expect(minimalSemiflows(lockIncidence, { maxRows: 10 })).toStrictEqual({
			status: "proved",
			semiflows: [
				new Map([
					[mutex.id, 1n],
					[inside.id, 1n],
				]),
				new Map([
					[waiting.id, 1n],
					[inside.id, 1n],
					[finished.id, 1n],
				]),
			],
		});
		// Three rows at enter: finished stays, and waiting and mutex each pair with inside.
		expect(minimalSemiflows(lockIncidence, { maxRows: 2 })).toStrictEqual({
			status: "unknown",
			reason: "Farkas' algorithm needs more than 2 rows at transition enter",
		});
		expect(minimalSemiflows(lockIncidence, { maxRows: 3 }).status).toBe("proved");
		const doubled = new Map([
			[
				transitionId("t"),
				new Map([
					[waiting.id, -2],
					[mutex.id, 4],
				]),
			],
		]);
		expect(minimalSemiflows({ places: [waiting.id, mutex.id], changes: doubled }, { maxRows: 10 })).toStrictEqual({
			status: "proved",
			semiflows: [
				new Map([
					[waiting.id, 2n],
					[mutex.id, 1n],
				]),
			],
		});
	});
});

/** Integer Gauss-Jordan elimination: each pivot row is zero in the pivot columns of the other rows. */
function gaussJordan(rows: (readonly bigint[])[], width: number): readonly number[] {
	const pivots: number[] = [];
	for (let column = 0; column < width; column += 1) {
		const at = rows.findIndex((row, index) => index >= pivots.length && row[column] !== 0n);
		if (at >= 0) {
			pivotOn(rows, at, column, pivots.length);
			pivots.push(column);
		}
	}
	return pivots;
}

function pivotOn(rows: (readonly bigint[])[], at: number, column: number, target: number): void {
	const pivot = rows[at] ?? [];
	rows.splice(at, 1);
	rows.splice(target, 0, pivot);
	for (const [index, row] of rows.entries()) {
		rows[index] = index === target ? row : cancelled(row, pivot, column);
	}
}

/** `row` times the pivot, less `pivot` times the entry of `row`, so its entry in `column` is 0. */
function cancelled(row: readonly bigint[], pivot: readonly bigint[], column: number): readonly bigint[] {
	const [factor, scale] = [pivot[column] ?? 1n, row[column] ?? 0n];
	return row.map((value, k) => value * factor - (pivot[k] ?? 0n) * scale);
}

function sign(value: bigint): number {
	return Number(value > 0n) - Number(value < 0n);
}

/**
 * Whether `support` holds the places of a minimal semiflow of `matrix`: the null space of its rows is one ray, and
 * that ray is above 0 on every place. Independent of Farkas' algorithm.
 */
function isMinimalSupport(matrix: readonly (readonly number[])[], support: readonly number[]): boolean {
	const columns = matrix[0]?.length ?? 0;
	// One equation for each transition, one unknown for each place of the support.
	const rows = Array.from({ length: columns }, (_, column) =>
		support.map((place) => BigInt(matrix[place]?.[column] ?? 0)),
	);
	const pivots = gaussJordan(rows, support.length);
	const free = support.map((_, index) => index).find((index) => !pivots.includes(index)) ?? -1;
	// With the free unknown at 1, a pivot row a·x + b·1 = 0 gives x the sign of -b/a.
	const signs = pivots.map((column, index) => sign(-(rows[index]?.[free] ?? 0n)) * sign(rows[index]?.[column] ?? 0n));
	return pivots.length === support.length - 1 && signs.every((value) => value > 0);
}

/** The supports of the minimal semiflows, each as its place indexes joined by commas. */
function minimalSupports(matrix: readonly (readonly number[])[]): readonly string[] {
	const places = Array.from({ length: matrix.length }, (_, place) => place);
	const subsets = Array.from({ length: 2 ** places.length - 1 }, (_, index) =>
		places.filter((place) => ((index + 1) >> place) % 2 === 1),
	);
	return subsets
		.filter((support) => isMinimalSupport(matrix, support))
		.map((support) => support.join(","))
		.sort();
}

const matrixArbitrary = fc
	.tuple(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 0, max: 4 }))
	.chain(([places, transitions]) =>
		fc.array(fc.array(fc.integer({ min: -2, max: 2 }), { minLength: transitions, maxLength: transitions }), {
			minLength: places,
			maxLength: places,
		}),
	);

/** Place names that are also properties of every plain object. */
const placeNames = ["a", "constructor", "__proto__", "toString", "e"].map(placeId);

function matrixIncidence(matrix: readonly (readonly number[])[]): Parameters<typeof minimalSemiflows>[0] {
	const places = placeNames.slice(0, matrix.length);
	const columns = matrix[0]?.length ?? 0;
	return {
		places,
		changes: new Map(
			Array.from({ length: columns }, (_, column) => [
				transitionId(`t${String(column)}`),
				new Map(places.map((place, row) => [place, matrix[row]?.[column] ?? 0])),
			]),
		),
	};
}

function gcdOf(values: readonly bigint[]): bigint {
	return values.reduce((one, other) => {
		let [a, b] = [one, other];
		while (b !== 0n) {
			[a, b] = [b, a % b];
		}
		return a;
	}, 0n);
}

describe("structural properties", () => {
	test.prop([matrixArbitrary])(
		"Farkas' algorithm finds exactly the minimal semiflows: each keeps every transition, and no smaller one exists",
		(matrix) => {
			const incidence = matrixIncidence(matrix);
			const verdict = minimalSemiflows(incidence, { maxRows: 10_000 });
			const semiflows = verdict.status === "proved" ? verdict.semiflows : [];
			for (const semiflow of semiflows) {
				for (const change of incidence.changes.values()) {
					const sum = [...semiflow].reduce(
						(total, [place, weight]) => total + weight * BigInt(change.get(place) ?? 0),
						0n,
					);
					expect(sum).toBe(0n);
				}
				expect([...semiflow.values()].every((weight) => weight > 0n)).toBe(true);
				expect(gcdOf([...semiflow.values()])).toBe(1n);
			}
			const supports = semiflows.map((semiflow) =>
				[...semiflow.keys()].map((place) => incidence.places.indexOf(place)).join(","),
			);
			expect(supports.toSorted()).toStrictEqual(minimalSupports(matrix));
		},
	);

	test.prop([ptNetArbitrary, fc.array(fc.integer({ min: -2, max: 2 }), { minLength: 4, maxLength: 4 })])(
		"a structural proof is never refuted by the state space, for each minimal semiflow and for any weights",
		(model, weightRow) => {
			const { net, initial: start } = toNet(model);
			const incidence = incidenceOf(model);
			const space = exploreStateSpace(net, start, { maxStates: 200 });
			const found = minimalSemiflows(incidence, { maxRows: 10_000 });
			const semiflows = found.status === "proved" ? found.semiflows : [];
			const candidates = [
				Object.fromEntries(ptPlaces.map(({ id }, index) => [id, weightRow[index] ?? 0])),
				...semiflows.map((semiflow) => Object.fromEntries([...semiflow].map(([place, w]) => [place, Number(w)]))),
			];
			for (const weights of candidates) {
				const invariant = { weights, constant: undefined };
				if (structuralInvariant(incidence, start, invariant).status === "proved") {
					expect(placeInvariant(space, invariant).status).not.toBe("refuted");
				}
			}
			for (const weights of candidates.slice(1)) {
				expect(structuralInvariant(incidence, start, { weights, constant: undefined }).status).toBe("proved");
			}
		},
	);
});
