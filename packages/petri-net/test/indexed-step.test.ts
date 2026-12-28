import { test } from "@fast-check/vitest";
import fc from "fast-check";
import { expect } from "vitest";
import { combinations, transitionIndex, updateDomain } from "../src/candidate-binding.ts";
import type { IndexedMarking } from "../src/indexed-marking.ts";
import { readIndex } from "../src/indexed-marking.ts";
import { emptyPlaceIndex, removeIndexed } from "../src/place-index.ts";
import type {
	ColourSet,
	Marking,
	MarkingJournalOp,
	PlainTransition,
	Net,
	Place,
	ReservedElement,
	SelectionPolicy,
	Token,
	Transition,
} from "../src/index.ts";
import {
	addTokens,
	addTokensIndexed,
	clearJournalIndexed,
	definitionOrder,
	enabledAutomaticElementsIndexed,
	enabledElements,
	enabledElementsIndexed,
	fire,
	fireStep,
	indexMarking,
	markingOfIndexed,
	placeId,
	reserveStep,
	reserveStepIndexed,
	stepIndexed,
	tokenKey,
	transitionId,
} from "../src/index.ts";
import { keyCountingTokens } from "./arbitraries.ts";

const any: ColourSet = { name: "JSON", contains: () => true };
const a: Place = { id: placeId("a"), colourSet: any };
const b: Place = { id: placeId("b"), colourSet: any };
const c: Place = { id: placeId("__proto__"), colourSet: any };
const transfer: Transition<"x"> = {
	id: transitionId("transfer"),
	variables: { x: any },
	guard: () => true,
	inputs: [{ place: a, variables: ["x"] }],
	outputs: [{ place: b, expression: ({ x }) => [x] }],
};
const net: Net = { places: [a, b, c], transitions: [transfer] };

test("an inherited or absent key function does not join a variable", () => {
	const inherited = {};
	Object.setPrototypeOf(inherited, { x: tokenKey });
	const absent = {};
	Object.defineProperty(absent, "x", { value: undefined });
	for (const joinKeys of [inherited, absent]) {
		expect(transitionIndex({ ...transfer, joinKeys }).domains[0]?.join).toBeUndefined();
	}
});

test.prop([fc.integer({ min: 1, max: 12 })])(
	"a firing limit refuses the whole allocated step and preserves its journal for a later attempt",
	(count) => {
		const tokens = Array.from({ length: count }, (_, index) => index);
		const indexed = addTokensIndexed(indexMarking(net, {}), a.id, tokens);
		const journal = [...indexed.journal];
		const refused = stepIndexed(indexed, definitionOrder, count - 1);
		expect(refused.limited).toBe(true);
		expect(refused.fired).toStrictEqual([]);
		expect(markingOfIndexed(refused.indexed)).toStrictEqual({ [a.id]: tokens });
		expect(refused.indexed.journal).toStrictEqual(journal);
		const accepted = stepIndexed(refused.indexed, definitionOrder, count);
		expect(accepted.limited).toBe(false);
		expect(accepted.fired).toHaveLength(count);
		expect(markingOfIndexed(accepted.indexed)).toStrictEqual({ [b.id]: tokens });
	},
);

test.each(["disabled", "filtered", "invented"])(
	"a policy with a %s inhibitor cannot force output evaluation over the limit",
	(condition) => {
		const other: Transition = {
			...transfer,
			id: transitionId("other"),
			guard: () => condition === "filtered",
			inhibitors: [{ place: b, expression: () => [1] }],
		};
		const selected: Transition = {
			...transfer,
			outputs: [
				{
					place: b,
					expression: () => {
						throw new Error("output evaluated");
					},
				},
			],
		};
		const policy: SelectionPolicy = (enabled) => {
			const chosen = enabled.filter((item) => item.transition === selected.id);
			return condition === "invented" ? [...chosen, { transition: other.id, binding: { x: 1 } }] : chosen;
		};
		const indexed = indexMarking({ ...net, transitions: [other, selected] }, { [a.id]: [1] });
		const refused = stepIndexed(indexed, policy, 0);
		expect(refused.limited).toBe(true);
		expect(markingOfIndexed(refused.indexed)).toStrictEqual({ [a.id]: [1] });
	},
);

test("less than one firing credit skips outputs even with an enabled inhibitor competitor", () => {
	const competitor: Transition = {
		...transfer,
		id: transitionId("other"),
		inhibitors: [{ place: b, expression: () => [1] }],
	};
	const first: Transition = {
		...transfer,
		outputs: [
			{
				place: b,
				expression: () => {
					throw new Error("output evaluated");
				},
			},
		],
	};
	let indexed = indexMarking({ ...net, transitions: [first, competitor] }, { [a.id]: [1] });
	for (const limit of [0, 0.5]) {
		const refused = stepIndexed(indexed, definitionOrder, limit);
		expect(refused.limited).toBe(true);
		expect(refused.fired).toStrictEqual([]);
		expect(markingOfIndexed(refused.indexed)).toStrictEqual({ [a.id]: [1] });
		indexed = refused.indexed;
	}
	expect(() =>
		stepIndexed(indexed, (enabled) => [...enabled, { transition: transitionId("missing"), binding: {} }], 0),
	).toThrow("the policy chose missing");
});

test("a firing limit counts allocated elements rather than competing policy candidates", () => {
	const stepped = stepIndexed(indexMarking(net, { [a.id]: [7] }), (enabled) => [...enabled, ...enabled], 1);
	expect(stepped.limited).toBe(false);
	expect(stepped.fired).toHaveLength(1);
	expect(markingOfIndexed(stepped.indexed)).toStrictEqual({ [b.id]: [7] });
	const quiet = stepIndexed(stepped.indexed, definitionOrder, 0);
	expect(quiet.limited).toBe(false);
	expect(quiet.fired).toStrictEqual([]);
});

function replay(start: Marking, journal: readonly MarkingJournalOp[]): Marking {
	const places = new Map(Object.entries(start).map(([place, tokens]) => [place, [...tokens]]));
	for (const op of journal) {
		applyOperation(places, op);
	}
	return Object.fromEntries(places);
}

function applyOperation(places: Map<string, Token[]>, op: MarkingJournalOp): void {
	const tokens = places.get(op.place) ?? [];
	switch (op.kind) {
		case "append":
			places.set(op.place, [...tokens, ...op.tokens]);
			break;
		case "remove":
			tokens.splice(op.index, 1);
			break;
		case "drop":
			places.delete(op.place);
			break;
	}
}

test.prop([fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 30 })])(
	"journal replay preserves token order and place order through removal, drop and refill",
	(tokens) => {
		const start: Marking = { [a.id]: tokens, [c.id]: [null], [b.id]: ["old"] };
		const initial = indexMarking(net, start);
		expect(initial.journal).toStrictEqual([]);
		const stepped = stepIndexed(initial, (enabled) => [...enabled, ...enabled]);
		const current = addTokensIndexed(stepped.indexed, a.id, ["refill"]);
		const marking = markingOfIndexed(current);
		const replayed = replay(start, current.journal);
		expect(replayed).toStrictEqual(marking);
		expect(Object.keys(replayed)).toStrictEqual(Object.keys(marking));
		const saved = [...current.journal];
		const cleared = clearJournalIndexed(current);
		expect(cleared.journal).toStrictEqual([]);
		expect(markingOfIndexed(cleared)).toStrictEqual(marking);
		expect(saved.length).toBeGreaterThan(0);
		expect(() => current.journal).toThrow(/spent/);
	},
);

test("consumed owners reject every read and mutation, including after an empty addition", () => {
	const initial = indexMarking(net, { [a.id]: [1] });
	const next = addTokensIndexed(initial, a.id, []);
	expect(markingOfIndexed(next)).toStrictEqual({ [a.id]: [1] });
	expect(() => markingOfIndexed(initial)).toThrow(/spent/);
	expect(() => enabledElementsIndexed(initial)).toThrow(/spent/);
	expect(() => initial.journal).toThrow(/spent/);
	expect(() => stepIndexed(initial, definitionOrder)).toThrow(/spent/);
	expect(() => addTokensIndexed(initial, a.id, [2])).toThrow(/spent/);
	expect(() => clearJournalIndexed(initial)).toThrow(/spent/);
});

test("policy and output failures leave the old owner spent", () => {
	const initial = indexMarking(net, { [a.id]: [1] });
	expect(() =>
		stepIndexed(initial, () => {
			throw new Error("policy failed");
		}),
	).toThrow("policy failed");
	expect(() => markingOfIndexed(initial)).toThrow(/spent/);
	const broken: Transition = {
		...transfer,
		outputs: [
			{
				place: b,
				expression: () => {
					throw new Error("output failed");
				},
			},
		],
	};
	const owner = indexMarking({ ...net, transitions: [broken] }, { [a.id]: [1] });
	expect(() => stepIndexed(owner, definitionOrder)).toThrow("output failed");
	expect(() => markingOfIndexed(owner)).toThrow(/spent/);
});

test("candidate failures during an addition leave the old owner spent", () => {
	const broken: Transition = {
		...transfer,
		guard: () => {
			throw new Error("guard failed");
		},
	};
	const owner = indexMarking({ ...net, transitions: [broken] }, {});
	expect(() => addTokensIndexed(owner, a.id, [1])).toThrow("guard failed");
	expect(() => markingOfIndexed(owner)).toThrow(/spent/);
});

test("changed fronts rebuild bindings with the first surviving token object", () => {
	const first = { a: 1, b: 2 };
	const second = { b: 2, a: 1 };
	const initial = indexMarking(net, { [a.id]: [first, 7, second] });
	const stepped = stepIndexed(initial, (enabled) => enabled.slice(0, 1));
	expect(enabledElementsIndexed(stepped.indexed).map(({ binding }) => binding.x)).toStrictEqual([7, second]);
	expect(enabledElementsIndexed(stepped.indexed)[1]?.binding.x).toBe(second);
	expect(Object.keys(enabledElementsIndexed(stepped.indexed)[1]?.binding.x ?? {})).toStrictEqual(["b", "a"]);
});

test("a read checks multiplicity and records empty tests without consuming the read place", () => {
	const watch: Transition<"x"> = {
		...transfer,
		inputs: [{ place: c, expression: () => [1] }],
		reads: [
			{ place: a, variables: ["x", "x"] },
			{ place: a, expression: () => [] },
		],
		inhibitors: [{ place: b, expression: ({ x }) => [x] }],
	};
	const indexed = indexMarking({ ...net, transitions: [watch] }, { [a.id]: [1], [c.id]: [1] });
	expect(enabledElementsIndexed(indexed)).toStrictEqual([]);
	const full = addTokensIndexed(indexed, a.id, [1]);
	expect(enabledAutomaticElementsIndexed(full)).toStrictEqual([{ transition: watch.id, binding: { x: 1 } }]);
	const step = reserveStepIndexed(full, definitionOrder);
	expect(step.reserved[0]?.tests).toMatchObject([
		{ kind: "read", place: a.id, tokens: [1, 1] },
		{ kind: "read", place: a.id, tokens: [] },
		{ kind: "inhibitor", place: b.id, tokens: [1] },
	]);
	expect(markingOfIndexed(step.indexed)).toStrictEqual({ [a.id]: [1, 1] });
});

test("read and inhibitor watchers track counts without repeating expressions", () => {
	let reads = 0;
	let checks = 0;
	const watch: Transition<"x"> = {
		...transfer,
		reads: [
			{ place: a, variables: ["x"] },
			{
				place: b,
				expression: ({ x }) => {
					reads++;
					return [x];
				},
			},
		],
		inhibitors: [
			{
				place: c,
				expression: ({ x }) => {
					checks++;
					return [x];
				},
			},
		],
		outputs: [],
	};
	const remove: Transition = {
		...transfer,
		id: transitionId("remove"),
		inputs: [{ place: c, variables: ["x"] }],
		outputs: [],
	};
	const testNet = { ...net, transitions: [watch, remove] };
	const indexed = indexMarking(testNet, { [a.id]: [1], [b.id]: [1] });
	expect(enabledElementsIndexed(indexed)).toStrictEqual([]);
	const full = addTokensIndexed(indexed, a.id, [1]);
	const listed = enabledElementsIndexed(full);
	expect(listed).toStrictEqual([{ transition: watch.id, binding: { x: 1 } }]);
	const blocked = addTokensIndexed(full, c.id, [1, 1, 2]);
	expect(enabledElementsIndexed(blocked).map((e) => e.transition)).toStrictEqual([remove.id, remove.id]);
	expect({ reads, checks }).toStrictEqual({ reads: 1, checks: 1 });
	const stale = stepIndexed(blocked, () => [...listed, { transition: watch.id, binding: { x: 1 } }]);
	expect(stale.fired).toStrictEqual([]);
	const one = stepIndexed(stale.indexed, definitionOrder);
	expect(enabledElementsIndexed(one.indexed)).toStrictEqual([{ transition: remove.id, binding: { x: 1 } }]);
	const two = stepIndexed(one.indexed, definitionOrder);
	expect(enabledElementsIndexed(two.indexed)).toStrictEqual(listed);
	const fired = stepIndexed(two.indexed, definitionOrder);
	expect(fired.fired).toStrictEqual(listed);
	expect(markingOfIndexed(fired.indexed)).toStrictEqual({ [a.id]: [1], [b.id]: [1] });
	expect(enabledElementsIndexed(fired.indexed)).toStrictEqual([]);
	// The policy also invented one binding, which needs its own checks.
	expect({ reads, checks }).toStrictEqual({ reads: 2, checks: 2 });
});

test("an expression read arc wakes its candidate on arrival and sleeps on removal", () => {
	const watch: Transition<"x"> = {
		...transfer,
		inputs: [{ place: c, expression: () => [null] }],
		reads: [...transfer.inputs, { place: b, expression: ({ x }) => [x] }],
		outputs: [],
	};
	const remove = { ...transfer, id: transitionId("remove"), inputs: [{ place: b, variables: ["x"] }], outputs: [] };
	const indexed = indexMarking({ ...net, transitions: [remove, watch] }, { [a.id]: [1], [c.id]: [null, null] });
	expect(enabledElementsIndexed(indexed)).toStrictEqual([]);
	const full = addTokensIndexed(indexed, b.id, [1]);
	const result = stepIndexed(full, definitionOrder);
	expect(result.fired.map((item) => item.transition)).toStrictEqual([watch.id, remove.id]);
	expect(enabledElementsIndexed(result.indexed)).toStrictEqual([]);
});

test("reservation orders a reader before its consumer without an edge from inhibition to a future output", () => {
	const consumer: Transition<"x"> = {
		...transfer,
		inhibitors: [{ place: b, expression: ({ x }) => [x] }],
	};
	const reader: Transition<"x"> = {
		...transfer,
		id: transitionId("reader"),
		inputs: [{ place: c, expression: () => [null] }],
		reads: transfer.inputs,
		outputs: [
			{
				place: b,
				expression: () => {
					throw new Error("output evaluated");
				},
			},
		],
	};
	const start = { [a.id]: [1], [c.id]: [null] };
	const indexed = indexMarking({ ...net, transitions: [consumer, reader] }, start);
	const result = reserveStepIndexed(indexed, definitionOrder);
	expect(result.reserved).toMatchObject([
		{
			transition: reader.id,
			inputs: [{ place: c.id, tokens: [null] }],
			tests: [{ kind: "read", place: a.id, tokens: [1] }],
		},
		{
			transition: consumer.id,
			inputs: [{ place: a.id, tokens: [1] }],
			tests: [{ kind: "inhibitor", place: b.id, tokens: [1] }],
		},
	]);
	expect(markingOfIndexed(result.indexed)).toStrictEqual({});
});

test("a skipped read cycle leaves the input free for the next reservation", () => {
	const first: Transition<"x"> = { ...transfer, reads: [{ place: b, variables: ["x"] }] };
	const second: Transition<"x"> = {
		...transfer,
		id: transitionId("second"),
		inputs: first.reads ?? [],
		reads: first.inputs,
	};
	const alternative: Transition<"x"> = { ...transfer, id: transitionId("alternative"), inputs: second.inputs };
	const start = { [a.id]: [1], [b.id]: [1] };
	const indexed = indexMarking({ ...net, transitions: [first, second, alternative] }, start);
	const refused = reserveStepIndexed(indexed, definitionOrder, 1);
	expect(refused.limited).toBe(true);
	expect(refused.indexed.journal).toStrictEqual([]);
	const accepted = reserveStepIndexed(refused.indexed, definitionOrder, 2);
	expect(accepted.reserved.map(({ transition }) => transition)).toStrictEqual([first.id, alternative.id]);
	expect(markingOfIndexed(accepted.indexed)).toStrictEqual({});
});

test("the journal appends in replay order and a cycle costs only one start", () => {
	const tester: Transition<"x"> = {
		...transfer,
		id: transitionId("test"),
		inputs: [{ place: c, expression: () => [null] }],
		reads: transfer.inputs,
		inhibitors: [{ place: b, expression: ({ x }) => [x] }],
		outputs: [{ place: c, expression: () => ["first"] }],
	};
	const producer = { ...transfer, outputs: [...transfer.outputs, { place: c, expression: () => ["last"] }] };
	const start = { [a.id]: [1], [c.id]: [null] };
	const result = stepIndexed(indexMarking({ ...net, transitions: [producer, tester] }, start), definitionOrder);
	expect(result.fired.map((item) => item.transition)).toStrictEqual([tester.id, producer.id]);
	expect(replay(start, result.indexed.journal)).toStrictEqual({ [c.id]: ["first", "last"], [b.id]: [1] });
	const read = { ...tester, inhibitors: [], outputs: producer.outputs };
	const blocked = { ...producer, inhibitors: tester.inhibitors ?? [] };
	const step = stepIndexed(indexMarking({ ...net, transitions: [blocked, read] }, start), definitionOrder, 1);
	expect(step.limited).toBe(false);
	expect(step.fired.map((item) => item.transition)).toStrictEqual([blocked.id]);
});

test("expression demand watchers enable cached candidates without rerunning guards or expressions", () => {
	let guards = 0;
	let expressions = 0;
	const waiting: Transition<"x"> = {
		...transfer,
		guard: () => {
			guards++;
			return true;
		},
		inputs: [
			{ place: a, variables: ["x"] },
			{
				place: c,
				expression: ({ x }) => {
					expressions++;
					return [x, x];
				},
			},
		],
	};
	const indexed = indexMarking({ ...net, transitions: [waiting] }, { [a.id]: [1, 2] });
	expect(enabledElementsIndexed(indexed)).toStrictEqual([]);
	const one = addTokensIndexed(indexed, c.id, [2]);
	expect(enabledElementsIndexed(one)).toStrictEqual([]);
	const two = addTokensIndexed(one, c.id, [2]);
	expect(enabledElementsIndexed(two)).toStrictEqual([{ transition: transfer.id, binding: { x: 2 } }]);
	expect(stepIndexed(two, definitionOrder).fired).toHaveLength(1);
	expect({ guards, expressions }).toStrictEqual({ guards: 2, expressions: 2 });
});

test("invented and duplicate policy elements use remaining counts and validate their own transition", () => {
	const start: Marking = { [a.id]: [1, 1, 2] };
	const other: Transition = { ...transfer, id: transitionId("other"), guard: () => false };
	const testNet = { ...net, transitions: [transfer, other] };
	const policy: SelectionPolicy = (enabled) => [
		...enabled.map((element) => ({ ...element, transition: other.id })),
		{ transition: transfer.id, binding: { ghost: 1 } },
		{ transition: transfer.id, binding: { x: 9 } },
		{ transition: transfer.id, binding: { x: 1 } },
		...enabled,
		...enabled,
	];
	const expected = fireStep(testNet, start, policy);
	const actual = stepIndexed(indexMarking(testNet, start), policy);
	expect(actual.fired).toStrictEqual(expected.fired);
	expect(markingOfIndexed(actual.indexed)).toStrictEqual(expected.marking);
	const owner = indexMarking(net, start);
	expect(() => stepIndexed(owner, () => [{ transition: transitionId("missing"), binding: {} }])).toThrow(
		/not a transition/,
	);
	expect(() => markingOfIndexed(owner)).toThrow(/spent/);
});

const joined: Transition<"x" | "y"> = {
	id: transitionId("join"),
	variables: { x: any, y: any },
	guard: ({ x, y }) => tokenKey(x) === tokenKey(y),
	inputs: [
		{ place: a, variables: ["x"] },
		{ place: b, variables: ["y"] },
	],
	outputs: [{ place: c, expression: ({ x, y }) => [x, y] }],
};
const joinNet: Net = { ...net, transitions: [joined] };
const keyedNet: Net = { ...net, transitions: [{ ...joined, joinKeys: { x: tokenKey, y: tokenKey } }] };
const numbers = fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 15 });

test.prop([numbers, numbers, numbers])(
	"P4: valid join keys preserve the unjoined oracle across additions and steps",
	(left, right, extra) => {
		let marking: Marking = {};
		let indexed = indexMarking(keyedNet, marking);
		for (const [place, tokens] of [
			[a.id, left],
			[b.id, right],
			[a.id, extra],
		] as const) {
			marking = { ...marking, ...(tokens.length === 0 ? {} : { [place]: [...(marking[place] ?? []), ...tokens] }) };
			indexed = addTokensIndexed(indexed, place, tokens);
			expect(enabledElementsIndexed(indexed)).toStrictEqual(enabledElements(joinNet, marking));
			const expected = fireStep(joinNet, marking, (enabled) => [...enabled].reverse());
			const actual = stepIndexed(indexed, (enabled) => [...enabled].reverse());
			expect(actual.fired).toStrictEqual(expected.fired);
			expect(markingOfIndexed(actual.indexed)).toStrictEqual(expected.marking);
			marking = expected.marking;
			indexed = actual.indexed;
		}
	},
);

test("P4 detects a broken join declaration by finding a counterexample", () => {
	const broken: Net = { ...net, transitions: [{ ...joined, joinKeys: { x: () => "left", y: () => "right" } }] };
	const result = fc.check(
		fc.property(fc.integer(), (value) => {
			const start = { [a.id]: [value], [b.id]: [value] };
			return enabledElementsIndexed(indexMarking(broken, start)).length === enabledElements(joinNet, start).length;
		}),
	);
	expect(result.failed).toBe(true);
	expect(result.counterexample).not.toBeNull();
});

test.each([10, 1000])("one joined arrival keys and checks only its matching candidate at size %i", (size) => {
	const { tokens, reads } = keyCountingTokens(size);
	let guards = 0;
	const transition: Transition = {
		...joined,
		guard: (binding) => {
			guards++;
			return joined.guard({ x: binding.x ?? null, y: binding.y ?? null });
		},
		joinKeys: { x: tokenKey, y: tokenKey },
	};
	const indexed = indexMarking({ ...net, transitions: [transition] }, { [a.id]: tokens });
	const before = reads();
	const added = addTokensIndexed(indexed, b.id, [{ id: 0 }]);
	expect(guards).toBe(1);
	expect(reads() - before).toBe(2);
	const stepped = stepIndexed(added, definitionOrder);
	expect(stepped.fired).toHaveLength(1);
	expect(guards).toBe(1);
	expect(reads() - before).toBe(3);
});

function firstKey(token: Token): string {
	return typeof token === "object" && token !== null ? (Object.keys(token)[0] ?? "") : "";
}

test.each(["a", "b"])("front changes reevaluate a representation-sensitive guard accepting %s", (accepted) => {
	const remover: Transition = { ...transfer, id: transitionId("remove"), outputs: [] };
	const inspected: Transition<"x"> = { ...transfer, guard: ({ x }) => firstKey(x) === accepted, outputs: [] };
	const testNet: Net = { ...net, transitions: [remover, inspected] };
	const start: Marking = {
		[a.id]: [
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		],
	};
	const indexed = indexMarking(testNet, start);
	const policy: SelectionPolicy = (enabled) =>
		enabled.filter((element) => element.transition === remover.id).slice(0, 1);
	const actual = stepIndexed(indexed, policy);
	const expected = fireStep(testNet, start, policy);
	expect(enabledElementsIndexed(actual.indexed)).toStrictEqual(enabledElements(testNet, expected.marking));
	expect(enabledElementsIndexed(actual.indexed).some((element) => element.transition === inspected.id)).toBe(
		accepted === "b",
	);
});

test("front changes replace expression demand and its watchers", () => {
	const remover: Transition = { ...transfer, id: transitionId("remove"), outputs: [] };
	const inspected: Transition<"x"> = {
		...transfer,
		inputs: [
			{ place: a, variables: ["x"] },
			{ place: b, expression: ({ x }) => [firstKey(x)] },
		],
		outputs: [],
	};
	const testNet: Net = { ...net, transitions: [remover, inspected] };
	const start: Marking = {
		[a.id]: [
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		],
		[b.id]: ["a"],
	};
	const policy: SelectionPolicy = (enabled) =>
		enabled.filter((element) => element.transition === remover.id).slice(0, 1);
	const actual = stepIndexed(indexMarking(testNet, start), policy);
	const expected = fireStep(testNet, start, policy);
	expect(enabledElementsIndexed(actual.indexed)).toStrictEqual(enabledElements(testNet, expected.marking));
	const ready = addTokensIndexed(actual.indexed, b.id, ["b"]);
	expect(enabledElementsIndexed(ready).some((element) => element.transition === inspected.id)).toBe(true);
	const result = stepIndexed(ready, (enabled) => enabled.filter((element) => element.transition === inspected.id));
	expect(markingOfIndexed(result.indexed)).toStrictEqual({ [b.id]: ["a"] });
});

test("front changes move join buckets and create newly matching combinations", () => {
	let guards = 0;
	const remover: Transition = { ...transfer, id: transitionId("remove"), outputs: [] };
	const inspected: Transition<"x" | "y"> = {
		...joined,
		guard: ({ x, y }) => {
			guards++;
			return firstKey(x) === firstKey(y);
		},
		joinKeys: { x: firstKey, y: firstKey },
	};
	const testNet: Net = { ...net, transitions: [remover, inspected] };
	const start: Marking = {
		[a.id]: [
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		],
		[b.id]: [
			{ a: 3, b: 4 },
			{ b: 5, a: 6 },
		],
	};
	const policy: SelectionPolicy = (enabled) =>
		enabled.filter((element) => element.transition === remover.id).slice(0, 1);
	const initial = indexMarking(testNet, start);
	guards = 0;
	const actual = stepIndexed(initial, policy);
	expect(guards).toBe(1);
	const expected = fireStep(testNet, start, policy);
	expect(enabledElementsIndexed(actual.indexed)).toStrictEqual(enabledElements(testNet, expected.marking));
	expect(enabledElementsIndexed(actual.indexed).filter((element) => element.transition === inspected.id)).toHaveLength(
		1,
	);
});

test.prop([numbers, numbers, numbers, fc.constantFrom("x", "y", "z")])(
	"partial many-to-one joins preserve the oracle when an unjoined variable arrives",
	(left, middle, right, unjoined) => {
		let guards = 0;
		const parity = (token: Token): string => (typeof token === "number" && token % 2 === 0 ? "" : "odd");
		const joinKeys = Object.fromEntries(
			["x", "y", "z"].filter((name) => name !== unjoined).map((name) => [name, parity]),
		);
		const transition: Transition = {
			id: transitionId("partial"),
			variables: { x: any, y: any, z: any },
			guard: (binding) => {
				guards++;
				return new Set(Object.keys(joinKeys).map((name) => parity(binding[name] ?? null))).size === 1;
			},
			joinKeys,
			inputs: [
				{ place: a, variables: ["x"] },
				{ place: b, variables: ["y"] },
				{ place: c, variables: ["z"] },
			],
			outputs: [],
		};
		const testNet: Net = { ...net, transitions: [transition] };
		const start: Marking = Object.fromEntries(
			Object.entries({ [a.id]: left, [b.id]: middle, [c.id]: right }).filter(([, tokens]) => tokens.length > 0),
		);
		let indexed = indexMarking(testNet, start);
		const before = enabledElementsIndexed(indexed).length;
		expect(guards).toBe(before);
		expect(enabledElementsIndexed(indexed)).toStrictEqual(enabledElements(testNet, start));
		const place = { x: a, y: b, z: c }[unjoined];
		guards = 0;
		indexed = addTokensIndexed(indexed, place.id, [8]);
		expect(guards).toBe(enabledElementsIndexed(indexed).length - before);
		let marking = addTokens(start, place.id, [8]);
		expect(enabledElementsIndexed(indexed)).toStrictEqual(enabledElements(testNet, marking));
		for (const joinedPlace of [a, b, c].filter((each) => each !== place)) {
			indexed = addTokensIndexed(indexed, joinedPlace.id, [10]);
			marking = addTokens(marking, joinedPlace.id, [10]);
			expect(enabledElementsIndexed(indexed)).toStrictEqual(enabledElements(testNet, marking));
		}
		const policy: SelectionPolicy = (enabled) => enabled.slice(0, 1);
		const actual = stepIndexed(indexed, policy);
		const expected = fireStep(testNet, marking, policy);
		expect(actual.fired).toStrictEqual(expected.fired);
		expect(markingOfIndexed(actual.indexed)).toStrictEqual(expected.marking);
	},
);

test("a join bucket retains other values when one value leaves", () => {
	let guards = 0;
	const parity = (token: Token): string => String(Number(token) % 2);
	const transition: Transition = {
		...joined,
		guard: ({ x, y }) => {
			guards++;
			return parity(x ?? null) === parity(y ?? null);
		},
		joinKeys: { x: parity, y: parity },
	};
	const testNet: Net = { ...net, transitions: [transition] };
	const initial = indexMarking(testNet, { [a.id]: [0, 2, 1], [b.id]: [4] });
	expect(guards).toBe(2);
	const stepped = stepIndexed(initial, (enabled) => enabled.slice(0, 1));
	guards = 0;
	const added = addTokensIndexed(stepped.indexed, b.id, [6]);
	expect(enabledElementsIndexed(added)).toStrictEqual([{ transition: joined.id, binding: { x: 2, y: 6 } }]);
	expect(guards).toBe(1);
});

test("new combinations exclude values that left an unjoined domain", () => {
	let guards = 0;
	const transition: Transition = {
		...joined,
		guard: () => {
			guards++;
			return true;
		},
	};
	const testNet: Net = { ...net, transitions: [transition] };
	const initial = indexMarking(testNet, { [a.id]: [1, 2], [b.id]: [3] });
	const stepped = stepIndexed(initial, (enabled) => enabled.slice(0, 1));
	guards = 0;
	const added = addTokensIndexed(stepped.indexed, b.id, [4]);
	expect(enabledElementsIndexed(added)).toStrictEqual([{ transition: joined.id, binding: { x: 2, y: 4 } }]);
	expect(guards).toBe(1);
});

test("a fixed arrival enumerates only its combinations, before guard evaluation", () => {
	const owner = transitionIndex(joined);
	for (const domain of owner.domains) {
		updateDomain(domain, "one", [0, 1]);
		updateDomain(domain, "two", [1, 2]);
	}
	for (const domain of owner.domains) {
		const expected =
			domain.variable === "x"
				? [
						["two", "one"],
						["two", "two"],
					]
				: [
						["one", "two"],
						["two", "two"],
					];
		expect(combinations(owner, { domain, key: "two" })).toStrictEqual(expected);
	}
});

test("missing variable inputs and missing indexed tokens report the offending name", () => {
	const broken: Transition = { ...transfer, inputs: [] };
	expect(() => indexMarking({ ...net, transitions: [broken] }, {})).toThrow(
		"transfer: variable x is on no variable input or read arc",
	);
	expect(() => removeIndexed(emptyPlaceIndex(), "missing")).toThrow("the indexed place holds no token missing");
});

test("draining and refilling a net retains no obsolete token or candidate entries", () => {
	const transition: Transition<"x" | "y"> = {
		...joined,
		guard: ({ x, y }) => firstKey(x) === firstKey(y),
		joinKeys: { x: firstKey, y: firstKey },
		outputs: [],
	};
	const rejected: Transition = { ...transfer, guard: () => false };
	const testNet: Net = { ...net, transitions: [transition, rejected] };
	let indexed = indexMarking(testNet, {});
	for (let cycle = 0; cycle < 10; cycle++) {
		const tokens = [
			{ a: cycle % 2, b: cycle % 2 },
			{ b: cycle % 2, a: cycle % 2 },
		];
		indexed = addTokensIndexed(indexed, a.id, tokens);
		indexed = addTokensIndexed(indexed, b.id, tokens);
		const first = stepIndexed(indexed, definitionOrder);
		expect(first.fired.map(({ binding }) => Object.keys(binding.x ?? {}))).toStrictEqual([["a", "b"]]);
		const second = stepIndexed(first.indexed, definitionOrder);
		expect(second.fired.map(({ binding }) => Object.keys(binding.x ?? {}))).toStrictEqual([["b", "a"]]);
		indexed = clearJournalIndexed(second.indexed);
		expect(markingOfIndexed(indexed)).toStrictEqual({});
		expect([...first.fired, ...second.fired].some(({ binding }) => readIndex(indexed).bindings.has(binding))).toBe(
			false,
		);
		expectDrained(indexed);
	}
	indexed = addTokensIndexed(indexed, a.id, [null]);
	indexed = addTokensIndexed(indexed, b.id, [null]);
	indexed = stepIndexed(indexed, definitionOrder).indexed;
	expectDrained(indexed);
});

test.each([1, 2])("retained zero bindings agree after rebuilding with blocker %i", (blocker) => {
	const subject: Net = {
		...net,
		transitions: [{ ...transfer, inhibitors: [{ place: b, expression: ({ x }) => [Object.is(x, -0) ? 1 : 2] }] }],
	};
	const reserved = checkRetained(subject, -0, blocker);
	expect(reserved).toHaveLength(blocker === 2 ? 0 : 1);
	if (blocker === 1) expect(reserved).toMatchObject([{ inputs: [{ tokens: [-0] }] }]);
});

test("retained bindings normalize nested null prototypes without changing the token taken", () => {
	const amount = { count: 0 };
	Object.setPrototypeOf(amount, null);
	const value = { amount: Object.freeze(amount) };
	const subject: Net = {
		...net,
		transitions: [
			{
				...transfer,
				inhibitors: [
					{
						place: b,
						expression: ({ x }) => {
							expect(x).toStrictEqual({ amount: { count: 0 } });
							return [1];
						},
					},
				],
			},
		],
	};
	expect(checkRetained(subject, value, 2)[0]?.inputs[0]?.tokens[0]).toBe(value);
});

function checkRetained(subject: Net, value: Token, blocker: number): readonly ReservedElement[] {
	const first = indexMarking(subject, { [a.id]: [value] });
	const retained = enabledAutomaticElementsIndexed(first);
	const policy: SelectionPolicy = () => retained;
	const current = addTokensIndexed(first, b.id, [blocker]);
	const marking = markingOfIndexed(current);
	const pure = reserveStep(subject, marking, policy);
	const rebuilt = reserveStepIndexed(indexMarking(subject, marking), policy);
	const live = reserveStepIndexed(current, policy);
	expect(live.reserved).toStrictEqual(rebuilt.reserved);
	expect(live.reserved).toStrictEqual(pure.reserved);
	return live.reserved;
}

test("replay and rebuilt reservations preserve a representative shared by two variables", () => {
	const same = ({ left, right }: Record<string, Token>): readonly Token[] => [left === right ? "same" : "different"];
	const pair: PlainTransition = {
		id: transitionId("pair"),
		variables: { left: any, right: any },
		guard: () => true,
		inputs: [{ place: a, variables: ["left", "right"] }],
		inhibitors: [{ place: b, expression: same }],
		outputs: [{ place: b, expression: same }],
	};
	const subject = { ...net, transitions: [pair] };
	const initial = { [a.id]: [{ n: -0 }, { n: 0 }] };
	const step = fireStep(subject, initial, definitionOrder);
	expect(step.marking).toStrictEqual({ [b.id]: ["same"] });
	const first = indexMarking(subject, initial);
	const retained = enabledAutomaticElementsIndexed(first);
	const binding = retained[0]?.binding ?? {};
	expect(fire(pair, binding, initial)).toStrictEqual({ ok: true, value: step.marking });
	const current = addTokensIndexed(first, b.id, ["same"]);
	const blocked = markingOfIndexed(current);
	const policy: SelectionPolicy = () => retained;
	expect(fire(pair, binding, blocked).ok).toBe(false);
	expect(reserveStep(subject, blocked, policy).reserved).toStrictEqual([]);
	expect(reserveStepIndexed(indexMarking(subject, blocked), policy).reserved).toStrictEqual([]);
	expect(reserveStepIndexed(current, policy).reserved).toStrictEqual([]);
});

test("automatic guards and join keys see normalized nested zeros but evidence keeps the original token", () => {
	const value = { items: [-0], z: 0 };
	const normalized = { items: [0], z: 0 };
	const join = (token: Token): string => {
		expect(token).toStrictEqual(normalized);
		return "key";
	};
	const subject: Net = {
		...net,
		transitions: [{ ...transfer, guard: ({ x }) => join(x ?? null) === "key", joinKeys: { x: join } }],
	};
	const marking = { [a.id]: [value] };
	const pure = reserveStep(subject, marking, definitionOrder);
	const indexed = reserveStepIndexed(indexMarking(subject, marking), definitionOrder);
	expect(indexed.reserved).toStrictEqual(pure.reserved);
	expect(indexed.reserved[0]?.inputs[0]?.tokens[0]).toBe(value);
	expect(indexed.reserved[0]?.binding.x).toStrictEqual(normalized);
});

test("a policy can reuse a retired binding after equal tokens return with a different representation", () => {
	const inspected: Transition<"x"> = { ...transfer, guard: ({ x }) => firstKey(x) === "a" };
	const testNet: Net = { ...net, transitions: [inspected] };
	const first = stepIndexed(indexMarking(testNet, { [a.id]: [{ a: 1, b: 2 }] }), definitionOrder);
	const refilled = addTokensIndexed(first.indexed, a.id, [{ b: 2, a: 1 }]);
	expect(enabledElementsIndexed(refilled)).toStrictEqual([]);
	const marking = markingOfIndexed(refilled);
	const policy: SelectionPolicy = () => first.fired;
	const actual = stepIndexed(refilled, policy);
	const expected = fireStep(testNet, marking, policy);
	expect(actual.fired).toStrictEqual(first.fired);
	expect(JSON.stringify(markingOfIndexed(actual.indexed))).toBe(JSON.stringify(expected.marking));
});

// Retention is part of the index contract. Ignore arrival counters and fixed, per-net containers.
function expectDrained(indexed: IndexedMarking): void {
	const state = readIndex(indexed);
	for (const owner of state.transitions) {
		expect([...owner.candidates.values(), ...owner.enabled]).toStrictEqual([]);
		for (const domain of owner.domains) {
			expect([...domain.values.keys(), ...domain.joins.keys(), ...domain.buckets.keys()]).toStrictEqual([]);
		}
	}
	for (const watchers of state.watchers.values()) {
		expect([...watchers.keys()]).toStrictEqual([]);
	}
	for (const place of state.places.values()) {
		expect([...place.copies.keys(), ...place.tokens.keys(), ...place.stored]).toStrictEqual([]);
	}
}

test("a failed refresh preserves the reservation journal but prevents further selection", () => {
	const failed = new Error("guard failed on the next representative");
	const checked: Transition<"x"> = {
		...transfer,
		guard: ({ x }) => {
			if (x !== null && typeof x === "object" && Object.keys(x)[0] === "second") throw failed;
			return true;
		},
	};
	const owner = indexMarking(
		{ ...net, transitions: [checked] },
		{
			[a.id]: [
				{ first: 1, second: 2 },
				{ second: 2, first: 1 },
			],
		},
	);
	const result = reserveStepIndexed(owner, (enabled) => enabled.slice(0, 1));
	expect(result.refreshError).toBe(failed);
	expect(result.reserved).toHaveLength(1);
	expect(result.indexed.journal).toHaveLength(1);
	expect(() => enabledElementsIndexed(result.indexed)).toThrow("refresh failed");
	expect(() => reserveStepIndexed(result.indexed, definitionOrder)).toThrow("refresh failed");
});
