import { test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type {
	BindingElement,
	InputArc,
	OutputArc,
	ColourSet,
	Marking,
	Net,
	Place,
	SelectionPolicy,
	Transition,
} from "../src/index.ts";
import {
	definitionOrder,
	enabledBindings,
	enabledElements,
	fire,
	fireStep,
	indexMarking,
	markingOfIndexed,
	placeId,
	stepIndexed,
	transitionId,
} from "../src/index.ts";
import {
	canonical,
	keyCountingTokens,
	markingArbitrary,
	netArbitrary,
	places,
	policyArbitrary,
} from "./arbitraries.ts";
import type { Model } from "./model-property.ts";
import { modelDemand, modelEnables, modelGive, modelTake, ownTokens } from "./model-property.ts";

const text: ColourSet = { name: "Text", contains: (token) => typeof token === "string" };
const comments: Place = { id: placeId("comments"), colourSet: text };
const resource: Place = { id: placeId("resource"), colourSet: text };
const replies: Place = { id: placeId("replies"), colourSet: text };

/** A comment token is "author@pr". Answering it holds the resource token of its pull request. */
const answer: Transition<"c" | "r"> = {
	id: transitionId("answer"),
	variables: { c: text, r: text },
	guard: ({ c, r }) => typeof c === "string" && typeof r === "string" && c.endsWith(`@${r}`),
	inputs: [
		{ place: comments, variables: ["c"] },
		{ place: resource, variables: ["r"] },
	],
	outputs: [
		{ place: replies, expression: ({ c }) => [c] },
		{ place: resource, expression: ({ r }) => [r] },
	],
};

/** Closes a pull request once it has a reply. It comes second in the net, so its elements come second. */
const close: Transition<"c"> = {
	id: transitionId("close"),
	variables: { c: text },
	guard: () => true,
	inputs: [{ place: replies, variables: ["c"] }],
	outputs: [],
};

const net: Net = { places: [comments, resource, replies], transitions: [answer, close] };
const marking: Marking = {
	[replies.id]: ["dan@pr-3"],
	[comments.id]: ["ana@pr-1", "carl@pr-1", "bob@pr-2"],
	[resource.id]: ["pr-1", "pr-2"],
};

const closeDan: BindingElement = { transition: close.id, binding: { c: "dan@pr-3" } };

function element(c: string, r: string): BindingElement {
	return { transition: answer.id, binding: { c, r } };
}

describe("fireStep, examples", () => {
	const unit = (place: Place): OutputArc => ({ place, expression: () => ["x"] });
	const take: Transition = {
		id: transitionId("take"),
		variables: {},
		guard: () => true,
		inputs: [unit(comments)],
		outputs: [],
	};
	const read: Transition = { ...take, id: transitionId("read"), inputs: [], reads: [unit(comments)] };
	const give: Transition = { ...take, id: transitionId("give"), inputs: [], outputs: [unit(replies)] };
	const empty: Transition = { ...take, id: transitionId("empty"), inputs: [], inhibitors: [unit(replies)] };
	const reverse: SelectionPolicy = (enabled) => [...enabled].reverse();
	function run(transitions: readonly Transition[], policy: SelectionPolicy = definitionOrder): readonly string[] {
		const step = fireStep({ ...net, transitions }, { [comments.id]: ["x"] }, policy);
		return step.fired.map((item) => item.transition);
	}
	test("readers and a consumer of one token fire in one step, the readers first", () => {
		const other = { ...read, id: transitionId("other") };
		expect(run([take, read, other])).toStrictEqual([read.id, other.id, take.id]);
		expect(run([take, read], (enabled) => [...enabled, ...enabled])).toStrictEqual([read.id, read.id, take.id]);
	});
	test("an element that tests a place empty fires in one step with one that produces into it, and comes first", () => {
		expect(run([give, empty])).toStrictEqual([empty.id, give.id]);
	});
	test("of two elements whose order makes a cycle, the first in policy order fires", () => {
		const first = { ...read, outputs: give.outputs };
		const second = { ...empty, inputs: take.inputs };
		expect(run([first, second, take])).toStrictEqual([first.id, take.id]);
		expect(run([first, second], reverse)).toStrictEqual([second.id]);
	});
	test("a policy cannot invent a binding that the original marking inhibits", () => {
		const blocked = { ...empty, inhibitors: [unit(comments)] };
		expect(run([take, blocked], (enabled) => [...enabled, { transition: blocked.id, binding: {} }])).toStrictEqual([
			take.id,
		]);
	});

	test("an element can produce the token it tests absent, but a duplicate waits", () => {
		const once = { ...empty, outputs: give.outputs };
		expect(run([once], (enabled) => [...enabled, ...enabled])).toStrictEqual([once.id]);
	});

	test("a step appends outputs in replay order", () => {
		const output = (value: string): OutputArc => ({ place: resource, expression: () => [value] });
		const consumer = { ...take, outputs: [output("consumer")] };
		const reader = { ...read, outputs: [output("reader")] };
		const step = fireStep({ ...net, transitions: [consumer, reader] }, { [comments.id]: ["x"] }, definitionOrder);
		expect(step.marking).toStrictEqual({ [resource.id]: ["reader", "consumer"] });
	});

	test("a step without tests evaluates each output only once", () => {
		let calls = 0;
		const produce = {
			...give,
			outputs: [
				{
					place: replies,
					expression: () => {
						calls++;
						return ["x"];
					},
				},
			],
		};
		expect(run([produce])).toStrictEqual([produce.id]);
		expect(run([{ ...produce, reads: [], inhibitors: [] }])).toStrictEqual([produce.id]);
		expect(calls).toBe(2);
	});

	test("without read and inhibitor arcs, the log keeps the policy order", () => {
		expect(run([give, take], reverse)).toStrictEqual([take.id, give.id]);
	});
	test("the first ready element fires next, even when it was not ready before", () => {
		const unrelated = {
			...empty,
			id: transitionId("other"),
			inhibitors: [{ place: replies, expression: () => ["y"] }],
		};
		expect(run([give, empty, unrelated])).toStrictEqual([empty.id, give.id, unrelated.id]);
	});
	test("tests order only equal tokens of the same place", () => {
		const other = { place: comments, expression: () => ["y"] };
		const inspect = { ...read, reads: [other, unit(resource)] };
		const start = { [comments.id]: ["x", "y"], [resource.id]: ["x"] };
		expect(
			fireStep({ ...net, transitions: [take, inspect] }, start, definitionOrder).fired.map((e) => e.transition),
		).toStrictEqual([take.id, inspect.id]);
	});
	test("a chain of tests can reverse the policy order without a cycle", () => {
		const middle = { ...take, inhibitors: [unit(replies)] };
		expect(run([give, middle, read])).toStrictEqual([read.id, middle.id, give.id]);
	});

	test("an element cannot close a longer cycle or reserve tokens when it waits", () => {
		const extra = { id: placeId("extra"), colourSet: text };
		const first = { ...read, inputs: [unit(resource)] };
		const second = { ...take, inhibitors: [unit(replies)] };
		const last = { ...give, reads: [unit(resource)], inputs: [unit(extra)] };
		const fallback = { ...take, id: transitionId("fallback"), inputs: last.inputs };
		const step = fireStep(
			{ places: [...net.places, extra], transitions: [first, second, last, fallback] },
			{
				[comments.id]: ["x"],
				[resource.id]: ["x"],
				[extra.id]: ["x"],
			},
			definitionOrder,
		);
		expect(step.fired.map((e) => e.transition)).toStrictEqual([first.id, second.id, fallback.id]);
	});

	test("lists the enabled binding elements: transitions in definition order, then their bindings", () => {
		expect(enabledElements(net, marking)).toStrictEqual([
			element("ana@pr-1", "pr-1"),
			element("carl@pr-1", "pr-1"),
			element("bob@pr-2", "pr-2"),
			closeDan,
		]);
	});

	test("fires each element whose tokens are still free, so one resource token admits one answer per step", () => {
		expect(fireStep(net, marking, definitionOrder)).toStrictEqual({
			fired: [element("ana@pr-1", "pr-1"), element("bob@pr-2", "pr-2"), closeDan],
			marking: {
				[comments.id]: ["carl@pr-1"],
				[resource.id]: ["pr-1", "pr-2"],
				[replies.id]: ["ana@pr-1", "bob@pr-2"],
			},
		});
	});

	test("the policy's order decides which element gets a shared token", () => {
		const reversed: SelectionPolicy = (enabled) => [...enabled].reverse();
		expect(fireStep(net, marking, reversed).fired).toStrictEqual([
			closeDan,
			element("bob@pr-2", "pr-2"),
			element("carl@pr-1", "pr-1"),
		]);
	});

	test("an element that the policy filters out does not fire", () => {
		const onlyPr2: SelectionPolicy = (enabled) => enabled.filter((candidate) => candidate.binding.r === "pr-2");
		expect(fireStep(net, marking, onlyPr2).fired).toStrictEqual([element("bob@pr-2", "pr-2")]);
	});

	test("a token that the step produces is not used in the same step", () => {
		const first = fireStep(
			net,
			{ [comments.id]: ["ana@pr-1", "carl@pr-1"], [resource.id]: ["pr-1"] },
			definitionOrder,
		);
		expect(first.fired).toStrictEqual([element("ana@pr-1", "pr-1")]);
		expect(fireStep(net, first.marking, definitionOrder).fired).toStrictEqual([
			element("carl@pr-1", "pr-1"),
			{ transition: close.id, binding: { c: "ana@pr-1" } },
		]);
	});

	test("fires nothing and returns the same marking when nothing is enabled", () => {
		const idle = { [comments.id]: ["ana@pr-1"] };
		expect(fireStep(net, idle, definitionOrder)).toStrictEqual({ fired: [], marking: idle });
	});

	test("an indexed step does not key unchanged tokens or rerun cached guards", () => {
		const size = 40;
		const { tokens, reads } = keyCountingTokens(size);
		let guards = 0;
		const anything: ColourSet = { name: "Anything", contains: () => true };
		const jobs: Place = { id: placeId("jobs"), colourSet: anything };
		const takeJob = (name: string): Transition<"j"> => ({
			id: transitionId(name),
			variables: { j: anything },
			guard: () => {
				guards++;
				return true;
			},
			inputs: [{ place: jobs, variables: ["j"] }],
			outputs: [],
		});
		const jobsNet: Net = { places: [jobs], transitions: [takeJob("finish"), takeJob("drop")] };
		const indexed = indexMarking(jobsNet, { [jobs.id]: tokens });
		const before = reads();
		expect(guards).toBe(2 * size);
		const step = stepIndexed(indexed, definitionOrder);
		expect(reads() - before).toBe(0);
		expect(guards).toBe(2 * size);
		expect(step.fired.map(({ transition }) => transition)).toStrictEqual(tokens.map(() => transitionId("finish")));
		expect(markingOfIndexed(step.indexed)).toStrictEqual({});
	});

	test("a policy that names a transition outside the net is a bug, so it throws", () => {
		const invents: SelectionPolicy = () => [{ transition: transitionId("ghost"), binding: {} }];
		expect(() => fireStep(net, marking, invents)).toThrow(
			new Error("the policy chose ghost, which is not a transition of the net"),
		);
	});
});

type Choice = { readonly candidate: BindingElement; readonly transition: Transition };

function shares(left: Choice, tests: readonly InputArc[], right: Choice, effects: readonly InputArc[]): boolean {
	const wanted = modelDemand({ ...left.transition, inputs: tests }, left.candidate.binding);
	const changed = modelDemand({ ...right.transition, inputs: effects }, right.candidate.binding);
	return [...wanted].some(([place, tokens]) =>
		tokens.some((token) => (changed.get(place) ?? []).some((other) => canonical(other) === canonical(token))),
	);
}

function before(left: Choice, right: Choice): boolean {
	return (
		left !== right &&
		(shares(left, left.transition.reads ?? [], right, right.transition.inputs) ||
			shares(left, left.transition.inhibitors ?? [], right, right.transition.outputs))
	);
}

/** Try the whole order again after each choice, comparing pairs directly. */
function replayOrder(choices: readonly Choice[]): Choice[] | undefined {
	const left = [...choices];
	const order: Choice[] = [];
	while (left.length > 0) {
		const ready = left.findIndex((choice) => !left.some((other) => before(other, choice)));
		if (ready === -1) return undefined;
		order.push(...left.splice(ready, 1));
	}
	return order;
}

function modelStep(model: Model, testNet: Net, chosen: readonly BindingElement[]): readonly BindingElement[] {
	// The policy chose only elements enabled before the step.
	const taken: Choice[] = [];
	let order: Choice[] = [];
	for (const candidate of chosen) {
		const transition = testNet.transitions.find((each) => each.id === candidate.transition);
		if (transition === undefined) throw new Error(`no transition ${candidate.transition}`);
		if (!modelEnables(model.tokens, { ...transition, reads: [], inhibitors: [] }, candidate.binding)) continue;
		const choice = { candidate, transition };
		const trial = replayOrder([...taken, choice]);
		if (trial === undefined) continue;
		order = trial;
		taken.push(choice);
		modelTake(model, transition, candidate.binding);
	}
	order.forEach(({ candidate, transition }) => {
		modelGive(model, transition, candidate.binding);
	});
	return order.map(({ candidate }) => candidate);
}

describe("fireStep, properties", () => {
	test.prop([netArbitrary, markingArbitrary])(
		"lists the enabled elements transition by transition, in definition order",
		(testNet, start) => {
			const expected = testNet.transitions.flatMap((transition) =>
				enabledBindings(transition, start).map((binding) => ({ transition: transition.id, binding })),
			);
			expect(enabledElements(testNet, start)).toStrictEqual(expected);
		},
	);

	test.prop([netArbitrary, markingArbitrary, policyArbitrary])(
		"replaying the fired elements one by one gives the step's tokens",
		(testNet, start, policy) => {
			const step = fireStep(testNet, start, policy);
			const replayed = step.fired.reduce((current, { transition, binding }) => {
				const found = testNet.transitions.find((each) => each.id === transition);
				const fired = found === undefined ? undefined : fire(found, binding, current);
				if (fired?.ok !== true) {
					throw new Error(`replay could not fire ${transition}`);
				}
				return fired.value;
			}, start);
			for (const place of places) {
				expect(canonical(ownTokens(replayed, place.id))).toBe(canonical(ownTokens(step.marking, place.id)));
			}
		},
	);

	test.prop([netArbitrary, markingArbitrary, policyArbitrary])(
		"fires the elements and gives the marking that the model's allocation gives",
		(testNet, start, policy) => {
			const model: Model = { tokens: new Map(places.map((place) => [place.id, [...ownTokens(start, place.id)]])) };
			const expected = modelStep(model, testNet, policy(enabledElements(testNet, start)));
			const step = fireStep(testNet, start, policy);
			expect(step.fired.map(canonical)).toStrictEqual(expected.map(canonical));
			for (const place of places) {
				expect(canonical(ownTokens(step.marking, place.id))).toBe(canonical(model.tokens.get(place.id) ?? []));
			}
		},
	);
});
