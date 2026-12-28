import { fc, test } from "@fast-check/vitest";
import { assert, describe, expect } from "vitest";
import type { Binding, ColourSet, Marking, Net, Place, PlainTransition, Transition } from "@petrus/petri-net";
import { DEFAULT_VARIANT, netProblems, placeId, transitionId, variantsOf } from "@petrus/petri-net";
import type { BoundaryIncidence, BoundaryInvariant, BoundaryStateSpace, NetAnalyzer } from "../src/index.ts";
import {
	boundednessAnalyzer,
	boundedness,
	exploreStateSpace,
	checkPlaceInvariant,
	createAnalysisContext,
	deadlockFreedomAnalyzer,
	defaultAnalyzers,
	isFinalMarking,
	minimalSemiflowsAnalyzer,
	noDeadTransitionsAnalyzer,
	placeInvariantsAnalyzer,
	runAnalyzers,
} from "../src/index.ts";
import {
	boundaryIncidenceOf,
	modelReachable,
	plainTransition,
	ptNetArbitrary,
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
const enterId = transitionId("enter");
const leaveId = transitionId("leave");

function shadowBind({ expression }: { readonly expression: object }): void {
	Object.defineProperty(expression, "bind", { value: () => expression });
}

function badgeOutput(badge: Place, mode: string): { place: Place; expression(): null[] } {
	const table = new WeakMap<object, null[]>();
	const lookup = (receiver: object): null[] => table.get(receiver) ?? [];
	const output = {
		place: badge,
		expression(): null[] {
			if (mode === "sealed") return Object.isSealed(this) ? [null] : [];
			if (mode === "lookup") return lookup(this);
			return this === output ? [null] : [];
		},
	};
	table.set(output, [null]);
	if (mode === "lookup") shadowBind(output);
	if (mode === "sealed") Object.seal(output);
	if (mode === "frozen") Object.freeze(output);
	return output;
}

function makeLockNet(onGuard?: () => void): Net {
	const enter: PlainTransition<"p" | "l"> = {
		id: enterId,
		variables: { p: processColour, l: lockColour },
		guard: () => {
			onGuard?.();
			return true;
		},
		inputs: [
			{ place: waiting, variables: ["p"] },
			{ place: mutex, variables: ["l"] },
		],
		outputs: [{ place: inside, expression: ({ p }) => [p] }],
	};
	const leave: PlainTransition<"p"> = {
		id: leaveId,
		variables: { p: processColour },
		guard: () => true,
		inputs: [{ place: inside, variables: ["p"] }],
		outputs: [
			{ place: finished, expression: ({ p }) => [p] },
			{ place: mutex, expression: () => ["lock"] },
		],
	};
	return { places: [waiting, mutex, inside, finished], transitions: [enter, leave] };
}

const lockInitial: Marking = { [waiting.id]: ["p1", "p2"], [mutex.id]: ["lock"] };

const lockIncidence: BoundaryIncidence = {
	places: [waiting.id, mutex.id, inside.id, finished.id],
	changes: new Map(),
	handlerChanges: new Map([
		[
			enterId,
			{
				inputs: new Map([
					[waiting.id, -1],
					[mutex.id, -1],
				]),
				variants: new Map([[DEFAULT_VARIANT, new Map([[inside.id, 1]])]]),
			},
		],
		[
			leaveId,
			{
				inputs: new Map([[inside.id, -1]]),
				variants: new Map([
					[
						DEFAULT_VARIANT,
						new Map([
							[finished.id, 1],
							[mutex.id, 1],
						]),
					],
				]),
			},
		],
	]),
};

const lockInvariant: BoundaryInvariant = {
	weights: { [mutex.id]: 1, [inside.id]: 1 },
	handlerWeights: { [enterId]: 1, [leaveId]: 1 },
	constant: 1,
};

describe("composable analysis context and pipeline", () => {
	test("uses defaults when optional fields are omitted and keeps maxStates validation lazy", () => {
		let guardCalls = 0;
		const net = makeLockNet(() => {
			guardCalls += 1;
		});
		const context = createAnalysisContext({ net, initial: lockInitial });
		expect(context.maxStates).toBe(10_000);
		expect(context.maxSemiflowRows).toBe(1000);
		expect(context.incidence).toBeUndefined();
		expect(context.finals).toBeUndefined();
		expect(context.invariants).toStrictEqual([]);
		expect(guardCalls).toBe(0);

		const lazyInvalid = createAnalysisContext({ net, initial: lockInitial, incidence: lockIncidence, maxStates: 0 });
		expect(minimalSemiflowsAnalyzer.analyze(lazyInvalid).status).toBe("proved");
		expect(() => lazyInvalid.stateSpace()).toThrow(new RangeError("maxStates must be a positive integer, not 0"));
	});

	test("snapshots all mutable inputs so caller mutations cannot invalidate cached proofs", () => {
		const a = unitPlace("a");
		const b = unitPlace("b");
		const splitId = transitionId("split");
		const net: Net = {
			places: [a, b],
			transitions: [plainTransition("split", [[a, 1]], [[b, 2]])],
		};
		const initialTokens: null[] = [null];
		const initial: Record<string, null[]> = { [a.id]: initialTokens };
		const inputsDelta = new Map([[a.id, -1]]);
		const outputsDelta = new Map([[b.id, 2]]);
		const handlerChanges = new Map([
			[splitId, { inputs: inputsDelta, variants: new Map([[DEFAULT_VARIANT, outputsDelta]]) }],
		]);
		const placesList = [a.id, b.id];
		const incidence: BoundaryIncidence = { places: placesList, changes: new Map(), handlerChanges };
		const finalAlt = [b.id];
		const finals = [finalAlt];
		const invWeights: Record<string, number> = { [a.id]: 2, [b.id]: 1 };
		const invHandlerWeights: Record<string, number> = { [splitId]: 2 };
		const invariants = [{ weights: invWeights, handlerWeights: invHandlerWeights, constant: 2 }];

		const context = createAnalysisContext({ net, initial, incidence, finals, invariants, maxStates: 20 });

		initialTokens.push(null);
		placesList.push(placeId("ghost"));
		inputsDelta.set(a.id, 99);
		outputsDelta.set(b.id, 99);
		handlerChanges.clear();
		finalAlt.push(a.id);
		finals.pop();
		invWeights[a.id] = 0;
		invHandlerWeights[splitId] = 0;
		invariants.pop();

		expect(context.initial).toStrictEqual({ [a.id]: [null] });
		expect(context.finals).toStrictEqual([[b.id]]);
		expect(deadlockFreedomAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(placeInvariantsAnalyzer.analyze(context)).toStrictEqual([{ status: "proved", method: "structural" }]);
		expect(minimalSemiflowsAnalyzer.analyze(context)).toStrictEqual({
			status: "proved",
			semiflows: [
				{
					places: new Map([
						[a.id, 2n],
						[b.id, 1n],
					]),
					handlers: new Map([[splitId, 2n]]),
				},
			],
		});
	});

	test("snapshots place weights without adding handler weights to a place-only invariant", () => {
		const weights = { [waiting.id]: 1 };
		const context = createAnalysisContext({
			net: makeLockNet(),
			initial: lockInitial,
			invariants: [{ weights, constant: 2 }],
		});
		weights[waiting.id] = 0;
		expect(context.invariants).toStrictEqual([{ weights: { [waiting.id]: 1 }, constant: 2 }]);
		expect(placeInvariantsAnalyzer.analyze(context)).toMatchObject([{ status: "refuted", sum: 1n, expected: 2n }]);
	});

	test("a two-phase path cannot repeat if its result blocks the next reservation", () => {
		const job = unitPlace("job");
		const badge = unitPlace("badge");
		const issue = {
			...plainTransition(
				"issue",
				[[job, 1]],
				[
					[job, 1],
					[badge, 1],
				],
			),
			inhibitors: [
				{
					place: badge,
					expression: () => Object.defineProperty([null], Symbol.iterator, { value: () => [][Symbol.iterator]() }),
				},
			],
		};
		const clear = plainTransition("clear", [[badge, 1]], []);
		const net = { places: [job, badge], transitions: [issue, clear] };
		const context = createAnalysisContext({ net, initial: { [job.id]: [null] }, maxStates: 3 });
		expect(boundednessAnalyzer.analyze(context)).toStrictEqual({
			status: "unknown",
			reason:
				"the search stopped at its limit of 3 states before it found every reachable marking. The inhibitor arc from (badge) to [issue] prevents a sequence that adds tokens from repeating",
		});
	});

	test.each(["plain", "handler"])("a %s snapshot tests reads and inhibitors only at reservation", (kind) => {
		const names = ["p"];
		const reads = [{ place: waiting, variables: names }];
		const inhibitors = [{ place: finished, expression: ({ p }: Binding) => [p ?? null] }];
		const base = {
			id: enterId,
			variables: { p: processColour },
			guard: () => true,
			inputs: [{ place: mutex, expression: () => ["lock"] }],
			reads,
			inhibitors,
		};
		const outputs = [{ place: finished, expression: ({ p }: Binding) => [p ?? null] }];
		const transition: Transition =
			kind === "plain"
				? { ...base, outputs }
				: { ...base, variants: { done: { value: lockColour, domain: ["lock"], outputs } } };
		const net = { places: [mutex, waiting, finished], transitions: [transition] };
		const initial = { waiting: ["p1", "p2"], finished: ["p1"], mutex: ["lock"] };
		const ctx = createAnalysisContext({ net, initial });
		names.pop();
		reads.pop();
		inhibitors.pop();
		const space = ctx.stateSpace();
		expectTestPlaces(space);
		expect(space.inFlight).toStrictEqual([[], [{ transition: enterId, binding: { p: "p2" } }], []]);
		expect(space.markings[2]).toStrictEqual({ waiting: ["p1", "p2"], finished: ["p1", "p2"] });
	});

	test.each(
		["plain", "handler"].flatMap((kind) =>
			["frozen", "sealed", "identity", "lookup"].map((mode) => ({ kind, mode })),
		),
	)("a $kind proof keeps the $mode output receiver", ({ kind, mode }) => {
		const job = unitPlace("job");
		const badge = unitPlace("badge");

		const output = badgeOutput(badge, mode);
		expect(output.expression()).toEqual([null]);

		const base = {
			id: transitionId("issue"),
			variables: {},
			guard: () => true,
			inputs: [{ place: job, expression: () => [null] }],
		};
		const outputs = [...base.inputs, output];
		const issue: Transition =
			kind === "plain"
				? { ...base, outputs }
				: { ...base, variants: { done: { value: job.colourSet, domain: [null], outputs } } };
		const net = { places: [job, badge], transitions: [issue] };
		const ctx = createAnalysisContext({ net, initial: unitMarking([[job, 1]]), maxStates: 3 });
		const [snapshot] = ctx.net.transitions;
		assert.isDefined(snapshot);
		expect(ctx.net.places[1]).not.toBe(badge);
		expect(variantsOf(snapshot).done?.outputs[1]?.place).toBe(ctx.net.places[1]);
		expect(checkPlaceInvariant(ctx, { weights: { [badge.id]: 1 }, constant: 0 }).status).toBe("refuted");
		expect(boundednessAnalyzer.analyze(ctx)).toMatchObject({
			status: "refuted",
			target: { kind: "place", place: badge.id },
		});
	});

	test("an iterator cannot invent a binding absent from the indexed read arcs", () => {
		const permit = unitPlace("permit");
		const job = unitPlace("job");
		const reads = Object.freeze(
			Object.defineProperty([{ place: permit, expression: () => [null] }], Symbol.iterator, {
				value: () => [{ place: permit, variables: ["x"] }].values(),
			}),
		);
		const issue: PlainTransition = {
			id: transitionId("issue"),
			variables: { x: permit.colourSet },
			guard: () => true,
			inputs: [{ place: job, expression: () => [null] }],
			reads,
			outputs: [],
		};
		const net = { places: [permit, job], transitions: [issue] };
		const initial = unitMarking([
			[job, 1],
			[permit, 1],
		]);
		const ctx = createAnalysisContext({ net, initial });
		expect(netProblems(net)).toStrictEqual(["issue: variable x is on no variable input or read arc"]);
		expect(netProblems(ctx.net)).toStrictEqual(netProblems(net));
	});

	test("an array subclass cannot hide an unbounded transition from either search", () => {
		class Hidden extends Array<PlainTransition> {
			override [Symbol.iterator](): ArrayIterator<PlainTransition> {
				return [].values();
			}
		}
		const job = unitPlace("job");
		const badge = unitPlace("badge");
		const arc = { place: job, expression: () => [null] };
		const issue: PlainTransition = {
			id: transitionId("issue"),
			variables: {},
			guard: () => true,
			inputs: [arc],
			outputs: [arc, { ...arc, place: badge }],
		};
		const net = { places: [job, badge], transitions: Object.freeze(new Hidden(issue)) };
		const initial = unitMarking([[job, 1]]);
		expect(boundedness(exploreStateSpace(net, initial, { maxStates: 4 })).status).toBe("refuted");
		expect(boundednessAnalyzer.analyze(createAnalysisContext({ net, initial, maxStates: 4 })).status).toBe("refuted");
	});

	test("copying read and inhibitor declarations does not invoke their array constructor", () => {
		class FrozenList<T> extends Array<T> {
			constructor(arc: T) {
				super(arc);
				Object.freeze(this);
			}
		}
		const job = unitPlace("job");
		const hold = unitPlace("hold");
		const arc = { place: job, expression: () => [null] };
		const issue = {
			id: transitionId("issue"),
			variables: {},
			guard: () => true,
			inputs: [arc],
			reads: new FrozenList(arc),
			inhibitors: new FrozenList({ ...arc, place: hold }),
			outputs: [],
		};
		const net = { places: [job, hold], transitions: [issue] };
		const context = createAnalysisContext({ net, initial: unitMarking([[job, 2]]) });
		expect(noDeadTransitionsAnalyzer.analyze(context).status).toBe("proved");
	});

	test("a custom iterator cannot increase the number of permits a read requires", () => {
		const permit = unitPlace("permit");
		const job = unitPlace("job");
		const badge = unitPlace("badge");
		const names: "x"[] = ["x"];
		Object.defineProperty(names, Symbol.iterator, { value: () => ["x", "x"][Symbol.iterator]() });
		const issue: PlainTransition<"x"> = {
			id: transitionId("issue"),
			variables: { x: permit.colourSet },
			guard: () => true,
			inputs: [{ place: job, expression: () => [null] }],
			reads: Object.freeze(
				Object.defineProperty([{ place: permit, variables: Object.freeze(names) }], Symbol.iterator, {
					value: () => [].values(),
				}),
			),
			outputs: [
				{ place: job, expression: () => [null] },
				{ place: badge, expression: () => [null] },
			],
		};
		const net = { places: [permit, job, badge], transitions: [issue] };
		const initial = unitMarking([
			[job, 1],
			[permit, 1],
		]);
		const ctx = createAnalysisContext({ net, initial, maxStates: 4 });
		expect(boundedness(exploreStateSpace(net, initial, { maxStates: 4 })).status).toBe("refuted");
		expect(boundednessAnalyzer.analyze(ctx)).toMatchObject({
			status: "refuted",
			target: { kind: "place", place: badge.id },
		});
	});

	test("input methods retain private fields", () => {
		const job = unitPlace("job");
		class Input {
			readonly place = job;
			readonly #token = null;
			expression(): readonly null[] {
				return [this.#token];
			}
		}
		const input = new Input();
		shadowBind(input);
		const finish = { ...plainTransition("finish", [], []), inputs: [input] };
		const net = { places: [job], transitions: [finish] };
		const ctx = createAnalysisContext({ net, initial: unitMarking([[job, 1]]) });
		expect(ctx.stateSpace().markings).toStrictEqual([{ job: [null] }, {}, {}]);
	});

	test.each([
		["plain", false],
		["handler", false],
		["plain", true],
		["handler", true],
	] as const)("a %s proof keeps the test receivers before and after exploration", (kind, foreign) => {
		const permit = { id: placeId("permit"), colourSet: processColour };
		const read = {
			place: waiting,
			expected: "p1",
			expression() {
				return this === read && Object.getPrototypeOf(this) === null && this.place === waiting
					? [this.expected]
					: ["p2"];
			},
		};
		const block = {
			place: finished,
			expected: "p2",
			expression() {
				return this === block && this.place === finished ? [this.expected] : ["p1"];
			},
		};
		if (foreign) {
			// A second Object prototype has the same shape but not the same identity.
			const otherPrototype = {};
			Object.setPrototypeOf(otherPrototype, null);
			Object.defineProperties(otherPrototype, Object.getOwnPropertyDescriptors(Object.prototype));
			Object.setPrototypeOf(block, otherPrototype);
		}
		Object.setPrototypeOf(read, null);
		shadowBind(read);
		shadowBind(block);
		Object.defineProperty(block, "expected", { enumerable: false });
		const base = {
			id: enterId,
			variables: {},
			guard: () => true,
			inputs: [{ place: permit, expression: () => ["p1"] }],
			reads: [read],
			inhibitors: [block],
		};
		const outputs = [
			{ place: permit, expression: () => ["p1"] },
			{ place: finished, expression: () => ["p2"] },
		];
		const issue: Transition =
			kind === "plain"
				? { ...base, outputs }
				: { ...base, variants: { done: { value: lockColour, domain: ["lock"], outputs } } };
		const clear: PlainTransition = { id: leaveId, variables: {}, guard: () => true, inputs: outputs, outputs: [] };
		const net = { places: [permit, waiting, finished], transitions: [issue, clear] };
		const initial = { permit: ["p1"], waiting: ["p1"] };
		const ctx = createAnalysisContext({ net, initial, maxStates: 3 });
		const full = createAnalysisContext({ net, initial });
		base.reads.pop();
		const verdict = boundednessAnalyzer.analyze(ctx);
		assert(verdict.status === "unknown");
		expect(verdict.reason).toContain("inhibitor arc from (finished)");
		base.inhibitors.pop();
		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual(verdict);
		expect(full.net.transitions[0]?.inhibitors).toHaveLength(1);
		expect(boundednessAnalyzer.analyze(full)).toMatchObject({
			status: "proved",
			bounds: { permit: 1, waiting: 1, finished: 1 },
		});
	});

	test("a reservation can complete after another firing invalidates both tests", () => {
		const release: PlainTransition<"p"> = {
			id: leaveId,
			variables: { p: processColour },
			guard: () => true,
			inputs: [{ place: waiting, variables: ["p"] }],
			outputs: [{ place: finished, expression: ({ p }) => [p] }],
		};
		const send: Transition<"p"> = {
			id: enterId,
			variables: release.variables,
			guard: () => true,
			inputs: [{ place: mutex, expression: () => ["lock"] }],
			reads: release.inputs,
			inhibitors: release.outputs,
			variants: {
				sent: { value: lockColour, domain: ["lock"], outputs: [{ place: inside, expression: ({ p }) => [p] }] },
			},
		};
		const space = createAnalysisContext({
			net: { places: [mutex, waiting, finished, inside], transitions: [send, release] },
			initial: { [waiting.id]: ["p1"], [mutex.id]: ["lock"] },
		}).stateSpace();
		const held = space.markings.findIndex((m, i) => m[finished.id]?.length === 1 && space.inFlight[i]?.length === 1);
		expect(held).toBeGreaterThanOrEqual(0);
		expect(space.markings[held]).toStrictEqual({ finished: ["p1"] });
		expect(space.successors[held]).toMatchObject([
			{ step: { kind: "complete", transition: enterId, binding: { p: "p1" }, variant: "sent" } },
		]);
	});

	test("snapshots net structure so caller mutations cannot corrupt two-phase proofs", () => {
		const boxColour: ColourSet = { name: "Box", contains: () => true };
		const p1: Place = { id: placeId("p1"), colourSet: boxColour };
		const p2: Place = { id: placeId("p2"), colourSet: boxColour };
		const inputVars = ["x"];
		const outputs = [{ place: p2, expression: ({ x }: Binding) => [x ?? null] }];
		const inputs = [{ place: p1, variables: inputVars }];
		const variables: Record<string, ColourSet> = { x: boxColour };
		const moveId = transitionId("move");
		const move: PlainTransition = { id: moveId, variables, guard: () => true, inputs, outputs };
		const places = [p1, p2];
		const transitions: Transition[] = [move];
		const token: Record<string, number> = { id: 1 };
		const start: Marking = { [p1.id]: [token] };
		const lazyCtx = createAnalysisContext({ net: { places, transitions }, initial: start, maxStates: 10 });

		token.id = 999;
		inputVars.push("y");
		outputs.pop();
		inputs.pop();
		delete variables.x;
		places.pop();
		transitions.pop();

		// Omitting [move] refutes at the reserved in-flight state; including [move] proves!
		expect(checkPlaceInvariant(lazyCtx, { weights: { [p1.id]: 1, [p2.id]: 1 }, constant: 1 }).status).toBe("refuted");
		expect(
			checkPlaceInvariant(lazyCtx, {
				weights: { [p1.id]: 1, [p2.id]: 1 },
				handlerWeights: { [moveId]: 1 },
				constant: 1,
			}),
		).toStrictEqual({ status: "proved", method: "state-space" });
		expect(lazyCtx.stateSpace().markings.at(-1)).toStrictEqual({ [p2.id]: [{ id: 1 }] });
	});

	test("preserves ColourSet identity and method `this` receivers on frozen colour sets, transitions, arcs and joinKeys", () => {
		const oneColour: ColourSet = Object.freeze({
			name: "One",
			allowed: 1,
			contains(this: { readonly allowed: number }, token: unknown): boolean {
				return token === this.allowed;
			},
		});
		const src: Place = { id: placeId("src"), colourSet: oneColour };
		const out: Place = { id: placeId("out"), colourSet: oneColour };
		const inputArc = {
			place: src,
			expected: 1,
			expression(this: { readonly expected: number }) {
				return [this.expected];
			},
		};
		const outputArc = {
			place: out,
			produced: 1,
			expression(this: { readonly produced: number }) {
				return [this.produced];
			},
		};
		const joinKeysWithReceiver: Partial<Record<"x", (value: unknown) => string>> & {
			readonly prefix?: string;
			readonly unused?: undefined;
		} = Object.defineProperty(
			{
				x(this: { readonly prefix?: string }, value: unknown): string {
					return `${this.prefix ?? ""}${String(value)}`;
				},
				unused: undefined,
			},
			"prefix",
			{ value: "k:", enumerable: false },
		);
		const pumpId = transitionId("pump");
		const pump: PlainTransition<"x"> & { readonly allowed: boolean } = {
			id: pumpId,
			variables: { x: oneColour },
			allowed: true,
			guard(this: { readonly allowed: boolean }) {
				return this.allowed;
			},
			joinKeys: joinKeysWithReceiver,
			inputs: [{ place: src, variables: ["x"] }, inputArc],
			outputs: [{ place: src, expression: () => [1, 1] }, outputArc],
		};
		const net: Net = { places: [src, out], transitions: [pump] };
		const start: Marking = { [src.id]: [1, 1] };
		const ctx = createAnalysisContext({ net, initial: start, maxStates: 6 });
		const [snappedPlace] = ctx.net.places;
		const [snappedTransition] = ctx.net.transitions;
		expect(snappedPlace).not.toBe(src);
		expect(snappedPlace?.colourSet).toBe(oneColour);
		expect(snappedTransition?.inputs[0]?.place).toBe(snappedPlace);
		expectJoinKeysPreserved(snappedTransition);
		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
			status: "refuted",
			target: { kind: "place", place: out.id },
			prefix: [],
			pump: [
				{ kind: "reserve", transition: pumpId, binding: { x: 1 } },
				{ kind: "complete", transition: pumpId, binding: { x: 1 }, variant: DEFAULT_VARIANT, value: null },
			],
		});
	});

	test("explores the state space lazily and shares one exploration across multiple analyzers", () => {
		let guardCalls = 0;
		const net = makeLockNet(() => {
			guardCalls += 1;
		});
		const context = createAnalysisContext({
			net,
			initial: lockInitial,
			incidence: lockIncidence,
			finals: [[finished.id, mutex.id]],
			invariants: [lockInvariant],
			maxStates: 100,
			maxSemiflowRows: 10,
		});

		expect(minimalSemiflowsAnalyzer.analyze(context).status).toBe("proved");
		expect(placeInvariantsAnalyzer.analyze(context)).toStrictEqual([{ status: "proved", method: "structural" }]);
		expect(guardCalls).toBe(0);

		const bounded = boundednessAnalyzer.analyze(context);
		const afterFirst = guardCalls;
		expect(afterFirst).toBeGreaterThan(0);
		expect(bounded).toStrictEqual({
			status: "proved",
			bounds: { [waiting.id]: 2, [mutex.id]: 1, [inside.id]: 1, [finished.id]: 2 },
			handlerBounds: { [enterId]: 1, [leaveId]: 1 },
		});
		expect(deadlockFreedomAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(context.stateSpace()).toBe(context.stateSpace());
		expect(guardCalls).toBe(afterFirst);
	});

	test("a copied context honors its own search limit and incidence and shares its search across analyzers", () => {
		let calls = 0;
		const net = makeLockNet(() => {
			calls += 1;
		});
		const base = createAnalysisContext({ net, initial: lockInitial, incidence: lockIncidence });
		expect(base.stateSpace().complete).toBe(true);
		const full = calls;
		expect(boundednessAnalyzer.analyze({ ...base }).status).toBe("proved");
		expect(calls).toBe(full);

		const limited = { ...base, maxStates: 1 };
		expect(boundednessAnalyzer.analyze(limited).status).toBe("unknown");
		const partial = calls;
		expect(partial).toBeGreaterThan(full);
		expect(noDeadTransitionsAnalyzer.analyze(limited).status).toBe("unknown");
		expect(calls).toBe(partial);

		expect(checkPlaceInvariant({ ...base, incidence: undefined }, lockInvariant)).toStrictEqual({
			status: "proved",
			method: "state-space",
		});
		expect(checkPlaceInvariant(base, lockInvariant)).toStrictEqual({ status: "proved", method: "structural" });
	});

	test("custom analyzers share a cached graph of authored markings, reservations and completions", () => {
		let guardCalls = 0;
		const inbox = unitPlace("##0");
		const out = unitPlace("out");
		const move: PlainTransition<"busy"> = {
			id: transitionId("move"),
			variables: { busy: inbox.colourSet },
			guard: () => {
				guardCalls += 1;
				return true;
			},
			inputs: [{ place: inbox, variables: ["busy"] }],
			outputs: [{ place: out, expression: ({ busy }) => [busy] }],
		};
		const initial = unitMarking([[inbox, 1]]);
		const context = createAnalysisContext({
			net: { places: [inbox, out], transitions: [move] },
			initial,
			maxStates: 4,
		});
		const inspect: NetAnalyzer<BoundaryStateSpace> = { id: "inspect", analyze: (ctx) => ctx.stateSpace() };
		const [{ result: graph }] = runAnalyzers(context, [inspect]);
		const calls = guardCalls;
		expect(calls).toBeGreaterThan(0);
		const active = { transition: move.id, binding: { busy: null } };
		const reserve = { from: 0, to: 1, step: { kind: "reserve", ...active } };
		const complete = { from: 1, to: 2, step: { kind: "complete", ...active, variant: DEFAULT_VARIANT, value: null } };
		expect(graph).toStrictEqual({
			net: context.net,
			markings: [initial, {}, unitMarking([[out, 1]])],
			inFlight: [[], [active], []],
			parents: [undefined, reserve, complete],
			successors: [[reserve], [complete], []],
			complete: true,
			maxStates: 4,
		});
		expect(boundednessAnalyzer.analyze(context)).toStrictEqual({
			status: "proved",
			bounds: { [inbox.id]: 1, [out.id]: 1 },
			handlerBounds: { [move.id]: 1 },
		});
		expect(context.stateSpace()).toBe(graph);
		expect(guardCalls).toBe(calls);
	});

	test.prop([fc.array(fc.constantFrom("p1", "p2"), { minLength: 1, maxLength: 5 })])(
		"the graph keeps every active binding and each result that can complete it",
		(processes) => {
			const transition = transitionId("decide");
			const net: Net = {
				places: [waiting],
				transitions: [
					{
						id: transition,
						variables: { process: processColour },
						guard: () => true,
						inputs: [{ place: waiting, variables: ["process"] }],
						variants: { winner: { value: processColour, domain: ["p1", "p2"], outputs: [] } },
					},
				],
			};
			const graph = createAnalysisContext({ net, initial: { [waiting.id]: processes } }).stateSpace();
			const full = graph.inFlight.findIndex((active) => active.length === processes.length);
			const sorted = processes.toSorted();
			expect(graph.inFlight[full]?.map(({ binding }) => binding.process).sort()).toStrictEqual(sorted);
			const steps = graph.successors[full]?.map(({ step }) => step);
			const completions = [...new Set(processes)].flatMap((process) =>
				["p1", "p2"].map((value) => ({
					kind: "complete",
					transition,
					binding: { process },
					variant: "winner",
					value,
				})),
			);
			expect(steps).toHaveLength(completions.length);
			expect(steps).toEqual(expect.arrayContaining(completions));
		},
	);

	test("checks proper completion for finals with multiple alternatives, leftover tokens and unknown places", () => {
		const a = unitPlace("a");
		const b = unitPlace("b");
		const c = unitPlace("c");
		const places = [a.id, b.id, c.id];
		const marked = unitMarking([[a, 1]]);
		expect(isFinalMarking(undefined, places, marked)).toBe(false);
		expect(isFinalMarking([[a.id]], places, marked)).toBe(true);
		const unknown = [[a.id, placeId("unknown")]];
		expect(isFinalMarking(unknown, places, marked)).toBe(false);
		const context = createAnalysisContext({
			net: { places: [a, b, c], transitions: [] },
			initial: marked,
			finals: unknown,
		});
		expect(deadlockFreedomAnalyzer.analyze(context)).toStrictEqual({
			status: "refuted",
			path: [],
			marking: marked,
			inFlight: [],
		});
		expect(isFinalMarking([[a.id], [b.id, c.id]], places, unitMarking([[a, 2]]))).toBe(true);
		expect(
			isFinalMarking(
				[[a.id], [b.id, c.id]],
				places,
				unitMarking([
					[b, 1],
					[c, 1],
				]),
			),
		).toBe(true);
		expect(
			isFinalMarking(
				[[a.id]],
				places,
				unitMarking([
					[a, 1],
					[b, 1],
				]),
			),
		).toBe(false);
		expect(isFinalMarking([[placeId("unknown")]], places, unitMarking([[a, 1]]))).toBe(false);
	});

	test("checks place invariants structurally first and falls back to the state space with structural reason", () => {
		const a = unitPlace("a");
		const b = unitPlace("b");
		const dead = unitPlace("dead");
		const moveId = transitionId("move");
		const ghostId = transitionId("ghost");
		const net: Net = {
			places: [a, b, dead],
			transitions: [plainTransition("move", [[a, 1]], [[b, 1]]), plainTransition("ghost", [[dead, 1]], [[b, 1]])],
		};
		const start = unitMarking([[a, 1]]);
		const incidence: BoundaryIncidence = {
			places: [a.id, b.id, dead.id],
			changes: new Map(),
			handlerChanges: new Map([
				[
					moveId,
					{
						inputs: new Map([[a.id, -1]]),
						variants: new Map([[DEFAULT_VARIANT, new Map([[b.id, 1]])]]),
					},
				],
				[
					ghostId,
					{
						inputs: new Map([[dead.id, -1]]),
						variants: new Map([[DEFAULT_VARIANT, new Map([[b.id, 1]])]]),
					},
				],
			]),
		};
		const inv: BoundaryInvariant = {
			weights: { [a.id]: 1, [b.id]: 1 },
			handlerWeights: { [moveId]: 1 },
			constant: 1,
		};

		const fullWithIncidence = createAnalysisContext({ net, initial: start, incidence, maxStates: 10 });
		expect(checkPlaceInvariant(fullWithIncidence, inv)).toStrictEqual({ status: "proved", method: "state-space" });

		const shortWithIncidence = createAnalysisContext({ net, initial: start, incidence, maxStates: 1 });
		expect(checkPlaceInvariant(shortWithIncidence, inv)).toStrictEqual({
			status: "unknown",
			reason: "the search stopped at its limit of 1 states before it found every reachable marking",
			structuralReason: "transition ghost completion changes the sum by 1",
		});

		const withoutIncidence = createAnalysisContext({ net, initial: start, maxStates: 10 });
		expect(checkPlaceInvariant(withoutIncidence, inv)).toStrictEqual({ status: "proved", method: "state-space" });
		expect(checkPlaceInvariant(withoutIncidence, { weights: { [a.id]: 1 }, constant: 1 })).toMatchObject({
			status: "refuted",
			sum: 0n,
			expected: 1n,
		});

		const shortWithoutIncidence = createAnalysisContext({ net, initial: start, maxStates: 1 });
		expect(checkPlaceInvariant(shortWithoutIncidence, inv)).toStrictEqual({
			status: "unknown",
			reason: "the search stopped at its limit of 1 states before it found every reachable marking",
			structuralReason: undefined,
		});
	});

	test("minimalSemiflowsAnalyzer reports unknown without incidence and respects maxSemiflowRows", () => {
		const net = makeLockNet();
		const noIncidence = createAnalysisContext({ net, initial: lockInitial });
		expect(minimalSemiflowsAnalyzer.analyze(noIncidence)).toStrictEqual({
			status: "unknown",
			reason: "no incidence matrix is available",
		});

		const tight = createAnalysisContext({
			net,
			initial: lockInitial,
			incidence: lockIncidence,
			maxSemiflowRows: 2,
		});
		expect(minimalSemiflowsAnalyzer.analyze(tight)).toStrictEqual({
			status: "unknown",
			reason: "Farkas' algorithm needs more than 2 rows at transition enter",
		});
	});

	test("runs defaultAnalyzers and composes custom mathematical analyzers on one shared context", () => {
		const net = makeLockNet();
		const context = createAnalysisContext({
			net,
			initial: lockInitial,
			incidence: lockIncidence,
			finals: [[finished.id, mutex.id]],
			invariants: [lockInvariant],
			maxStates: 100,
		});
		const results = runAnalyzers(context, defaultAnalyzers);
		expect(results.map(({ id }) => id)).toStrictEqual([
			"boundedness",
			"deadlock-freedom",
			"no-dead-transitions",
			"place-invariants",
			"minimal-semiflows",
		]);
		expect(results.map(({ result }) => result)).toMatchObject([
			{
				status: "proved",
				bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 },
				handlerBounds: { enter: 1, leave: 1 },
			},
			{ status: "proved" },
			{ status: "proved" },
			[{ status: "proved", method: "structural" }],
			{ status: "proved" },
		]);

		const stateCountAnalyzer: NetAnalyzer<number, "state-count"> = {
			id: "state-count",
			analyze: (ctx) => ctx.stateSpace().markings.length,
		};
		const [boundedResult, deadlockResult, countResult] = runAnalyzers(context, [
			boundednessAnalyzer,
			deadlockFreedomAnalyzer,
			stateCountAnalyzer,
		]);
		expect(boundedResult).toStrictEqual({
			id: "boundedness",
			result: {
				status: "proved",
				bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 },
				handlerBounds: { enter: 1, leave: 1 },
			},
		});
		expect(deadlockResult).toStrictEqual({ id: "deadlock-freedom", result: { status: "proved" } });
		expect(countResult.result).toBeGreaterThan(8);
	});

	test.prop([ptNetArbitrary])(
		"structural two-phase semiflows are never refuted by the two-phase state space on generated nets",
		(model) => {
			const { net, initial: start } = toNet(model);
			fc.pre(modelReachable(model, 40) !== undefined);
			const incidence = boundaryIncidenceOf(model);
			const context = createAnalysisContext({
				net,
				initial: start,
				incidence,
				maxStates: 300,
				maxSemiflowRows: 500,
			});
			const semi = minimalSemiflowsAnalyzer.analyze(context);
			if (semi.status !== "proved") {
				return;
			}
			for (const flow of semi.semiflows) {
				const weights = Object.fromEntries([...flow.places].map(([id, weight]) => [id, Number(weight)]));
				const handlerWeights = Object.fromEntries([...flow.handlers].map(([id, weight]) => [id, Number(weight)]));
				const verdict = checkPlaceInvariant(context, { weights, handlerWeights, constant: undefined });
				expect(verdict).toStrictEqual({ status: "proved", method: "structural" });
				const stateCheck = createAnalysisContext({ net, initial: start, maxStates: 300 });
				const byStates = checkPlaceInvariant(stateCheck, { weights, handlerWeights, constant: undefined });
				expect(byStates.status).not.toBe("refuted");
			}
		},
	);
});

function expectTestPlaces(space: BoundaryStateSpace): void {
	const snapshot = space.net.transitions[0];
	assert.isDefined(snapshot);
	expect(snapshot.reads?.[0]?.place).toBe(space.net.places[1]);
	expect(snapshot.inhibitors?.[0]?.place).toBe(space.net.places[2]);
}

function expectJoinKeysPreserved(transition: Transition | undefined): void {
	const joinKeys = transition?.joinKeys;
	expect(joinKeys).toBeDefined();
	if (joinKeys === undefined) {
		return;
	}
	expect(joinKeys.x?.(1)).toBe("k:1");
	expect("unused" in joinKeys).toBe(false);
}
