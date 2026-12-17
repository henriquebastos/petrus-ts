import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Net, Place, Transition } from "../src/index.ts";
import {
	asInputTransition,
	completeHandler,
	completeHandlerIndexed,
	definitionOrder,
	enabledElements,
	enabledElementsIndexed,
	fire,
	fireStep,
	indexMarking,
	markingOfIndexed,
	netProblems,
	placeId,
	reserveHandler,
	resultProblems,
	stepIndexed,
	tokenKey,
	transitionId,
} from "../src/index.ts";

const number: ColourSet = { name: "Number", contains: (token) => typeof token === "number" };
const text: ColourSet = { name: "Text", contains: (token) => typeof token === "string" };
const unit: ColourSet = { name: "Unit", contains: (token) => token === null };

const work: Place = { id: placeId("work"), colourSet: number };
const done: Place = { id: placeId("done"), colourSet: text };
const audit: Place = { id: placeId("audit"), colourSet: number };

const review: HandlerTransition<"x"> = {
	id: transitionId("review"),
	variables: { x: number },
	guard: ({ x }) => typeof x === "number" && x > 0,
	joinKeys: { x: (value) => tokenKey(value) },
	inputs: [{ place: work, variables: ["x"] }],
	variants: {
		ok: {
			value: text,
			domain: ["good", "clean"],
			outputs: [
				{ place: done, expression: ({ x }, value) => [`${tokenKey(x)}:${tokenKey(value)}`] },
				{ place: audit, expression: ({ x }) => [x] },
			],
		},
		skip: {
			value: unit,
			domain: [null],
			outputs: [{ place: audit, expression: ({ x }) => [x] }],
		},
	},
};

const finish: Transition<"msg"> = {
	id: transitionId("finish"),
	variables: { msg: text },
	guard: () => true,
	inputs: [{ place: done, variables: ["msg"] }],
	outputs: [],
};

const net: Net = { places: [work, done, audit], transitions: [finish], handlers: [review] };

describe("handler transitions in @petrus/petri-net", () => {
	test("asInputTransition projects input fields without variants, preserves guard receiver, and sets empty outputs", () => {
		const methodHandler: HandlerTransition<"x"> = {
			...review,
			guard({ x }) {
				return Object.hasOwn(this.variants, "ok") && typeof x === "number" && x > 0;
			},
		};
		const projected = asInputTransition(methodHandler);
		expect(projected.id).toBe(methodHandler.id);
		expect(projected.variables).toBe(methodHandler.variables);
		expect(projected.joinKeys).toBe(methodHandler.joinKeys);
		expect(projected.inputs).toBe(methodHandler.inputs);
		expect(projected.outputs).toStrictEqual([]);
		expect("variants" in projected).toBe(false);
		expect(projected.guard({ x: 2 })).toBe(true);
		expect(projected.guard({ x: 0 })).toBe(false);
	});

	test("reserveHandler matches fire(asInputTransition(handler)) for valid, bad binding, and shortfall cases", () => {
		const start = { [work.id]: [2, 5] };
		expect(reserveHandler(review, { x: 2 }, start)).toStrictEqual(fire(asInputTransition(review), { x: 2 }, start));
		expect(reserveHandler(review, { x: 2 }, start)).toStrictEqual({ ok: true, value: { [work.id]: [5] } });
		expect(reserveHandler(review, { x: 0 }, start)).toStrictEqual(fire(asInputTransition(review), { x: 0 }, start));
		expect(reserveHandler(review, { x: 9 }, start)).toStrictEqual(fire(asInputTransition(review), { x: 9 }, start));
	});

	test("resultProblems checks declared own variants and value colour sets", () => {
		expect(resultProblems(review, { variant: "ok", value: "good" })).toStrictEqual([]);
		expect(resultProblems(review, { variant: "missing", value: null })).toStrictEqual([
			"review: unknown variant missing",
		]);
		expect(resultProblems(review, { variant: "toString", value: null })).toStrictEqual([
			"review: unknown variant toString",
		]);
		expect(resultProblems(review, { variant: "ok", value: 42 })).toStrictEqual([
			"review:ok: value 42 is not in Text",
		]);
	});

	test("completeHandler validates binding and result, produces outputs, and rejects bad arc output types", () => {
		const completed = completeHandler(review, { x: 3 }, { variant: "ok", value: "good" }, { [done.id]: ["prev"] });
		expect(completed).toStrictEqual({
			ok: true,
			value: { [done.id]: ["prev", '3:"good"'], [audit.id]: [3] },
		});

		expect(completeHandler(review, { x: -1 }, { variant: "ok", value: "good" }, {})).toStrictEqual({
			ok: false,
			error: {
				kind: "not-a-binding",
				transition: review.id,
				problems: ["review: the guard is false"],
			},
		});

		expect(completeHandler(review, { x: 3 }, { variant: "nope", value: null }, {})).toStrictEqual({
			ok: false,
			error: {
				kind: "not-a-result",
				transition: review.id,
				problems: ["review: unknown variant nope"],
			},
		});

		const broken: HandlerTransition<"x"> = {
			...review,
			variants: {
				bad: {
					value: unit,
					outputs: [
						{ place: audit, expression: ({ x }) => [x] },
						{ place: done, expression: () => [1, 2] },
					],
				},
			},
		};
		expect(() => completeHandler(broken, { x: 1 }, { variant: "bad", value: null }, {})).toThrow(
			new TypeError("review:bad: output 1, 2 on done is not in Text"),
		);
	});

	test("completeHandlerIndexed matches completeHandler, notifies downstream transitions, and stays atomic on error", () => {
		const indexed = indexMarking(net, { [done.id]: ["prev"] });
		const badBinding = completeHandlerIndexed(review, { x: 0 }, { variant: "ok", value: "good" }, indexed);
		expect(badBinding.ok).toBe(false);
		expect(markingOfIndexed(indexed)).toStrictEqual({ [done.id]: ["prev"] });

		const badResult = completeHandlerIndexed(review, { x: 3 }, { variant: "ok", value: 99 }, indexed);
		expect(badResult.ok).toBe(false);
		expect(markingOfIndexed(indexed)).toStrictEqual({ [done.id]: ["prev"] });

		const broken: HandlerTransition<"x"> = {
			...review,
			variants: {
				bad: {
					value: unit,
					outputs: [
						{ place: audit, expression: ({ x }) => [x] },
						{ place: done, expression: () => [123] },
					],
				},
			},
		};
		expect(() => completeHandlerIndexed(broken, { x: 3 }, { variant: "bad", value: null }, indexed)).toThrow(
			TypeError,
		);
		expect(markingOfIndexed(indexed)).toStrictEqual({ [done.id]: ["prev"] });

		const completed = completeHandlerIndexed(review, { x: 3 }, { variant: "ok", value: "good" }, indexed);
		expect(completed.ok).toBe(true);
		if (!completed.ok) throw new Error("expected completion");
		expect(markingOfIndexed(completed.value)).toStrictEqual({
			[done.id]: ["prev", '3:"good"'],
			[audit.id]: [3],
		});
		expect(enabledElementsIndexed(completed.value)).toStrictEqual([
			{ transition: finish.id, binding: { msg: "prev" } },
			{ transition: finish.id, binding: { msg: '3:"good"' } },
		]);
		expect(completed.value.journal).toStrictEqual([
			{ kind: "append", place: done.id, tokens: ['3:"good"'] },
			{ kind: "append", place: audit.id, tokens: [3] },
		]);

		// Spent indexed marking throws even when result would fail validation.
		expect(() => completeHandlerIndexed(review, { x: 3 }, { variant: "missing", value: null }, indexed)).toThrow(
			"the indexed marking is spent or is not an indexed owner",
		);
	});

	test("pure and indexed engines share conflict resolution between plain transitions and handler reservations", () => {
		const takePlain: Transition<"x"> = {
			id: transitionId("takePlain"),
			variables: { x: number },
			guard: () => true,
			inputs: [{ place: work, variables: ["x"] }],
			outputs: [{ place: audit, expression: ({ x }) => [x] }],
		};
		const sharedNet: Net = { places: [work, done, audit], transitions: [takePlain], handlers: [review] };
		const marking = { [work.id]: [4] };

		expect(enabledElements(sharedNet, marking)).toStrictEqual(
			enabledElementsIndexed(indexMarking(sharedNet, marking)),
		);
		expect(enabledElements(sharedNet, marking)).toStrictEqual([
			{ transition: takePlain.id, binding: { x: 4 } },
			{ transition: review.id, binding: { x: 4 } },
		]);

		// Default order: plain transition wins.
		const plainPure = fireStep(sharedNet, marking, definitionOrder);
		const plainIndexed = stepIndexed(indexMarking(sharedNet, marking), definitionOrder);
		expect(plainIndexed.fired).toStrictEqual(plainPure.fired);
		expect(markingOfIndexed(plainIndexed.indexed)).toStrictEqual(plainPure.marking);
		expect(plainPure.marking).toStrictEqual({ [audit.id]: [4] });

		// Reversed order: handler reservation wins and consumes without producing output.
		const reverse = <T>(items: readonly T[]): readonly T[] => [...items].reverse();
		const handlerPure = fireStep(sharedNet, marking, reverse);
		const handlerIndexed = stepIndexed(indexMarking(sharedNet, marking), reverse);
		expect(handlerIndexed.fired).toStrictEqual(handlerPure.fired);
		expect(markingOfIndexed(handlerIndexed.indexed)).toStrictEqual(handlerPure.marking);
		expect(handlerPure.fired).toStrictEqual([{ transition: review.id, binding: { x: 4 } }]);
		expect(handlerPure.marking).toStrictEqual({});

		// Counted limit applies only to matching elements (e.g. handlers), letting plain transitions fire under limit 0.
		const plainUnderZero = stepIndexed(
			indexMarking(sharedNet, marking),
			definitionOrder,
			0,
			(e) => e.transition === review.id,
		);
		expect(plainUnderZero.limited).toBe(false);
		expect(plainUnderZero.fired).toStrictEqual([{ transition: takePlain.id, binding: { x: 4 } }]);
		const handlerOverZero = stepIndexed(
			indexMarking(sharedNet, marking),
			reverse,
			0,
			(e) => e.transition === review.id,
		);
		expect(handlerOverZero.limited).toBe(true);
		expect(handlerOverZero.fired).toStrictEqual([]);
	});

	test("netProblems validates handlers, duplicate ids, variant arcs, domains, variables, and joinKeys", () => {
		expect(netProblems(net)).toStrictEqual([]);

		// Same id as a place is allowed because place and transition namespaces are separate,
		// and a variant without an explicit finite domain has no domain problems.
		const sameNameHandler: HandlerTransition<"x"> = {
			...review,
			id: transitionId("work"),
			variants: { open: { value: number, outputs: [] } },
		};
		expect(netProblems({ places: [work, done, audit], transitions: [], handlers: [sameNameHandler] })).toStrictEqual(
			[],
		);

		const elsewhere: Place = { id: placeId("elsewhere"), colourSet: number };
		const duplicate: HandlerTransition<"x"> = { ...review, id: finish.id };
		const badHandler: HandlerTransition = {
			id: transitionId("bad"),
			variables: { x: text, unused: number },
			guard: () => true,
			joinKeys: { ghost: () => "" },
			inputs: [
				{ place: work, variables: ["x", "missing"] },
				{ place: elsewhere, expression: () => [] },
			],
			variants: {
				v1: {
					value: text,
					domain: ["ok", 7],
					outputs: [{ place: elsewhere, expression: () => [] }],
				},
			},
		};
		const emptyVariants: HandlerTransition<"x"> = { ...review, id: transitionId("empty"), variants: {} };
		expect(
			netProblems({
				places: [work, done, audit],
				transitions: [finish],
				handlers: [duplicate, badHandler, emptyVariants],
			}),
		).toStrictEqual([
			"finish: id used 2 times",
			"bad: place elsewhere is not in the net",
			"bad: place elsewhere is not in the net",
			"bad:v1: domain 7 is not in Text",
			"empty: handler has no variants",
			"bad: variable unused is on no variable input arc",
			"bad: variable x has colour set Text, place work has Number",
			"bad: variable missing on work is not declared",
			"bad: joinKeys variable ghost is not declared",
		]);
	});
});
