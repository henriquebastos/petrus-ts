import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { Binding, ColourSet, Marking, Net, Place, Transition } from "@petrus/petri-net";
import { netProblems, placeId, transitionId } from "@petrus/petri-net";
import type { Incidence, NetAnalyzer } from "../src/index.ts";
import {
	boundedness,
	boundednessAnalyzer,
	checkPlaceInvariant,
	createAnalysisContext,
	deadlockFreedom,
	deadlockFreedomAnalyzer,
	defaultAnalyzers,
	exploreStateSpace,
	isFinalMarking,
	minimalSemiflows,
	minimalSemiflowsAnalyzer,
	noDeadTransitions,
	noDeadTransitionsAnalyzer,
	placeInvariant,
	placeInvariantsAnalyzer,
	runAnalyzers,
	structuralInvariant,
} from "../src/index.ts";
import {
	incidenceOf,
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

function makeLockNet(onGuard?: () => void): Net {
	const enter: Transition<"p" | "l"> = {
		id: transitionId("enter"),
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
	const leave: Transition<"p"> = {
		id: transitionId("leave"),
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

const lockIncidence: Incidence = {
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

const lockInvariant = { weights: { [mutex.id]: 1, [inside.id]: 1 }, constant: 1 };

describe("composable analysis context and pipeline", () => {
	test("uses defaults when optional fields are omitted and reuses a pre-explored state space", () => {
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

		const preExplored = exploreStateSpace(net, lockInitial, { maxStates: 42 });
		const callsBefore = guardCalls;
		const withSpace = createAnalysisContext({ net, initial: lockInitial, stateSpace: preExplored });
		expect(withSpace.maxStates).toBe(42);
		expect(withSpace.stateSpace().net).toBe(withSpace.net);
		expect(withSpace.stateSpace().markings).toStrictEqual(preExplored.markings);
		expect(withSpace.stateSpace().parents).toStrictEqual(preExplored.parents);
		expect(withSpace.stateSpace().successors).toStrictEqual(preExplored.successors);
		expect(withSpace.stateSpace().complete).toBe(preExplored.complete);
		expect(withSpace.stateSpace()).toBe(withSpace.stateSpace());
		expect(guardCalls).toBe(callsBefore);

		// Equivalent initial marking (different token order) and matching maxStates are accepted.
		const reorderedInitial: Marking = { [mutex.id]: ["lock"], [waiting.id]: ["p2", "p1"] };
		const withMatching = createAnalysisContext({
			net,
			initial: reorderedInitial,
			stateSpace: preExplored,
			maxStates: 42,
		});
		expect(withMatching.maxStates).toBe(42);
		expect(withMatching.stateSpace().markings).toStrictEqual(preExplored.markings);

		// Boundary: markings.length === stateSpace.maxStates and maxStates === 1 are accepted.
		const exactLimitSpace = exploreStateSpace(net, lockInitial, { maxStates: 8 });
		expect(exactLimitSpace.markings).toHaveLength(8);
		expect(createAnalysisContext({ net, initial: lockInitial, stateSpace: exactLimitSpace }).maxStates).toBe(8);
		const singleStateSpace = exploreStateSpace(net, lockInitial, { maxStates: 1 });
		expect(createAnalysisContext({ net, initial: lockInitial, stateSpace: singleStateSpace }).maxStates).toBe(1);
	});

	test("rejects invalid or mismatched stateSpace while keeping lazy validation when stateSpace is omitted", () => {
		const net = makeLockNet();
		const otherNet = makeLockNet();
		const space = exploreStateSpace(net, lockInitial, { maxStates: 42 });
		expect(() => createAnalysisContext({ net: otherNet, initial: lockInitial, stateSpace: space })).toThrow(
			new RangeError("stateSpace must be explored from the same net"),
		);

		const emptyInitialSpace = exploreStateSpace(net, {}, { maxStates: 42 });
		expect(() => createAnalysisContext({ net, initial: lockInitial, stateSpace: emptyInitialSpace })).toThrow(
			new RangeError("stateSpace initial marking must match context initial marking"),
		);
		expect(() =>
			createAnalysisContext({
				net,
				initial: lockInitial,
				stateSpace: { ...space, markings: [] },
			}),
		).toThrow(new RangeError("stateSpace initial marking must match context initial marking"));

		for (const badLimit of [0, -1, 1.5, Number.NaN]) {
			expect(() =>
				createAnalysisContext({ net, initial: lockInitial, stateSpace: { ...space, maxStates: badLimit } }),
			).toThrow(new RangeError(`stateSpace.maxStates must be a positive integer, not ${String(badLimit)}`));
		}
		expect(() =>
			createAnalysisContext({ net, initial: lockInitial, stateSpace: { ...space, maxStates: 7 } }),
		).toThrow(new RangeError("stateSpace has 8 markings, exceeding stateSpace.maxStates (7)"));
		expect(() => createAnalysisContext({ net, initial: lockInitial, stateSpace: space, maxStates: 7 })).toThrow(
			new RangeError("maxStates (7) must match stateSpace.maxStates (42)"),
		);

		// Without a supplied stateSpace, maxStates validation remains lazy so structural analyzers can run.
		const lazyInvalid = createAnalysisContext({ net, initial: lockInitial, incidence: lockIncidence, maxStates: 0 });
		expect(minimalSemiflowsAnalyzer.analyze(lazyInvalid).status).toBe("proved");
		expect(() => lazyInvalid.stateSpace()).toThrow(RangeError);
	});

	test("snapshots all mutable inputs so caller mutations cannot invalidate cached or supplied proofs", () => {
		const a = unitPlace("a");
		const b = unitPlace("b");
		const net: Net = { places: [a, b], transitions: [plainTransition("t", [[a, 1]], [[b, 1]])] };
		const tokens: (null | string)[] = [null];
		const start = { [a.id]: tokens };
		const delta = new Map([
			[a.id, -1],
			[b.id, 2],
		]);
		const changes = new Map([[transitionId("t"), delta]]);
		const places = [a.id, b.id];
		const incidence = { places, changes };
		const finalAlt = [b.id];
		const finals = [finalAlt];
		const weights = { [a.id]: 1, [b.id]: 1 };
		const inv = { weights, constant: 2 };
		const invariants = [inv];

		const context = createAnalysisContext({ net, initial: start, incidence, finals, invariants, maxStates: 10 });
		expect(checkPlaceInvariant(context, inv).status).toBe("refuted");

		// Mutate every caller reference after context creation and first check.
		tokens.push(null);
		delta.set(b.id, 1);
		changes.clear();
		places.push(placeId("extra"));
		finalAlt.push(a.id);
		finals.pop();
		weights[a.id] = 0;
		invariants.pop();

		expect(checkPlaceInvariant(context, { weights: { [a.id]: 1, [b.id]: 1 }, constant: 2 }).status).toBe("refuted");
		expect(context.invariants).toStrictEqual([{ weights: { [a.id]: 1, [b.id]: 1 }, constant: 2 }]);
		expect(deadlockFreedomAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(minimalSemiflowsAnalyzer.analyze(context)).toStrictEqual({
			status: "proved",
			semiflows: [
				{
					places: new Map([
						[a.id, 2n],
						[b.id, 1n],
					]),
					handlers: new Map(),
				},
			],
		});

		// Also snapshot supplied stateSpace arrays and markings.
		const rawSpace = exploreStateSpace(net, unitMarking([[a, 1]]), { maxStates: 10 });
		const mutableMarkings = [...rawSpace.markings];
		const mutableParents = [...rawSpace.parents];
		const mutableFirstEdges = [...(rawSpace.successors[0] ?? [])];
		const mutableSuccessors = [mutableFirstEdges, ...rawSpace.successors.slice(1)];
		const suppliedCtx = createAnalysisContext({
			net,
			initial: unitMarking([[a, 1]]),
			stateSpace: {
				...rawSpace,
				markings: mutableMarkings,
				parents: mutableParents,
				successors: mutableSuccessors,
			},
		});
		mutableMarkings.push({});
		mutableParents.pop();
		mutableFirstEdges.pop();
		mutableSuccessors.pop();
		expect(suppliedCtx.stateSpace().markings).toHaveLength(2);
		expect(suppliedCtx.stateSpace().parents).toHaveLength(2);
		expect(suppliedCtx.stateSpace().successors[0]).toHaveLength(1);
		expect(suppliedCtx.stateSpace().successors).toHaveLength(2);

		// Mutating a supplied stateSpace's marking token array also cannot corrupt cached proofs.
		const innerTokens: (null | string)[] = [null];
		const handCrafted: typeof rawSpace = {
			...rawSpace,
			markings: [{ [a.id]: innerTokens }, rawSpace.markings[1] ?? {}],
		};
		const innerCtx = createAnalysisContext({ net, initial: unitMarking([[a, 1]]), stateSpace: handCrafted });
		innerTokens.push(null);
		expect(innerCtx.stateSpace().markings[0]).toStrictEqual({ [a.id]: [null] });
	});

	test("snapshots net structure and supplied state-space edges/bindings so caller mutations cannot corrupt proofs", () => {
		const boxColour: ColourSet = { name: "Box", contains: () => true };
		const p1: Place = { id: placeId("p1"), colourSet: boxColour };
		const p2: Place = { id: placeId("p2"), colourSet: boxColour };
		const inputVars = ["x"];
		const outputs = [{ place: p2, expression: ({ x }: Binding) => [x ?? null] }];
		const inputs = [{ place: p1, variables: inputVars }];
		const variables: Record<string, ColourSet> = { x: boxColour };
		const joinKeys: Partial<Record<string, () => string>> = { x: () => "k" };
		const move: Transition = {
			id: transitionId("move"),
			variables,
			guard: () => true,
			joinKeys,
			inputs,
			outputs,
		};
		const never: Transition = plainTransition("never", [[p2, 2]], []);
		const places = [p1, p2];
		const transitions = [move, never];
		const net: Net = { places, transitions };
		const start = { [p1.id]: [{ id: 1 }] };
		const incidence: Incidence = {
			places: [p1.id, p2.id],
			changes: new Map([
				[
					move.id,
					new Map([
						[p1.id, -1],
						[p2.id, 1],
					]),
				],
				[never.id, new Map([[p2.id, -2]])],
			]),
		};

		// Mutating net arrays, arcs, variables and joinKeys after context creation has no effect.
		const lazyCtx = createAnalysisContext({ net, initial: start, incidence, maxStates: 10 });
		expect(netProblems(lazyCtx.net)).toStrictEqual([]);
		expect(lazyCtx.net.places[0]?.colourSet).toBe(boxColour);
		expect(lazyCtx.net.transitions[0]?.joinKeys?.x).toBeDefined();
		expect(lazyCtx.net.transitions[1]?.joinKeys).toBeUndefined();
		outputs.length = 0;
		inputs.length = 0;
		inputVars.length = 0;
		delete variables.x;
		delete joinKeys.x;
		places.pop();
		transitions.pop();
		expect(checkPlaceInvariant(lazyCtx, { weights: { [p1.id]: 1, [p2.id]: 1 }, constant: 1 })).toStrictEqual({
			status: "proved",
			method: "state-space",
		});
		expect(noDeadTransitionsAnalyzer.analyze(lazyCtx)).toStrictEqual({
			status: "refuted",
			transitions: [never.id],
			variants: [],
		});
	});

	test("snapshots supplied state-space edges and bindings while preserving shared edge identity", () => {
		const boxColour: ColourSet = { name: "Box", contains: () => true };
		const p1: Place = { id: placeId("p1"), colourSet: boxColour };
		const p2: Place = { id: placeId("p2"), colourSet: boxColour };
		const freshMove: Transition<"x"> = {
			id: transitionId("move"),
			variables: { x: boxColour },
			guard: () => true,
			inputs: [{ place: p1, variables: ["x"] }],
			outputs: [{ place: p2, expression: ({ x }) => [x] }],
		};
		const never: Transition = plainTransition("never", [[p2, 2]], []);
		const freshNet: Net = { places: [p1, p2], transitions: [freshMove, never] };
		const start = { [p1.id]: [{ id: 1 }] };
		const rawBindingToken = { id: 1 };
		const sharedEdge = {
			from: 0,
			element: { transition: freshMove.id, binding: { x: rawBindingToken } },
			to: 1,
		};
		const rawSpace = {
			net: freshNet,
			markings: [{ [p1.id]: [{ id: 1 }] }, { [p2.id]: [{ id: 1 }] }],
			parents: [undefined, sharedEdge],
			successors: [[sharedEdge], []],
			complete: true,
			maxStates: 10,
		};
		const suppliedCtx = createAnalysisContext({ net: freshNet, initial: start, stateSpace: rawSpace });
		sharedEdge.element.transition = never.id;
		rawBindingToken.id = 999;
		expect(noDeadTransitionsAnalyzer.analyze(suppliedCtx)).toStrictEqual({
			status: "refuted",
			transitions: [never.id],
			variants: [],
		});
		const snappedSpace = suppliedCtx.stateSpace();
		expect(snappedSpace.parents[1]).toBe(snappedSpace.successors[0]?.[0]);
		expect(snappedSpace.parents[1]?.element.binding).toStrictEqual({ x: { id: 1 } });
	});

	test("preserves ColourSet identity and method `this` receivers on frozen colour sets, transitions, arcs and joinKeys", () => {
		const oneColour: ColourSet & { readonly member: number } = Object.freeze({
			name: "One",
			member: 1,
			contains(token: unknown): boolean {
				return token === this.member;
			},
		});
		const src: Place = { id: placeId("src"), colourSet: oneColour };
		const out: Place = { id: placeId("out"), colourSet: oneColour };
		const inputArc = {
			place: src,
			expected: 1,
			expression(this: { readonly expected: number }): readonly number[] {
				return [this.expected];
			},
		};
		const outputArc = {
			place: out,
			produced: 1,
			expression(this: { readonly produced: number }): readonly number[] {
				return [this.produced];
			},
		};
		const joinKeysWithReceiver: Partial<Record<string, (value: unknown) => string>> & { readonly prefix?: string } = {
			x(value: unknown): string {
				return `${String(this.prefix)}:${String(value)}`;
			},
		};
		Object.defineProperty(joinKeysWithReceiver, "prefix", { value: "k", enumerable: false });
		Object.defineProperty(joinKeysWithReceiver, "unused", { value: undefined, enumerable: true });
		const pump: Transition & { readonly allowed: boolean } = {
			id: transitionId("pump"),
			allowed: true,
			variables: {},
			guard(this: { readonly allowed: boolean }): boolean {
				return this.allowed;
			},
			joinKeys: joinKeysWithReceiver,
			inputs: [inputArc],
			outputs: [{ place: src, expression: () => [1] }, outputArc],
		};
		const net: Net = { places: [src, out], transitions: [pump] };
		const start: Marking = { [src.id]: [1] };
		const ctx = createAnalysisContext({ net, initial: start, maxStates: 4 });
		const [snappedPlace] = ctx.net.places;
		const [snappedTransition] = ctx.net.transitions;
		expect(snappedPlace?.colourSet).toBe(oneColour);
		expectJoinKeysPreserved(snappedTransition);
		const directBound = boundedness(exploreStateSpace(net, start, { maxStates: 4 }));
		expect(directBound.status).toBe("refuted");
		if (directBound.status === "refuted") {
			expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
				status: "refuted",
				target: { kind: "place", place: directBound.place },
				prefix: directBound.prefix.map((element) => ({ kind: "fire", ...element })),
				pump: directBound.pump.map((element) => ({ kind: "fire", ...element })),
			});
		}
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

		// Structural analyzers never explore the state space.
		expect(minimalSemiflowsAnalyzer.analyze(context).status).toBe("proved");
		expect(placeInvariantsAnalyzer.analyze(context)).toStrictEqual([{ status: "proved", method: "structural" }]);
		expect(guardCalls).toBe(0);

		// State-space analyzers share one exploration.
		const bounded = boundednessAnalyzer.analyze(context);
		const callsAfterFirst = guardCalls;
		expect(callsAfterFirst).toBeGreaterThan(0);
		expect(bounded).toStrictEqual({
			status: "proved",
			bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 },
			handlerBounds: {},
		});
		expect(deadlockFreedomAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
		expect(guardCalls).toBe(callsAfterFirst);
		expect(context.stateSpace()).toBe(context.stateSpace());
	});

	test("checks proper completion for finals with multiple alternatives, leftover tokens and unknown places", () => {
		const places = [waiting.id, mutex.id, inside.id, finished.id];
		const finalMarking: Marking = { [finished.id]: ["p1", "p2"], [mutex.id]: ["lock"] };
		const partial: Marking = { [finished.id]: ["p1"] };
		const leftover: Marking = { [finished.id]: ["p1"], [mutex.id]: ["lock"], [waiting.id]: ["p2"] };
		const ghost = placeId("ghost");
		expect(isFinalMarking(undefined, places, finalMarking)).toBe(false);
		expect(isFinalMarking([], places, finalMarking)).toBe(false);
		expect(isFinalMarking([[finished.id, mutex.id]], places, finalMarking)).toBe(true);
		expect(isFinalMarking([[waiting.id], [finished.id, mutex.id]], places, finalMarking)).toBe(true);
		expect(isFinalMarking([[finished.id, mutex.id]], places, partial)).toBe(false);
		expect(isFinalMarking([[finished.id, mutex.id]], places, leftover)).toBe(false);
		expect(isFinalMarking([[ghost]], places, {})).toBe(false);
		expect(isFinalMarking([[ghost]], places, { [ghost]: [null] })).toBe(false);
		expect(isFinalMarking([[finished.id, mutex.id, ghost]], places, finalMarking)).toBe(false);

		const deadNet: Net = { places: [unitPlace("p")], transitions: [] };
		const deadCtx = createAnalysisContext({ net: deadNet, initial: {}, finals: [[ghost]] });
		expect(deadlockFreedomAnalyzer.analyze(deadCtx)).toStrictEqual({
			status: "refuted",
			path: [],
			marking: {},
			inFlight: [],
		});
	});

	test("checks place invariants structurally first and falls back to the state space with structural reason", () => {
		const a = unitPlace("a");
		const b = unitPlace("b");
		const dead = unitPlace("dead");
		const net: Net = {
			places: [a, b, dead],
			transitions: [plainTransition("move", [[a, 1]], [[b, 1]]), plainTransition("ghost", [[dead, 1]], [[b, 1]])],
		};
		const start = unitMarking([[a, 1]]);
		const incidence: Incidence = {
			places: [a.id, b.id, dead.id],
			changes: new Map([
				[
					transitionId("move"),
					new Map([
						[a.id, -1],
						[b.id, 1],
					]),
				],
				[
					transitionId("ghost"),
					new Map([
						[dead.id, -1],
						[b.id, 1],
					]),
				],
			]),
		};
		const inv = { weights: { [a.id]: 1, [b.id]: 1 }, constant: 1 };

		// With incidence: ghost breaks structural check, so state space proves it.
		const fullWithIncidence = createAnalysisContext({ net, initial: start, incidence, maxStates: 10 });
		expect(checkPlaceInvariant(fullWithIncidence, inv)).toStrictEqual({ status: "proved", method: "state-space" });

		// Incomplete state space preserves the structural failure reason.
		const shortWithIncidence = createAnalysisContext({ net, initial: start, incidence, maxStates: 1 });
		expect(checkPlaceInvariant(shortWithIncidence, inv)).toStrictEqual({
			status: "unknown",
			reason: "the search stopped at its limit of 1 states before it found every reachable marking",
			structuralReason: "transition ghost changes the sum by 1",
		});

		// Without incidence: state space proves, refutes, or reports unknown without structuralReason.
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
			{ status: "proved", bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 } },
			{ status: "proved" },
			{ status: "proved" },
			[{ status: "proved", method: "structural" }],
			{ status: "proved" },
		]);

		// Heterogeneous built-in and custom analyzers compose in one tuple without casts or type parameters.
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
			result: { status: "proved", bounds: { waiting: 2, mutex: 1, inside: 1, finished: 2 }, handlerBounds: {} },
		});
		expect(deadlockResult).toStrictEqual({ id: "deadlock-freedom", result: { status: "proved" } });
		expect(countResult).toStrictEqual({ id: "state-count", result: 8 });
		expect(countResult.result + 1).toBe(9);
	});

	test.prop([ptNetArbitrary])(
		"pipeline analyzers agree with direct analysis functions on generated place/transition nets",
		(model) => {
			const { net, initial: start } = toNet(model);
			fc.pre(modelReachable(model, 200) !== undefined);
			const incidence = incidenceOf(model);
			const invariant = {
				weights: Object.fromEntries(ptPlaces.map(({ id }) => [id, 1])),
				constant: undefined,
			};
			const firstPlace = ptPlaces[0]?.id ?? placeId("a");
			const context = createAnalysisContext({
				net,
				initial: start,
				incidence,
				finals: [[firstPlace]],
				invariants: [invariant],
				maxStates: 300,
				maxSemiflowRows: 1000,
			});
			const space = exploreStateSpace(net, start, { maxStates: 300 });
			expectPipelineMatchesDirect(context, space, incidence, invariant);
		},
	);
});

function expectJoinKeysPreserved(transition: Transition | undefined): void {
	const joinKeys = transition?.joinKeys;
	expect(joinKeys).toBeDefined();
	if (joinKeys === undefined) {
		return;
	}
	expect(joinKeys.x?.(1)).toBe("k:1");
	expect("unused" in joinKeys).toBe(false);
}

function expectPipelineMatchesDirect(
	context: ReturnType<typeof createAnalysisContext>,
	space: ReturnType<typeof exploreStateSpace>,
	incidence: Incidence,
	invariant: { readonly weights: Readonly<Record<ReturnType<typeof placeId>, number>>; readonly constant: undefined },
): void {
	const places = context.net.places.map(({ id }) => id);
	expectBoundedMatches(boundednessAnalyzer.analyze(context), boundedness(space));
	expectDeadlockMatches(
		deadlockFreedomAnalyzer.analyze(context),
		deadlockFreedom(space, (marking) => isFinalMarking(context.finals, places, marking)),
	);
	expectDeadTransitionsMatches(noDeadTransitionsAnalyzer.analyze(context), noDeadTransitions(space));
	expectSemiflowsMatches(minimalSemiflowsAnalyzer.analyze(context), minimalSemiflows(incidence, { maxRows: 1000 }));
	expectInvariantMatches(context, space, incidence, invariant);
}

function expectBoundedMatches(
	actual: ReturnType<typeof boundednessAnalyzer.analyze>,
	expected: ReturnType<typeof boundedness>,
): void {
	expect(actual.status).toBe(expected.status);
	if (actual.status === "proved" && expected.status === "proved") {
		expect(actual.bounds).toStrictEqual(expected.bounds);
		expect(actual.handlerBounds).toStrictEqual({});
	} else if (actual.status === "refuted" && expected.status === "refuted") {
		expect(actual.target).toStrictEqual({ kind: "place", place: expected.place });
		expect(actual.prefix).toStrictEqual(expected.prefix.map((element) => ({ kind: "fire", ...element })));
		expect(actual.pump).toStrictEqual(expected.pump.map((element) => ({ kind: "fire", ...element })));
	}
}

function expectDeadlockMatches(
	actual: ReturnType<typeof deadlockFreedomAnalyzer.analyze>,
	expected: ReturnType<typeof deadlockFreedom>,
): void {
	expect(actual.status).toBe(expected.status);
	if (actual.status === "refuted" && expected.status === "refuted") {
		expect(actual.path).toStrictEqual(expected.path.map((element) => ({ kind: "fire", ...element })));
		expect(Object.entries(actual.marking)).toStrictEqual(Object.entries(expected.marking));
		expect(actual.inFlight).toStrictEqual([]);
	}
}

function expectDeadTransitionsMatches(
	actual: ReturnType<typeof noDeadTransitionsAnalyzer.analyze>,
	expected: ReturnType<typeof noDeadTransitions>,
): void {
	expect(actual.status).toBe(expected.status);
	if (actual.status === "refuted" && expected.status === "refuted") {
		expect(actual.transitions).toStrictEqual(expected.transitions);
		expect(actual.variants).toStrictEqual([]);
	}
}

function expectSemiflowsMatches(
	actual: ReturnType<typeof minimalSemiflowsAnalyzer.analyze>,
	expected: ReturnType<typeof minimalSemiflows>,
): void {
	expect(actual.status).toBe(expected.status);
	if (actual.status === "proved" && expected.status === "proved") {
		expect(actual.semiflows).toStrictEqual(expected.semiflows.map((flow) => ({ places: flow, handlers: new Map() })));
	}
}

function expectInvariantMatches(
	context: ReturnType<typeof createAnalysisContext>,
	space: ReturnType<typeof exploreStateSpace>,
	incidence: Incidence,
	invariant: { readonly weights: Readonly<Record<ReturnType<typeof placeId>, number>>; readonly constant: undefined },
): void {
	const actual = placeInvariantsAnalyzer.analyze(context)[0];
	expect(actual).toBeDefined();
	if (actual === undefined) {
		return;
	}
	if (structuralInvariant(incidence, context.initial, invariant).status === "proved") {
		expect(actual).toStrictEqual({ status: "proved", method: "structural" });
		return;
	}
	expectStateSpaceInvariant(actual, placeInvariant(space, invariant));
}

function expectStateSpaceInvariant(
	actual: ReturnType<typeof checkPlaceInvariant>,
	direct: ReturnType<typeof placeInvariant>,
): void {
	if (direct.status === "proved") {
		expect(actual).toStrictEqual({ status: "proved", method: "state-space" });
		return;
	}
	expect(actual.status).toBe(direct.status);
	if (actual.status === "refuted" && direct.status === "refuted") {
		expect({
			path: actual.path,
			sum: actual.sum,
			expected: actual.expected,
			inFlight: actual.inFlight,
		}).toStrictEqual({
			path: direct.path.map((element) => ({ kind: "fire", ...element })),
			sum: direct.sum,
			expected: direct.expected,
			inFlight: [],
		});
	}
}
