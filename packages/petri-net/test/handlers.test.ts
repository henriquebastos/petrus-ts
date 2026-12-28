import fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import type {
	ArcMovement,
	TestEvidence,
	InputArc,
	Binding,
	BindingElement,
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
	matchesReadBinding,
	asInputTransition,
	bindingProblems,
	inputMovements,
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
	testArcId,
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
import { modelAllocation, modelBindings, modelGive, ownTokens } from "./model-property.ts";

class Hidden<T> extends Array<T> {
	override [Symbol.iterator](): ArrayIterator<T> {
		return [].values();
	}
}
function hidden<T>(...items: T[]): readonly T[] {
	const list = new Hidden<T>();
	list.push(...items);
	return Object.freeze(list);
}

const number: ColourSet = { name: "Number", contains: (token) => typeof token === "number" };
const text: ColourSet = { name: "Text", contains: (token) => typeof token === "string" };
const unit: ColourSet = { name: "Unit", contains: (token) => token === null };

const work: Place = { id: placeId("work"), colourSet: number };
const done: Place = { id: placeId("done"), colourSet: text };
const audit: Place = { id: placeId("audit"), colourSet: number };

const signTest: PlainTransition<"x"> = {
	id: transitionId("route"),
	variables: { x: number },
	guard: () => true,
	inputs: [{ place: work, variables: ["x"] }],
	inhibitors: [{ place: audit, expression: ({ x }) => [Object.is(x, -0) ? 1 : 2] }],
	outputs: [{ place: done, expression: ({ x }) => [Object.is(x, -0) ? "wrong" : "zero"] }],
};

test.each([1, 2])("direct and enumerated bindings test the same zero with blocker %i", (blocker) => {
	const marking = { work: [-0], audit: [blocker] };
	const binding = { x: -0 };
	const allowed = blocker === 1;
	expect(enabledBindings(signTest, marking)).toStrictEqual(allowed ? [{ x: 0 }] : []);
	expect(fire(signTest, binding, marking).ok).toBe(allowed);
	expect(reserveTransition(signTest, binding, marking).ok).toBe(allowed);
});

test("explicit bindings normalize zero once before guards, tests and outputs", () => {
	let reads = 0;
	const binding = {
		get x() {
			reads++;
			return -0;
		},
	};
	const guarded: PlainTransition<"x"> = { ...signTest, guard: ({ x }) => Object.is(x, 0) };
	expect(bindingProblems(guarded, binding)).toStrictEqual([]);
	expect(inputMovements(guarded, binding)).toMatchObject([{ tokens: [0] }]);
	expect(fire(guarded, binding, { [work.id]: [-0] })).toStrictEqual({ ok: true, value: { done: ["zero"] } });
	expect(reserveTransition(guarded, binding, { [work.id]: [-0] })).toMatchObject({
		ok: true,
		value: { inputs: [{ tokens: [-0] }], tests: [{ tokens: [2] }] },
	});
	const outcome = { ok: true, value: { outputs: [{ tokens: ["zero"] }] } };
	const net = { places: [work, audit, done], transitions: [guarded] };
	expect(completeTransition(guarded, binding, DEFAULT_RESULT, {})).toMatchObject(outcome);
	expect(completeTransitionIndexed(guarded, binding, DEFAULT_RESULT, indexMarking(net, {}))).toMatchObject(outcome);
	expect(reads).toBe(6);
});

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
	test("classifies sources by absence of incoming arcs and distinguishes explicit variants", () => {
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
		expect(Object.hasOwn(projected, "reads")).toBe(false);
		expect(Object.hasOwn(projected, "inhibitors")).toBe(false);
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
				tests: [],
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

	test("reads and inhibitors require a consuming input even when a transition has outputs", () => {
		const checks = [{ place: work, expression: () => [2] }];
		for (const transition of [plainSource, ingest]) {
			expect(isSourceTransition({ ...transition, reads: [], inhibitors: [] })).toBe(true);
			for (const tests of [{ reads: checks }, { inhibitors: checks }, { reads: checks, inhibitors: checks }]) {
				const invalid = { ...transition, ...tests };
				expect(netProblems({ ...net, transitions: [invalid] })).toStrictEqual([
					invalid.id + ": read and inhibitor arcs require a consuming input",
				]);
				expect(isSourceTransition(invalid)).toBe(false);
				expect(() => fireSource(invalid, {}, DEFAULT_RESULT, {})).toThrow("not a source transition");
				const indexed = indexMarking(net, {});
				expect(() => fireSourceIndexed(invalid, {}, DEFAULT_RESULT, indexed)).toThrow("not a source transition");
				expect(markingOfIndexed(indexed)).toStrictEqual({});
			}
		}
	});

	test.each(["inputs", "reads"])(
		"the indexed entries of %s supply bindings even with a different iterator",
		(field) => {
			const permit = { id: placeId("permit"), colourSet: number };
			const variable = { place: field === "inputs" ? work : permit, variables: ["x"] };
			const arcs = Object.freeze(
				Object.defineProperty([variable], Symbol.iterator, {
					value: () => [{ place: audit, variables: ["x"] }].values(),
				}),
			);
			const issue: PlainTransition = {
				id: transitionId("issue"),
				guard: () => true,
				variables: { x: number },
				inputs: field === "inputs" ? arcs : [{ place: work, expression: () => [1] }],
				reads: field === "reads" ? arcs : [],
				outputs: [{ place: audit, expression: () => [1] }],
			};
			const net = { places: [work, permit, audit], transitions: [issue] };
			const start = { work: [1], permit: [1] };
			expect(netProblems(net)).toStrictEqual([]);
			expect(reserveTransition(issue, { x: 1 }, start).ok).toBe(true);
			expect(enabledBindings(issue, start)).toStrictEqual([{ x: 1 }]);
			expect(
				modelBindings(
					new Map([
						[work.id, [1]],
						[permit.id, [1]],
					]),
					issue,
				),
			).toStrictEqual([{ x: 1 }]);
			const pure = reserveStep(net, start, definitionOrder);
			expect(pure.reserved).toHaveLength(1);
			expect(reserveStepIndexed(indexMarking(net, start), definitionOrder).reserved).toStrictEqual(pure.reserved);
		},
	);

	test.each(["variables", "reads", "inhibitors", "outputs", "transitions", "tokens"])(
		"an array subclass cannot hide %s from a firing",
		(field) => {
			const items = <T>(name: string, item: T): readonly T[] => (field === name ? hidden(item) : [item]);
			const issue: PlainTransition = {
				id: transitionId("issue"),
				variables: { x: number },
				guard: () => true,
				inputs: [
					{ place: work, variables: items("variables", "x") },
					{ place: work, expression: () => items("tokens", 2) },
				],
				reads: items("reads", { place: done, expression: () => items("tokens", "ok") }),
				inhibitors: items("inhibitors", { place: audit, expression: () => [1] }),
				outputs: items("outputs", { place: audit, expression: () => items("tokens", 1) }),
			};
			const net = { places: [work, done, audit], transitions: items("transitions", issue) };
			const start = { work: [1, 2], done: ["ok"] };
			const model: Model = { tokens: new Map([[work.id, [1, 2]]]) };
			expect(modelBindings(model.tokens, issue)).toStrictEqual([]);
			modelGive(model, issue, { x: 1 });
			expect(model.tokens.get(audit.id)).toStrictEqual([1]);
			expect(reserveTransition(issue, { x: 1 }, { [work.id]: [1, 2] }).ok).toBe(false);
			expect(reserveTransition(issue, { x: 1 }, { ...start, [audit.id]: [1] }).ok).toBe(false);
			const step = reserveStep(net, start, definitionOrder);
			expect(step.reserved[0]?.tests).toHaveLength(2);
			model.tokens.delete(audit.id);
			model.tokens.set(done.id, ["ok"]);
			expect(oracleReserve(model, net, definitionOrder)).toStrictEqual(step.reserved);
			expect(model.tokens.get(work.id)).toStrictEqual([]);
			expect(reserveStepIndexed(indexMarking(net, start), definitionOrder).reserved).toStrictEqual(step.reserved);
			const synchronous = stepIndexed(indexMarking(net, start), definitionOrder);
			expect(markingOfIndexed(synchronous.indexed)).toStrictEqual({ done: ["ok"], audit: [1] });
		},
	);

	test("a variable list that freezes on construction supplies a read and matches its evidence", () => {
		class Names extends Array<string> {
			constructor(name: string) {
				super(name);
				Object.freeze(this);
			}
		}
		const names = new Names("x");
		const send = {
			...finish,
			variables: { x: number, msg: text },
			guard: () => true,
			reads: [{ place: work, variables: names }],
			outputs: [],
		};
		expect(matchesReadBinding(names, { x: 1 }, [1])).toBe(true);
		expect(netProblems({ places: [done, work, audit], transitions: [send] })).toStrictEqual([]);
	});

	test("all four step APIs accept a policy result that freezes itself during construction", () => {
		class Selection extends Array<BindingElement> {
			constructor(...items: BindingElement[]) {
				super(...items);
				Object.freeze(this);
			}
		}
		const fixed: SelectionPolicy = (enabled) => new Selection(...enabled);
		const jobs = { places: [done], transitions: [finish] };
		const initial = { done: ["go"] };
		const fired = fireStep(jobs, initial, definitionOrder);
		expect(fired.fired).toHaveLength(1);
		expect(fireStep(jobs, initial, fixed)).toStrictEqual(fired);
		expect(stepIndexed(indexMarking(jobs, initial), fixed).fired).toStrictEqual(fired.fired);
		const reserved = reserveStep(jobs, initial, fixed);
		expect(reserved.marking).toStrictEqual({});
		expect(reserveStepIndexed(indexMarking(jobs, initial), fixed).reserved).toStrictEqual(reserved.reserved);
	});

	test("a variable read keeps the join method receiver when updating the index", () => {
		const joinKeys = Object.freeze({
			order(token: Token) {
				return tokenKey(token);
			},
			permit(token: Token) {
				return this.order(token);
			},
		});
		const issue: PlainTransition<"order" | "permit"> = {
			id: transitionId("issue"),
			variables: { order: number, permit: number },
			guard: ({ order, permit }) => order === permit,
			joinKeys,
			inputs: [{ place: work, variables: ["order"] }],
			reads: [{ place: audit, variables: ["permit"] }],
			outputs: [],
		};
		const jobs = { places: [work, audit], transitions: [issue] };
		const initial = { work: [7], audit: [7] };
		const pure = reserveStep(jobs, initial, definitionOrder);
		expect(pure.reserved).toHaveLength(1);
		expect(reserveStepIndexed(indexMarking(jobs, initial), definitionOrder).reserved).toStrictEqual(pure.reserved);
	});

	test("variable reads match own binding values in order, including repetitions", () => {
		const variables = ["order", "ready", "order"];
		const order = { id: 1, version: 2 };
		const binding = { order, ready: null };
		const tokens = [{ version: 2, id: 1 }, null, order];
		expect(matchesReadBinding(variables, binding, tokens)).toBe(true);
		expect(matchesReadBinding(variables, binding, [order, null])).toBe(false);
		expect(matchesReadBinding(variables, binding, [...tokens, null])).toBe(false);
		expect(matchesReadBinding(variables, binding, [order, order, null])).toBe(false);
		expect(matchesReadBinding(["order"], {}, [null])).toBe(false);
		expect(matchesReadBinding(["__proto__"], {}, [{}])).toBe(false);
		expect(matchesReadBinding(["ready"], binding, [false])).toBe(false);
		expect(matchesReadBinding(["ready"], binding, [Infinity])).toBe(false);
		expect(matchesReadBinding(["ready"], { ready: () => null }, [null])).toBe(false);
		const sparse = [null];
		Reflect.deleteProperty(sparse, 0);
		expect(matchesReadBinding(["ready"], binding, sparse)).toBe(false);
	});

	test("a reservation binds a read and records the absent values without consuming them", () => {
		const send: PlainTransition<"x"> = {
			...plainSource,
			id: transitionId("set:%"),
			variables: review.variables,
			inputs: [{ place: done, expression: () => ["go"] }],
			reads: review.inputs,
			inhibitors: [{ place: audit, expression: ({ x }) => [x, 9] }],
			outputs: [{ place: audit, expression: ({ x }) => [x] }],
		};
		const before = { work: [2], done: ["go"] };
		const binding = { x: 2 };
		expect(reserveTransition(send, binding, before)).toMatchObject({
			ok: true,
			value: {
				marking: { work: [2] },
				tests: [
					{ kind: "read", place: "work", arcId: "read:set%3A%25:0", tokens: [2] },
					{ kind: "inhibitor", place: "audit", arcId: "inhibitor:set%3A%25:0", tokens: [2, 9] },
				],
			},
		});
		for (const marking of [{ done: ["go"] }, { ...before, audit: [9] }])
			expect(reserveTransition(send, binding, marking)).toMatchObject({ ok: false, error: { kind: "not-enabled" } });
	});

	test("a reservation records each test once and completion never repeats it", () => {
		const read = vi.fn(() => [3, 3]);
		const handler = {
			...review,
			reads: [
				{ place: audit, expression: () => [] },
				{ place: audit, expression: read },
			],
			inhibitors: [{ place: done, expression: () => ["held"] }],
		};
		const marking = { work: [2], audit: [3, 3] };
		const tests = [
			{ kind: "read", arcId: "read:review:0", place: "audit", tokens: [] },
			{ kind: "read", arcId: "read:review:1", place: "audit", tokens: [3, 3] },
			{ kind: "inhibitor", arcId: "inhibitor:review:0", place: "done", tokens: ["held"] },
		];
		const net = { places: [work, audit, done], transitions: [handler] };
		expect(reserveTransition(handler, { x: 2 }, marking)).toMatchObject({ ok: true, value: { tests } });
		expect(reserveStep(net, marking, definitionOrder).reserved[0]?.tests).toStrictEqual(tests);
		expect(reserveStepIndexed(indexMarking(net, marking), definitionOrder).reserved[0]?.tests).toStrictEqual(tests);
		const later = { done: ["held"] };
		expect(enabledBindings(asInputTransition(handler), { ...marking, ...later })).toStrictEqual([]);
		expect(completeTransition(handler, { x: 2 }, { variant: "drop", value: null }, later)).toStrictEqual({
			ok: true,
			value: { marking: later, outputs: [] },
		});
		expect(read).toHaveBeenCalledTimes(4);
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
					tests: [],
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
			"bad: variable unused is on no variable input or read arc",
			"bad: variable x has colour set Text, place work has Number",
			"bad: variable missing on work is not declared",
			"bad: joinKeys variable ghost is not declared",
		]);
	});
});

function outputPlaces(transition: Transition): readonly Place[] {
	return transition.outputs?.map((arc) => arc.place) ?? [];
}

function withThrowingOutputs(transition: Transition, makeHandler: boolean): Transition {
	const throwingOutputs = outputPlaces(transition).map((place) => ({
		place,
		expression: (): readonly Token[] => {
			throw new Error("output evaluated during reservation");
		},
	}));
	const base = {
		id: transition.id,
		variables: transition.variables,
		guard: transition.guard,
		inputs: transition.inputs,
		reads: transition.reads ?? [],
		inhibitors: transition.inhibitors ?? [],
		joinKeys: transition.joinKeys ?? {},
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
	readonly tests: readonly TestEvidence[];
};

function oracleReserve(model: Model, testNet: Net, policy: SelectionPolicy): readonly OracleReserved[] {
	return modelAllocation(model.tokens, testNet, policy, "reserve").map(({ candidate, transition }) => ({
		transition: candidate.transition,
		binding: candidate.binding,
		inputs: oracleTakePerArc(model, transition, candidate.binding),
		tests: oracleTests(transition, candidate.binding),
	}));
}

function oracleTests(transition: Transition, binding: Binding): readonly TestEvidence[] {
	function evidence(kind: TestEvidence["kind"], arcs: readonly InputArc[]): TestEvidence[] {
		return Array.from(arcs.values(), (arc, index) => ({
			arcId: testArcId(transition.id, kind, index),
			kind,
			place: arc.place.id,
			tokens: expectedTokens(arc, binding),
		}));
	}
	return [...evidence("read", transition.reads ?? []), ...evidence("inhibitor", transition.inhibitors ?? [])];
}

function expectedTokens(arc: InputArc, binding: Binding): readonly Token[] {
	return arc.variables !== undefined
		? Array.from(arc.variables.values(), (name) => binding[name] ?? null)
		: [...arc.expression(binding).values()];
}

function oracleTakePerArc(model: Model, transition: Transition, binding: Binding): readonly ArcMovement[] {
	const inputs: ArcMovement[] = [];
	for (const [index, arc] of transition.inputs.entries()) {
		const wanted = expectedTokens(arc, binding);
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
