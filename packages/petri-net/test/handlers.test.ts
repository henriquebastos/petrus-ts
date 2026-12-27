import fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import type {
	ArcMovement,
	Binding,
	ColourSet,
	HandlerTransition,
	Marking,
	Net,
	Place,
	PlaceId,
	PlainTransition,
	SelectionPolicy,
	Token,
	Transition,
} from "../src/index.ts";
import {
	asInputTransition,
	completeTransition,
	completeTransitionIndexed,
	DEFAULT_RESULT,
	definitionOrder,
	enabledAutomaticElements,
	enabledAutomaticElementsIndexed,
	enabledBindings,
	enabledElements,
	enabledElementsIndexed,
	fire,
	fireSource,
	fireSourceIndexed,
	fireStep,
	indexMarking,
	inputArcId,
	isHandlerTransition,
	isSourceTransition,
	markingOfIndexed,
	netProblems,
	outputArcId,
	placeId,
	reserveStep,
	reserveStepIndexed,
	reserveTransition,
	resultProblems,
	stepIndexed,
	tokenKey,
	transitionId,
	variantsOf,
} from "../src/index.ts";
import { canonical, markingArbitrary, netArbitrary, places, policyArbitrary } from "./arbitraries.ts";
import type { Model } from "./model-property.ts";
import { modelEnables, ownTokens } from "./model-property.ts";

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
				{ place: audit, expression: ({ x }) => [x] },
			],
		},
		skip: {
			value: unit,
			domain: [null],
			outputs: [{ place: audit, expression: ({ x }) => [x] }],
		},
		drop: {
			value: unit,
			domain: [null],
			outputs: [],
		},
	},
};

const finish: PlainTransition<"msg"> = {
	id: transitionId("finish"),
	variables: { msg: text },
	guard: () => true,
	inputs: [{ place: done, variables: ["msg"] }],
	outputs: [],
};

const ingest: HandlerTransition<never> = {
	id: transitionId("ingest"),
	variables: {},
	guard: () => true,
	inputs: [],
	variants: {
		arrived: {
			value: number,
			domain: [1, 2],
			outputs: [{ place: work, expression: (_binding, value) => [value] }],
		},
	},
};

const plainSource: PlainTransition<never> = {
	id: transitionId("tick"),
	variables: {},
	guard: () => true,
	inputs: [],
	outputs: [{ place: work, expression: () => [1] }],
};

const net: Net = { places: [work, done, audit], transitions: [ingest, finish, review] };

describe("unified transitions, sources, reservations, and completions in @petrus/petri-net", () => {
	test("classifies sources by absence of consuming input arcs and distinguishes explicit variants", () => {
		expect(isSourceTransition(ingest)).toBe(true);
		expect(isSourceTransition(plainSource)).toBe(true);
		expect(isSourceTransition(finish)).toBe(false);
		expect(isSourceTransition(review)).toBe(false);
		expect(isHandlerTransition(review)).toBe(true);
		expect(isHandlerTransition(ingest)).toBe(true);
		expect(isHandlerTransition(finish)).toBe(false);
		expect(Object.keys(variantsOf(finish))).toStrictEqual(["done"]);
		expect(variantsOf(review)).toBe(review.variants);
	});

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

	test("reserveTransition matches input consumption, records per-arc inputs, and rejects sources", () => {
		const start = { [work.id]: [2, 5] };
		const reserved = reserveTransition(review, { x: 2 }, start);
		expect(reserved).toStrictEqual({
			ok: true,
			value: {
				marking: { [work.id]: [5] },
				inputs: [{ arcId: inputArcId(review.id, 0), place: work.id, tokens: [2] }],
			},
		});
		expect(reserveTransition(review, { x: 0 }, start)).toStrictEqual(
			fire(asInputTransition(review), { x: 0 }, start),
		);
		expect(reserveTransition(review, { x: 9 }, start)).toStrictEqual(
			fire(asInputTransition(review), { x: 9 }, start),
		);
		expect(() => reserveTransition(ingest, {}, start)).toThrow("ingest: source transition cannot be reserved");
	});

	test("resultProblems checks declared own variants and concise default outcomes", () => {
		expect(resultProblems(review, { variant: "ok", value: "good" })).toStrictEqual([]);
		expect(resultProblems(finish, DEFAULT_RESULT)).toStrictEqual([]);
		expect(resultProblems(finish, { variant: "done", value: 0 })).toStrictEqual([
			"finish:done: value 0 is not in Unit",
		]);
		expect(resultProblems(finish, { variant: "ok", value: null })).toStrictEqual(["finish: unknown variant ok"]);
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

	test("an empty variant name is invalid even when declared", () => {
		const unnamed = { ...review, variants: { "": { value: unit, outputs: [] } } };
		expect(netProblems({ places: [work], transitions: [unnamed] })).toStrictEqual([
			"review: variant name must be non-empty",
		]);
		expect(resultProblems(unnamed, { variant: "", value: null })).toStrictEqual(["review: unknown variant "]);
	});

	test("completion omits empty output movements without renumbering later arcs", () => {
		const route: PlainTransition<"msg"> = {
			...finish,
			outputs: [
				{ place: work, expression: () => [] },
				{ place: audit, expression: () => [1] },
			],
		};
		expect(completeTransition(route, { msg: "ok" }, DEFAULT_RESULT, {})).toStrictEqual({
			ok: true,
			value: {
				marking: { [audit.id]: [1] },
				outputs: [{ arcId: outputArcId(route.id, "done", 1), place: audit.id, tokens: [1] }],
			},
		});
	});

	test("invalid expression results identify the transition, arc side, place and completion variant", () => {
		const invalid = { place: work, expression: () => [Number.NaN] };
		const input = { ...plainSource, inputs: [invalid] };
		const output = { ...plainSource, outputs: [invalid] };
		const problem = "non-finite number NaN is not a valid token";
		expect(() => fire(input, {}, {})).toThrow(new TypeError(`tick: input on work: ${problem}`));
		expect(() => fire(output, {}, {})).toThrow(new TypeError(`tick: output on work: ${problem}`));
		expect(() => fireSource(output, {}, DEFAULT_RESULT, {})).toThrow(
			new TypeError(`tick:done: output on work: ${problem}`),
		);
	});

	test("completeTransition preserves parallel identical output arcs by stable arc ID and supports concise transitions and sinks", () => {
		const completed = completeTransition(review, { x: 3 }, { variant: "ok", value: "good" }, { [done.id]: ["prev"] });
		expect(completed).toStrictEqual({
			ok: true,
			value: {
				marking: { [done.id]: ["prev", '3:"good"'], [audit.id]: [3, 3] },
				outputs: [
					{ arcId: outputArcId(review.id, "ok", 0), place: done.id, tokens: ['3:"good"'] },
					{ arcId: outputArcId(review.id, "ok", 1), place: audit.id, tokens: [3] },
					{ arcId: outputArcId(review.id, "ok", 2), place: audit.id, tokens: [3] },
				],
			},
		});

		expect(completeTransition(finish, { msg: "hi" }, DEFAULT_RESULT, {})).toStrictEqual({
			ok: true,
			value: { marking: {}, outputs: [] },
		});

		expect(completeTransition(review, { x: 3 }, { variant: "drop", value: null }, {})).toStrictEqual({
			ok: true,
			value: { marking: {}, outputs: [] },
		});

		expect(completeTransition(review, { x: -1 }, { variant: "ok", value: "good" }, {})).toStrictEqual({
			ok: false,
			error: {
				kind: "not-a-binding",
				transition: review.id,
				problems: ["review: the guard is false"],
			},
		});

		expect(completeTransition(review, { x: 3 }, { variant: "nope", value: null }, {})).toStrictEqual({
			ok: false,
			error: {
				kind: "not-a-result",
				transition: review.id,
				problems: ["review: unknown variant nope"],
			},
		});

		expect(() => completeTransition(ingest, {}, { variant: "arrived", value: 1 }, {})).toThrow(
			"ingest: source transition must fire through fireSource",
		);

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
		expect(() => completeTransition(broken, { x: 1 }, { variant: "bad", value: null }, {})).toThrow(
			new TypeError("review:bad: output 1, 2 on done is not in Text"),
		);
	});

	test("a source checks its guard once per delivery in both engines", () => {
		let checks = 0;
		const source: PlainTransition<never> = {
			...plainSource,
			guard: () => {
				checks++;
				return true;
			},
		};
		const indexed = indexMarking({ places: [work], transitions: [source] }, {});
		expect(fireSource(source, {}, DEFAULT_RESULT, {}).ok).toBe(true);
		expect(checks).toBe(1);
		expect(fireSourceIndexed(source, {}, DEFAULT_RESULT, indexed).ok).toBe(true);
		expect(checks).toBe(2);
	});

	test("indexed selection skips source guards and full inspection caches them", () => {
		const source = { ...plainSource, guard: vi.fn(() => true) };
		const indexed = indexMarking({ places: [work, audit, done], transitions: [source, review] }, { [work.id]: [1] });
		const step = reserveStepIndexed(indexed, definitionOrder);
		expect(step.reserved.map(({ transition }) => transition)).toStrictEqual([review.id]);
		expect(source.guard).not.toHaveBeenCalled();
		const first = enabledElementsIndexed(step.indexed);
		expect(first).toStrictEqual([{ transition: source.id, binding: {} }]);
		expect(enabledElementsIndexed(step.indexed)[0]).toBe(first[0]);
		expect(source.guard).toHaveBeenCalledTimes(1);
	});

	test("a failed source inspection retries the guard and does not block indexed routing", () => {
		const source = {
			...plainSource,
			guard: vi.fn(() => {
				throw new Error("source guard failed");
			}),
		};
		const indexed = indexMarking({ places: [work, done], transitions: [source, finish] }, { [done.id]: ["ok"] });
		expect(() => enabledElementsIndexed(indexed)).toThrow("source guard failed");
		const step = stepIndexed(indexed, definitionOrder);
		expect(step.fired).toStrictEqual([{ transition: finish.id, binding: { msg: "ok" } }]);
		expect(source.guard).toHaveBeenCalledTimes(1);
		expect(() => enabledElementsIndexed(step.indexed)).toThrow("source guard failed");
		expect(source.guard).toHaveBeenCalledTimes(2);
	});

	test("fireSource and fireSourceIndexed fire typed and concise sources and reject non-sources", () => {
		const typed = fireSource(ingest, {}, { variant: "arrived", value: 7 }, {});
		expect(typed).toStrictEqual({
			ok: true,
			value: {
				marking: { [work.id]: [7] },
				outputs: [{ arcId: outputArcId(ingest.id, "arrived", 0), place: work.id, tokens: [7] }],
			},
		});

		const concise = fireSource(plainSource, {}, DEFAULT_RESULT, { [work.id]: [7] });
		expect(concise).toStrictEqual({
			ok: true,
			value: {
				marking: { [work.id]: [7, 1] },
				outputs: [{ arcId: outputArcId(plainSource.id, "done", 0), place: work.id, tokens: [1] }],
			},
		});

		const blockedSource = { ...plainSource, guard: vi.fn(() => false) };
		const blocked = indexMarking({ places: [work], transitions: [blockedSource] }, {});
		const rejected = {
			ok: false,
			error: { kind: "not-a-binding", transition: plainSource.id, problems: ["tick: the guard is false"] },
		};
		expect(fireSource(blockedSource, {}, DEFAULT_RESULT, {})).toStrictEqual(rejected);
		expect(blockedSource.guard).toHaveBeenCalledTimes(1);
		expect(fireSourceIndexed(blockedSource, {}, DEFAULT_RESULT, blocked)).toStrictEqual(rejected);
		expect(blockedSource.guard).toHaveBeenCalledTimes(2);
		expect(markingOfIndexed(blocked)).toStrictEqual({});

		expect(() => fireSource(review, { x: 1 }, { variant: "drop", value: null }, {})).toThrow(
			"review: not a source transition",
		);

		const indexed = indexMarking(net, {});
		expect(() => completeTransitionIndexed(ingest, {}, { variant: "arrived", value: 4 }, indexed)).toThrow(
			"ingest: source transition must fire through fireSourceIndexed",
		);
		const badVariant = fireSourceIndexed(ingest, {}, { variant: "missing", value: 1 }, indexed);
		expect(badVariant.ok).toBe(false);
		expect(markingOfIndexed(indexed)).toStrictEqual({});

		const firedIndexed = fireSourceIndexed(ingest, {}, { variant: "arrived", value: 4 }, indexed);
		expect(firedIndexed.ok).toBe(true);
		if (!firedIndexed.ok) throw new Error("expected source firing");
		expect(markingOfIndexed(firedIndexed.value.indexed)).toStrictEqual({ [work.id]: [4] });
		expect(firedIndexed.value.outputs).toStrictEqual([
			{ arcId: outputArcId(ingest.id, "arrived", 0), place: work.id, tokens: [4] },
		]);
		expect(enabledAutomaticElementsIndexed(firedIndexed.value.indexed)).toStrictEqual([
			{ transition: review.id, binding: { x: 4 } },
		]);
		expect(() => fireSourceIndexed(finish, { msg: "a" }, DEFAULT_RESULT, firedIndexed.value.indexed)).toThrow(
			"finish: not a source transition",
		);
	});

	test("completeTransitionIndexed matches completeTransition, notifies downstream transitions, and stays atomic on error", () => {
		const indexed = indexMarking(net, { [done.id]: ["prev"] });
		const badBinding = completeTransitionIndexed(review, { x: 0 }, { variant: "ok", value: "good" }, indexed);
		expect(badBinding.ok).toBe(false);
		expect(markingOfIndexed(indexed)).toStrictEqual({ [done.id]: ["prev"] });

		const badResult = completeTransitionIndexed(review, { x: 3 }, { variant: "ok", value: 99 }, indexed);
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
		expect(() => completeTransitionIndexed(broken, { x: 3 }, { variant: "bad", value: null }, indexed)).toThrow(
			TypeError,
		);
		expect(markingOfIndexed(indexed)).toStrictEqual({ [done.id]: ["prev"] });

		const completed = completeTransitionIndexed(review, { x: 3 }, { variant: "ok", value: "good" }, indexed);
		expect(completed.ok).toBe(true);
		if (!completed.ok) throw new Error("expected completion");
		expect(markingOfIndexed(completed.value.indexed)).toStrictEqual({
			[done.id]: ["prev", '3:"good"'],
			[audit.id]: [3, 3],
		});
		expect(completed.value.outputs).toStrictEqual([
			{ arcId: outputArcId(review.id, "ok", 0), place: done.id, tokens: ['3:"good"'] },
			{ arcId: outputArcId(review.id, "ok", 1), place: audit.id, tokens: [3] },
			{ arcId: outputArcId(review.id, "ok", 2), place: audit.id, tokens: [3] },
		]);
		expect(enabledAutomaticElementsIndexed(completed.value.indexed)).toStrictEqual([
			{ transition: finish.id, binding: { msg: "prev" } },
			{ transition: finish.id, binding: { msg: '3:"good"' } },
		]);
		expect(completed.value.indexed.journal).toStrictEqual([
			{ kind: "append", place: done.id, tokens: ['3:"good"'] },
			{ kind: "append", place: audit.id, tokens: [3] },
			{ kind: "append", place: audit.id, tokens: [3] },
		]);

		// Spent indexed marking throws even when result would fail validation.
		expect(() => completeTransitionIndexed(review, { x: 3 }, { variant: "missing", value: null }, indexed)).toThrow(
			"the indexed marking is spent or is not an indexed owner",
		);
	});

	test("reserveStep and reserveStepIndexed exclude sources, reject source selections, and never evaluate outputs", () => {
		let outputCalls = 0;
		const explodingPlain: PlainTransition<"x"> = {
			id: transitionId("route"),
			variables: { x: number },
			guard: () => true,
			inputs: [{ place: work, variables: ["x"] }],
			outputs: [
				{
					place: audit,
					expression: ({ x }) => {
						outputCalls++;
						throw new Error(`output should not run during reservation for ${tokenKey(x)}`);
					},
				},
			],
		};
		const testNet: Net = { places: [work, done, audit], transitions: [ingest, explodingPlain, review] };
		const marking = { [work.id]: [4] };

		expect(enabledElements(testNet, marking)).toStrictEqual([
			{ transition: ingest.id, binding: {} },
			{ transition: explodingPlain.id, binding: { x: 4 } },
			{ transition: review.id, binding: { x: 4 } },
		]);
		expect(enabledAutomaticElements(testNet, marking)).toStrictEqual([
			{ transition: explodingPlain.id, binding: { x: 4 } },
			{ transition: review.id, binding: { x: 4 } },
		]);
		expect(enabledAutomaticElementsIndexed(indexMarking(testNet, marking))).toStrictEqual(
			enabledAutomaticElements(testNet, marking),
		);

		const pureReserved = reserveStep(testNet, marking, definitionOrder);
		const indexedReserved = reserveStepIndexed(indexMarking(testNet, marking), definitionOrder);
		expect(outputCalls).toBe(0);
		expect(pureReserved).toStrictEqual({
			reserved: [
				{
					transition: explodingPlain.id,
					binding: { x: 4 },
					inputs: [{ arcId: inputArcId(explodingPlain.id, 0), place: work.id, tokens: [4] }],
				},
			],
			marking: {},
		});
		expect(indexedReserved.limited).toBe(false);
		expect(indexedReserved.reserved).toStrictEqual(pureReserved.reserved);
		expect(markingOfIndexed(indexedReserved.indexed)).toStrictEqual({});

		const forceSource: SelectionPolicy = () => [{ transition: ingest.id, binding: {} }];
		expect(() => reserveStep(testNet, marking, forceSource)).toThrow(
			"the policy chose source transition ingest, which cannot be scheduled automatically",
		);
		expect(() => reserveStepIndexed(indexMarking(testNet, marking), forceSource)).toThrow(
			"the policy chose source transition ingest, which cannot be scheduled automatically",
		);
		expect(() => fireStep(testNet, marking, forceSource)).toThrow(
			"the policy chose source transition ingest, which cannot be scheduled automatically",
		);
		expect(() => stepIndexed(indexMarking(testNet, marking), forceSource)).toThrow(
			"the policy chose source transition ingest, which cannot be scheduled automatically",
		);
		const sourceOnlyNet: Net = { places: [work], transitions: [plainSource] };
		expect(fireStep(sourceOnlyNet, {}, definitionOrder)).toStrictEqual({ fired: [], marking: {} });
		expect(stepIndexed(indexMarking(sourceOnlyNet, {}), definitionOrder).fired).toStrictEqual([]);

		// Limit 0 refuses the whole reservation without mutating the index; NaN and negative limits throw.
		const refused = reserveStepIndexed(indexMarking(testNet, marking), definitionOrder, 0);
		expect(refused.limited).toBe(true);
		expect(refused.reserved).toStrictEqual([]);
		expect(markingOfIndexed(refused.indexed)).toStrictEqual(marking);
		for (const limit of [Number.NaN, -1]) {
			const error = new RangeError(`step limit must be a nonnegative number, got ${String(limit)}`);
			expect(() => reserveStepIndexed(refused.indexed, definitionOrder, limit)).toThrow(error);
			expect(() => stepIndexed(refused.indexed, definitionOrder, limit)).toThrow(error);
		}
		expect(markingOfIndexed(refused.indexed)).toStrictEqual(marking);
	});

	test("captures actual FIFO consumed token representations per arc without rerunning input expressions and avoids arc ID collisions", () => {
		const rec: ColourSet = { name: "Rec", contains: (token) => typeof token === "object" && token !== null };
		const inbox: Place = { id: placeId("inbox"), colourSet: rec };
		const first: Token = { a: 1, b: 2 };
		const second: Token = { b: 2, a: 1 };
		let exprCalls = 0;
		const pair: PlainTransition<"x"> = {
			id: transitionId("pair"),
			variables: { x: rec },
			guard: () => true,
			inputs: [
				{ place: inbox, variables: ["x"] },
				{
					place: inbox,
					expression: ({ x }) => {
						exprCalls++;
						return [x];
					},
				},
			],
			outputs: [],
		};
		const fifoNet: Net = { places: [inbox], transitions: [pair] };
		const start: Marking = { [inbox.id]: [first, second] };

		const single = reserveTransition(pair, { x: first }, start);
		expect(single.ok).toBe(true);
		if (!single.ok) throw new Error("expected reservation");
		expect(exprCalls).toBe(1);
		expect(JSON.stringify(single.value.inputs)).toBe(
			JSON.stringify([
				{ arcId: inputArcId(pair.id, 0), place: inbox.id, tokens: [first] },
				{ arcId: inputArcId(pair.id, 1), place: inbox.id, tokens: [second] },
			]),
		);

		exprCalls = 0;
		const pure = reserveStep(fifoNet, start, definitionOrder);
		expect(exprCalls).toBe(1);
		expect(JSON.stringify(pure.reserved[0]?.inputs)).toBe(JSON.stringify(single.value.inputs));

		exprCalls = 0;
		const indexed = reserveStepIndexed(indexMarking(fifoNet, start), definitionOrder);
		expect(exprCalls).toBe(1);
		expect(JSON.stringify(indexed.reserved[0]?.inputs)).toBe(JSON.stringify(single.value.inputs));

		expect(inputArcId(transitionId("t:output:x"), 0)).not.toBe(outputArcId(transitionId("t"), "x:input", 0));
		expect(outputArcId(transitionId("a:b"), "c", 0)).not.toBe(outputArcId(transitionId("a"), "b:c", 0));
		expect(outputArcId(transitionId("a:b"), "c%3A", 0)).toBe("output:a%3Ab:c%253A:0");
		// Total encoding handles lone UTF-16 surrogates without throwing URIError.
		expect(inputArcId(transitionId("bad\uD800id"), 0)).toBe("input:bad\uD800id:0");
		expect(outputArcId(transitionId("t"), "v\uD800", 0)).toBe("output:t:v\uD800:0");
	});

	test("rejects automatic bindings that consume zero tokens, even with expression input arcs", () => {
		const emptyExpr: PlainTransition<never> = {
			id: transitionId("emptyExpr"),
			variables: {},
			guard: () => true,
			inputs: [{ place: work, expression: () => [] }],
			outputs: [{ place: audit, expression: () => [1] }],
		};
		const emptyVarArc: PlainTransition<never> = {
			id: transitionId("emptyVarArc"),
			variables: {},
			guard: () => true,
			inputs: [{ place: work, variables: [] }],
			outputs: [{ place: audit, expression: () => [1] }],
		};
		const testNet: Net = { places: [work, audit], transitions: [emptyExpr, emptyVarArc] };
		const marking = { [work.id]: [1] };

		expect(enabledBindings(emptyExpr, marking)).toStrictEqual([]);
		expect(enabledBindings(emptyVarArc, marking)).toStrictEqual([]);
		expect(fire(emptyExpr, {}, marking)).toStrictEqual({
			ok: false,
			error: {
				kind: "not-a-binding",
				transition: emptyExpr.id,
				problems: ["emptyExpr: consuming transition binding takes no tokens"],
			},
		});
		expect(enabledAutomaticElements(testNet, marking)).toStrictEqual([]);
		expect(enabledAutomaticElementsIndexed(indexMarking(testNet, marking))).toStrictEqual([]);

		// Even if a policy explicitly invents the zero-consuming binding, allocation refuses it.
		const forceEmpty: SelectionPolicy = () => [{ transition: emptyExpr.id, binding: {} }];
		expect(reserveStep(testNet, marking, forceEmpty)).toStrictEqual({ reserved: [], marking });
		const indexedEmpty = reserveStepIndexed(indexMarking(testNet, marking), forceEmpty);
		expect(indexedEmpty.reserved).toStrictEqual([]);
		expect(markingOfIndexed(indexedEmpty.indexed)).toStrictEqual(marking);
	});

	test("pure and indexed reservation steps agree with an independent output-free reference oracle on mixed plain and variant nets", () => {
		fc.assert(
			fc.property(
				netArbitrary,
				markingArbitrary,
				policyArbitrary,
				fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
				(testNet, start, policy, asHandler) => {
					const outputFreeNet: Net = {
						places: testNet.places,
						transitions: testNet.transitions.map((transition, index) =>
							withThrowingOutputs(transition, asHandler[index] === true),
						),
					};

					const pure = reserveStep(outputFreeNet, start, policy);
					const indexed = reserveStepIndexed(indexMarking(outputFreeNet, start), policy);

					const model: Model = {
						tokens: new Map(places.map((place) => [place.id, [...ownTokens(start, place.id)]])),
					};
					const expected = oracleReserve(model, outputFreeNet, policy);

					expect(JSON.stringify(pure.reserved)).toBe(JSON.stringify(expected));
					expect(JSON.stringify(indexed.reserved)).toBe(JSON.stringify(expected));
					expect(canonical(markingOfIndexed(indexed.indexed))).toBe(canonical(pure.marking));
					for (const place of places) {
						expect(canonical(ownTokens(pure.marking, place.id))).toBe(
							canonical(model.tokens.get(place.id) ?? []),
						);
					}
				},
			),
			{ numRuns: 50 },
		);
	});

	test("pure and indexed engines share conflict resolution between plain transitions and variant transitions", () => {
		const takePlain: PlainTransition<"x"> = {
			id: transitionId("takePlain"),
			variables: { x: number },
			guard: () => true,
			inputs: [{ place: work, variables: ["x"] }],
			outputs: [{ place: audit, expression: ({ x }) => [x] }],
		};
		const sharedNet: Net = { places: [work, done, audit], transitions: [takePlain, review] };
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
	});

	test("netProblems validates transitions, isolation, duplicate ids, variant arcs, domains, variables, and joinKeys", () => {
		expect(netProblems(net)).toStrictEqual([]);

		// Same id as a place is allowed because place and transition namespaces are separate,
		// and a variant without an explicit finite domain has no domain problems.
		const sameNameHandler: HandlerTransition<"x"> = {
			...review,
			id: transitionId("work"),
			variants: { open: { value: number, outputs: [] } },
		};
		expect(netProblems({ places: [work, done, audit], transitions: [sameNameHandler] })).toStrictEqual([]);

		const isolatedPlain: PlainTransition<never> = {
			id: transitionId("isolatedPlain"),
			variables: {},
			guard: () => true,
			inputs: [],
			outputs: [],
		};
		const isolatedHandler: HandlerTransition<never> = {
			id: transitionId("isolatedHandler"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: { empty: { value: unit, outputs: [] } },
		};
		expect(netProblems({ places: [work], transitions: [isolatedPlain, isolatedHandler] })).toStrictEqual([
			"isolatedPlain: transition has neither consuming inputs nor outputs",
			"isolatedHandler: transition has neither consuming inputs nor outputs",
		]);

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
				transitions: [finish, duplicate, badHandler, emptyVariants],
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

function withThrowingOutputs(transition: Transition, makeHandler: boolean): Transition {
	const outputs = transition.variants === undefined ? transition.outputs : [];
	const throwingOutputs = outputs.map((arc) => ({
		place: arc.place,
		expression: (): readonly Token[] => {
			throw new Error("output evaluated during reservation");
		},
	}));
	const base = {
		id: transition.id,
		variables: transition.variables,
		guard: transition.guard,
		inputs: transition.inputs,
		...(transition.joinKeys === undefined ? {} : { joinKeys: transition.joinKeys }),
	};
	if (makeHandler) {
		return { ...base, variants: { ok: { value: unit, domain: [null], outputs: throwingOutputs } } };
	}
	return { ...base, outputs: throwingOutputs };
}

type OracleReserved = {
	readonly transition: Transition["id"];
	readonly binding: Binding;
	readonly inputs: readonly ArcMovement[];
};

function oracleReserve(model: Model, testNet: Net, policy: SelectionPolicy): readonly OracleReserved[] {
	const eligible = testNet.transitions
		.filter((transition) => transition.inputs.length > 0)
		.flatMap((transition) =>
			oracleEnabled(model.tokens, transition).map((binding) => ({ transition: transition.id, binding })),
		);
	const chosen: OracleReserved[] = [];
	for (const candidate of policy(eligible)) {
		const transition = testNet.transitions.find((each) => each.id === candidate.transition);
		if (transition === undefined || transition.inputs.length === 0) {
			throw new Error(`invalid candidate ${candidate.transition}`);
		}
		if (modelEnables(model.tokens, transition, candidate.binding)) {
			const inputs = oracleTakePerArc(model, transition, candidate.binding);
			chosen.push({ transition: candidate.transition, binding: candidate.binding, inputs });
		}
	}
	return chosen;
}

function oracleEnabled(tokens: ReadonlyMap<PlaceId, readonly Token[]>, transition: Transition): readonly Binding[] {
	const partials = Object.keys(transition.variables).reduce<readonly Binding[]>(
		(acc, variable) => {
			const values = oracleCandidates(tokens, transition, variable);
			return acc.flatMap((partial) => values.map((token) => ({ ...partial, [variable]: token })));
		},
		[{}],
	);
	return partials.filter((binding) => modelEnables(tokens, transition, binding));
}

function oracleCandidates(
	tokens: ReadonlyMap<PlaceId, readonly Token[]>,
	transition: Transition,
	variable: string,
): readonly Token[] {
	const seen = new Set<string>();
	const values: Token[] = [];
	const matchingArcs = transition.inputs.filter((arc) => arc.variables?.includes(variable) === true);
	for (const arc of matchingArcs) {
		collectUnique(tokens.get(arc.place.id) ?? [], seen, values);
	}
	return values;
}

function collectUnique(list: readonly Token[], seen: Set<string>, out: Token[]): void {
	for (const token of list) {
		const key = canonical(token);
		if (!seen.has(key)) {
			seen.add(key);
			out.push(token);
		}
	}
}

function oracleTakePerArc(model: Model, transition: Transition, binding: Binding): readonly ArcMovement[] {
	const inputs: ArcMovement[] = [];
	for (const [index, arc] of transition.inputs.entries()) {
		const wanted =
			arc.variables !== undefined ? arc.variables.map((name) => binding[name] ?? null) : arc.expression(binding);
		if (wanted.length === 0) continue;
		const taken = takeFifo(model, arc.place.id, wanted);
		inputs.push({ arcId: inputArcId(transition.id, index), place: arc.place.id, tokens: taken });
	}
	return inputs;
}

function takeFifo(model: Model, place: PlaceId, wanted: readonly Token[]): readonly Token[] {
	const left = [...(model.tokens.get(place) ?? [])];
	const taken: Token[] = [];
	for (const token of wanted) {
		const found = left.findIndex((candidate) => canonical(candidate) === canonical(token));
		const [removed] = left.splice(found, 1);
		if (removed !== undefined) taken.push(removed);
	}
	model.tokens.set(place, left);
	return taken;
}
