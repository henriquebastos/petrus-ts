import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Marking, Net, Place } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { BoundaryIncidence, BoundaryInvariant } from "../src/index.ts";
import {
	boundednessAnalyzer,
	checkPlaceInvariant,
	createAnalysisContext,
	deadlockFreedomAnalyzer,
	exploreStateSpace,
	minimalSemiflowsAnalyzer,
	noDeadTransitionsAnalyzer,
	placeInvariantsAnalyzer,
} from "../src/index.ts";

const unit: ColourSet = { name: "Unit", contains: (token) => token === null };
const text: ColourSet = { name: "Text", contains: (token) => typeof token === "string" };

const mutex: Place = { id: placeId("mutex"), colourSet: unit };
const done: Place = { id: placeId("done"), colourSet: text };
const workId = transitionId("work");

function makeLockHandler(domain?: readonly string[]): HandlerTransition {
	return {
		id: workId,
		variables: {},
		guard: () => true,
		inputs: [{ place: mutex, expression: () => [null] }],
		variants: {
			ok: {
				value: text,
				...(domain === undefined ? {} : { domain }),
				outputs: [
					{ place: mutex, expression: () => [null] },
					{ place: done, expression: (_b, value) => [value] },
				],
			},
			err: {
				value: unit,
				domain: [null],
				outputs: [{ place: mutex, expression: () => [null] }],
			},
		},
	};
}

const lockIncidence: BoundaryIncidence = {
	places: [mutex.id, done.id],
	changes: new Map(),
	handlerChanges: new Map([
		[
			workId,
			{
				inputs: new Map([[mutex.id, -1]]),
				variants: new Map([
					[
						"ok",
						new Map([
							[mutex.id, 1],
							[done.id, 1],
						]),
					],
					["err", new Map([[mutex.id, 1]])],
				]),
			},
		],
	]),
};

describe("boundary handler analysis", () => {
	test("exploreStateSpace rejects handler nets directly and createAnalysisContext rejects pre-supplied stateSpace", () => {
		const net: Net = { places: [mutex, done], transitions: [], handlers: [makeLockHandler(["a"])] };
		const initial: Marking = { [mutex.id]: [null] };
		expect(() => exploreStateSpace(net, initial, { maxStates: 10 })).toThrow(
			new RangeError("exploreStateSpace requires a plain net without handlers; use createAnalysisContext"),
		);
		const emptyHandlersSpace = exploreStateSpace({ places: [mutex], transitions: [], handlers: [] }, initial, {
			maxStates: 10,
		});
		expect(emptyHandlersSpace.complete).toBe(true);
		const matchingShapeSpace = { ...emptyHandlersSpace, net };
		expect(() => createAnalysisContext({ net, initial, stateSpace: matchingShapeSpace })).toThrow(
			new RangeError("stateSpace cannot be pre-supplied for a net with handlers"),
		);
	});

	test("proves structural invariants and semiflows with [h] terms even when a variant has no finite domain", () => {
		const net: Net = { places: [mutex, done], transitions: [], handlers: [makeLockHandler(undefined)] };
		const initial: Marking = { [mutex.id]: [null] };
		const inv: BoundaryInvariant = {
			weights: { [mutex.id]: 1 },
			handlerWeights: { [workId]: 1 },
			constant: 1,
		};
		const ctx = createAnalysisContext({
			net,
			initial,
			incidence: lockIncidence,
			invariants: [inv],
			finals: [[mutex.id]],
		});

		expect(placeInvariantsAnalyzer.analyze(ctx)).toStrictEqual([{ status: "proved", method: "structural" }]);
		expect(minimalSemiflowsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			semiflows: [{ places: new Map([[mutex.id, 1n]]), handlers: new Map([[workId, 1n]]) }],
		});

		// State-space analyzers return honest Unknown instead of skipping unenumerable variants.
		const unenumerable = "handler work variant ok has no finite domain for state-space exploration";
		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({ status: "unknown", reason: unenumerable });
		expect(deadlockFreedomAnalyzer.analyze(ctx)).toStrictEqual({ status: "unknown", reason: unenumerable });
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({ status: "unknown", reason: unenumerable });
		expect(checkPlaceInvariant(ctx, { weights: { [done.id]: 1 }, constant: 0 })).toStrictEqual({
			status: "unknown",
			reason: unenumerable,
			structuralReason: "handler work variant ok changes the sum by 1",
		});
		expect(() => ctx.stateSpace()).toThrow(unenumerable);
	});

	test("decodes bounds, deadlocks, dead variants, broken invariants, and avoids slot id collisions", () => {
		const collidingSlot: Place = { id: placeId("#h:work"), colourSet: unit };
		const collidingComplete = transitionId("#c:work:ok");
		const startPlace: Place = { id: placeId("start"), colourSet: unit };
		const finishPlace: Place = { id: placeId("finish"), colourSet: unit };
		const dummy = {
			id: collidingComplete,
			variables: {},
			guard: () => true,
			inputs: [{ place: collidingSlot, expression: () => [null] }],
			outputs: [],
		};
		const handler: HandlerTransition = {
			id: workId,
			variables: {},
			guard: () => true,
			inputs: [{ place: startPlace, expression: () => [null] }],
			variants: {
				ok: { value: text, domain: ["v1", "v2"], outputs: [{ place: finishPlace, expression: () => [null] }] },
				emptyDomain: { value: text, domain: [], outputs: [{ place: finishPlace, expression: () => [null] }] },
			},
		};
		const net: Net = {
			places: [collidingSlot, startPlace, finishPlace],
			transitions: [dummy],
			handlers: [handler],
		};
		const initial: Marking = { [startPlace.id]: [null] };
		const ctx = createAnalysisContext({ net, initial, finals: [[finishPlace.id]], maxStates: 50 });

		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			bounds: { [collidingSlot.id]: 0, [startPlace.id]: 1, [finishPlace.id]: 1 },
			handlerBounds: { [workId]: 1 },
		});
		expect(deadlockFreedomAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "refuted",
			transitions: [collidingComplete],
			variants: [{ handler: workId, variant: "emptyDomain" }],
		});

		// Invariant ignoring [work] fails when handler is in flight, decoding inFlight and reserve step cleanly.
		const broken = checkPlaceInvariant(ctx, { weights: { [startPlace.id]: 1, [finishPlace.id]: 1 }, constant: 1 });
		expect(broken).toStrictEqual({
			status: "refuted",
			path: [{ kind: "reserve", transition: workId, binding: {} }],
			marking: {},
			inFlight: [{ transition: workId, binding: {} }],
			sum: 0n,
			expected: 1n,
		});

		// Including [work] proves on state space.
		expect(
			checkPlaceInvariant(ctx, {
				weights: { [startPlace.id]: 1, [finishPlace.id]: 1 },
				handlerWeights: { [workId]: 1 },
				constant: 1,
			}),
		).toStrictEqual({ status: "proved", method: "state-space" });

		// Validation errors on invalid handlerWeights.
		expect(() => checkPlaceInvariant(ctx, { weights: {}, handlerWeights: { [workId]: 1.5 }, constant: 0 })).toThrow(
			new RangeError("the weights and the constant of a place invariant must be integers: 1.5"),
		);
		expect(() =>
			checkPlaceInvariant(ctx, { weights: {}, handlerWeights: { [transitionId("ghost")]: 1 }, constant: 0 }),
		).toThrow(new RangeError("invariant references unknown handler ghost"));
	});

	test("handles complete-step counterexamples, shallow-copied contexts, manual contexts, prefix collisions, and dead variants only", () => {
		const hashPlace: Place = { id: placeId("0"), colourSet: unit };
		const hashTransId = transitionId("0");
		const start: Place = { id: placeId("start"), colourSet: unit };
		const out: Place = { id: placeId("out"), colourSet: text };
		const dummy = {
			id: hashTransId,
			variables: {},
			guard: () => true,
			inputs: [{ place: hashPlace, expression: () => [null] }],
			outputs: [{ place: hashPlace, expression: () => [null] }],
		};
		const handler: HandlerTransition = {
			id: workId,
			variables: {},
			guard: () => true,
			inputs: [{ place: start, expression: () => [null] }],
			variants: {
				ok: { value: text, domain: ["a"], outputs: [{ place: out, expression: (_b, value) => [value] }] },
				deadVar: { value: unit, domain: [], outputs: [] },
			},
		};
		const net: Net = { places: [hashPlace, start, out], transitions: [dummy], handlers: [handler] };
		const initial: Marking = { [start.id]: [null] };
		const ctx = createAnalysisContext({ net, initial, finals: [[out.id]], maxStates: 50 });

		// Dead transition (`0`) and dead variant stay distinct (no collision with internal completion id `0`).
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "refuted",
			transitions: [hashTransId],
			variants: [{ handler: workId, variant: "deadVar" }],
		});

		// Dead variant only (no dead plain/handler transition) still refutes noDeadTransitions.
		const deadVarOnlyCtx = createAnalysisContext({
			net: { places: [start, out], transitions: [], handlers: [handler] },
			initial,
			finals: [[out.id]],
			maxStates: 50,
		});
		expect(noDeadTransitionsAnalyzer.analyze(deadVarOnlyCtx)).toStrictEqual({
			status: "refuted",
			transitions: [],
			variants: [{ handler: workId, variant: "deadVar" }],
		});

		// Shallow-copying ctx keeps the binding decoder paired with its explored state space across reserve + complete.
		const shallow = { ...ctx };
		expect(checkPlaceInvariant(shallow, { weights: { [out.id]: 1 }, constant: 0 })).toStrictEqual({
			status: "refuted",
			path: [
				{ kind: "reserve", transition: workId, binding: {} },
				{ kind: "complete", transition: workId, binding: {}, variant: "ok", value: "a" },
			],
			marking: { [out.id]: ["a"] },
			inFlight: [],
			sum: 1n,
			expected: 0n,
		});

		// Manually constructed AnalysisContext (not from createAnalysisContext) compiles lazily and caches cleanly.
		const plainNet: Net = { places: [start], transitions: [] };
		const plainSpace = exploreStateSpace(plainNet, { [start.id]: [null] }, { maxStates: 10 });
		const manual = {
			net: plainNet,
			initial: { [start.id]: [null] },
			incidence: undefined,
			finals: undefined,
			invariants: [],
			maxStates: 10,
			maxSemiflowRows: 100,
			stateSpace: () => plainSpace,
		};
		expect(boundednessAnalyzer.analyze(manual)).toStrictEqual({
			status: "proved",
			bounds: { [start.id]: 1 },
			handlerBounds: {},
		});
		expect(boundednessAnalyzer.analyze(manual)).toStrictEqual({
			status: "proved",
			bounds: { [start.id]: 1 },
			handlerBounds: {},
		});
	});

	test("refuses incomplete handler incidence, translates second-variant and semiflow limit reasons, and prevents handler/column collisions", () => {
		const net: Net = { places: [mutex, done], transitions: [], handlers: [makeLockHandler(["a"])] };
		const initial: Marking = { [mutex.id]: [null] };

		// Missing handlerChanges altogether must NOT produce a false structural proof.
		const noHandlerInc = createAnalysisContext({
			net,
			initial,
			incidence: { places: [mutex.id, done.id], changes: new Map() },
			maxStates: 20,
		});
		expect(minimalSemiflowsAnalyzer.analyze(noHandlerInc)).toStrictEqual({
			status: "unknown",
			reason: "no incidence matrix is available",
		});
		expect(checkPlaceInvariant(noHandlerInc, { weights: { [mutex.id]: 1 }, constant: 1 }).status).toBe("refuted");

		// Missing a single variant column also rejects structural incidence.
		const partialVariantInc = createAnalysisContext({
			net,
			initial,
			incidence: {
				places: [mutex.id, done.id],
				changes: new Map(),
				handlerChanges: new Map([
					[workId, { inputs: new Map([[mutex.id, -1]]), variants: new Map([["ok", new Map([[mutex.id, 1]])]]) }],
				]),
			},
			maxStates: 20,
		});
		expect(minimalSemiflowsAnalyzer.analyze(partialVariantInc).status).toBe("unknown");

		// Reserve column catches invariants broken on reserve, and second-variant reason translates properly.
		const fullCtx = createAnalysisContext({
			net,
			initial,
			incidence: lockIncidence,
			maxStates: 20,
			maxSemiflowRows: 1,
		});
		expect(
			checkPlaceInvariant(fullCtx, {
				weights: { [mutex.id]: 1 },
				handlerWeights: { [workId]: 2 },
				constant: 1,
			}).status,
		).toBe("refuted");

		const errOnlyNet: Net = { places: [mutex, done], transitions: [], handlers: [makeLockHandler(undefined)] };
		const errOnlyCtx = createAnalysisContext({
			net: errOnlyNet,
			initial,
			incidence: {
				places: [mutex.id, done.id],
				changes: new Map(),
				handlerChanges: new Map([
					[
						workId,
						{
							inputs: new Map([[mutex.id, -1]]),
							variants: new Map([
								["ok", new Map([[mutex.id, 1]])],
								[
									"err",
									new Map([
										[mutex.id, 1],
										[done.id, 1],
									]),
								],
							]),
						},
					],
				]),
			},
			maxStates: 20,
			maxSemiflowRows: 1,
		});
		expect(checkPlaceInvariant(errOnlyCtx, { weights: { [done.id]: 1 }, constant: 0 })).toStrictEqual({
			status: "unknown",
			reason: "handler work variant ok has no finite domain for state-space exploration",
			structuralReason: "handler work variant err changes the sum by 1",
		});

		// Farkas row-limit diagnostic translates internal handler variant column IDs cleanly.
		const p0: Place = { id: placeId("p0"), colourSet: unit };
		const p1: Place = { id: placeId("p1"), colourSet: unit };
		const p2: Place = { id: placeId("p2"), colourSet: unit };
		const p3: Place = { id: placeId("p3"), colourSet: unit };
		const p4: Place = { id: placeId("p4"), colourSet: unit };
		const fanPlaces = [p0, p1, p2, p3, p4];
		const fanHandler: HandlerTransition = {
			id: workId,
			variables: {},
			guard: () => true,
			inputs: [p0, p1].map((place) => ({ place, expression: () => [null] })),
			variants: {
				ok: {
					value: unit,
					domain: [null],
					outputs: [p2, p3, p4].map((place) => ({ place, expression: () => [null] })),
				},
			},
		};
		const fanCtx = createAnalysisContext({
			net: { places: fanPlaces, transitions: [], handlers: [fanHandler] },
			initial: {},
			incidence: {
				places: fanPlaces.map(({ id }) => id),
				changes: new Map(),
				handlerChanges: new Map([
					[
						workId,
						{
							inputs: new Map([
								[p0.id, -1],
								[p1.id, -1],
							]),
							variants: new Map([
								[
									"ok",
									new Map([
										[p2.id, 1],
										[p3.id, 1],
										[p4.id, 1],
									]),
								],
							]),
						},
					],
				]),
			},
			maxSemiflowRows: 5,
		});
		const fanSemi = minimalSemiflowsAnalyzer.analyze(fanCtx);
		expect(fanSemi).toStrictEqual({
			status: "unknown",
			reason: "Farkas' algorithm needs more than 5 rows at handler work variant ok",
		});

		// Two distinct handlers with disjoint variant names and a colliding handler ID (`0:`) keep slots, completions and incidence columns distinct.
		const aPlace: Place = { id: placeId("a"), colourSet: unit };
		const bPlace: Place = { id: placeId("b"), colourSet: unit };
		const h1Id = transitionId("first");
		const h2Id = transitionId("0:");
		const h1: HandlerTransition = {
			id: h1Id,
			variables: {},
			guard: () => true,
			inputs: [],
			variants: { v1: { value: unit, domain: [null], outputs: [{ place: bPlace, expression: () => [null] }] } },
		};
		const h2: HandlerTransition = {
			id: h2Id,
			variables: {},
			guard: () => true,
			inputs: [{ place: bPlace, expression: () => [null] }],
			variants: { v2: { value: unit, domain: [null], outputs: [{ place: aPlace, expression: () => [null] }] } },
		};
		const pairCtx = createAnalysisContext({
			net: { places: [aPlace, bPlace], transitions: [], handlers: [h1, h2] },
			initial: {},
			incidence: {
				places: [aPlace.id, bPlace.id],
				changes: new Map(),
				handlerChanges: new Map([
					[h1Id, { inputs: new Map(), variants: new Map([["v1", new Map([[bPlace.id, 1]])]]) }],
					[h2Id, { inputs: new Map([[bPlace.id, -1]]), variants: new Map([["v2", new Map([[aPlace.id, 1]])]]) }],
				]),
			},
			maxStates: 10,
		});
		expect(
			checkPlaceInvariant(pairCtx, {
				weights: { [aPlace.id]: 1, [bPlace.id]: 1 },
				handlerWeights: { [h2Id]: 1 },
				constant: 0,
			}).status,
		).toBe("refuted");
		expect(minimalSemiflowsAnalyzer.analyze(pairCtx)).toStrictEqual({
			status: "proved",
			semiflows: [],
		});

		// Two handlers in one net get distinct internal slot places (so both appear in handlerBounds).
		const twoHandlersCtx = createAnalysisContext({
			net: {
				places: [aPlace, bPlace],
				transitions: [],
				handlers: [
					{
						id: h1Id,
						variables: {},
						guard: () => true,
						inputs: [{ place: aPlace, expression: () => [null] }],
						variants: {
							v1: { value: unit, domain: [null], outputs: [{ place: bPlace, expression: () => [null] }] },
						},
					},
					h2,
				],
			},
			initial: { [aPlace.id]: [null] },
			maxStates: 20,
		});
		expect(boundednessAnalyzer.analyze(twoHandlersCtx)).toStrictEqual({
			status: "proved",
			bounds: { [aPlace.id]: 1, [bPlace.id]: 1 },
			handlerBounds: { [h1Id]: 1, [h2Id]: 1 },
		});
	});

	test("detects unbounded handler activations and non-final deadlocks with in-flight handlers", () => {
		const sink: Place = { id: placeId("sink"), colourSet: unit };
		const pump: HandlerTransition = {
			id: transitionId("pump"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: {
				ok: { value: unit, domain: [null], outputs: [{ place: sink, expression: () => [null] }] },
			},
		};
		const pumpCtx = createAnalysisContext({
			net: { places: [sink], transitions: [], handlers: [pump] },
			initial: {},
			maxStates: 20,
		});
		const pumpVerdict = boundednessAnalyzer.analyze(pumpCtx);
		expect(pumpVerdict.status).toBe("refuted");
		if (pumpVerdict.status === "refuted") {
			expect(pumpVerdict.target).toStrictEqual({ kind: "handler", handler: pump.id });
			expect(pumpVerdict.pump).toStrictEqual([{ kind: "reserve", transition: pump.id, binding: {} }]);
		}

		// A handler whose variant has empty domain deadlocks while in flight (never final!).
		const stuckPlace: Place = { id: placeId("p"), colourSet: unit };
		const stuck: HandlerTransition = {
			id: transitionId("stuck"),
			variables: {},
			guard: () => true,
			inputs: [{ place: stuckPlace, expression: () => [null] }],
			variants: {
				never: { value: unit, domain: [], outputs: [] },
			},
		};
		const stuckCtx = createAnalysisContext({
			net: { places: [stuckPlace], transitions: [], handlers: [stuck] },
			initial: { [stuckPlace.id]: [null] },
			finals: [[]],
			maxStates: 10,
		});
		expect(deadlockFreedomAnalyzer.analyze(stuckCtx)).toStrictEqual({
			status: "refuted",
			path: [{ kind: "reserve", transition: stuck.id, binding: {} }],
			marking: {},
			inFlight: [{ transition: stuck.id, binding: {} }],
		});
	});
});
