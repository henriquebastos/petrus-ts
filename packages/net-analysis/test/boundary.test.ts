import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Marking, Net, Place, PlainTransition } from "@petrus/petri-net";
import { DEFAULT_VARIANT, placeId, transitionId } from "@petrus/petri-net";
import type { AnalysisContext, BoundaryIncidence, BoundaryInvariant } from "../src/index.ts";
import {
	boundednessAnalyzer,
	checkPlaceInvariant,
	createAnalysisContext,
	deadlockFreedomAnalyzer,
	exploreStateSpace,
	minimalSemiflowsAnalyzer,
	noDeadTransitions,
	noDeadTransitionsAnalyzer,
	placeInvariantsAnalyzer,
} from "../src/index.ts";
import { plainTransition, unitPlace } from "./nets.ts";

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

describe("two-phase boundary analysis for all consuming transitions and source exclusion", () => {
	test("exploreStateSpace rejects explicit variant transitions directly", () => {
		const net: Net = { places: [mutex, done], transitions: [makeLockHandler(["a"])] };
		const initial: Marking = { [mutex.id]: [null] };
		expect(() => exploreStateSpace(net, initial, { maxStates: 10 })).toThrow(
			new RangeError(
				"exploreStateSpace requires a plain net without variant transitions; use createAnalysisContext",
			),
		);
		const emptySpace = exploreStateSpace({ places: [mutex], transitions: [] }, initial, { maxStates: 10 });
		expect(emptySpace.complete).toBe(true);
	});

	test("the search limit keeps the decoded parent even when expansion stops between results", () => {
		const net: Net = { places: [mutex, done], transitions: [makeLockHandler(["first", "second"])] };
		const context = createAnalysisContext({ net, initial: { [mutex.id]: [null] }, maxStates: 3 });
		const graph = context.stateSpace();
		expect(graph.complete).toBe(false);
		expect(graph.maxStates).toBe(3);
		expect(graph.successors).toHaveLength(1);
		expect(graph.parents[2]).toStrictEqual({
			from: 1,
			to: 2,
			step: { kind: "complete", transition: workId, binding: {}, variant: "ok", value: "first" },
		});
		expect(graph.markings[2]).toStrictEqual({ [mutex.id]: [null], [done.id]: ["first"] });
		expect(graph.inFlight[2]).toStrictEqual([]);
	});

	test("an unseen variant stays unknown until a successor witnesses it even if it returns to the initial state", () => {
		const net: Net = { places: [mutex, done], transitions: [makeLockHandler(["first", "second"])] };
		const initial = { [mutex.id]: [null] };
		const partial = createAnalysisContext({ net, initial, maxStates: 3 });
		expect(noDeadTransitionsAnalyzer.analyze(partial)).toStrictEqual({
			status: "unknown",
			reason: "the search stopped at its limit of 3 states before it found every reachable marking",
		});
		const witnessed = createAnalysisContext({ net, initial, maxStates: 4 });
		expect(witnessed.stateSpace().complete).toBe(false);
		expect(noDeadTransitionsAnalyzer.analyze(witnessed)).toStrictEqual({ status: "proved" });
	});

	test("a retained completion witnesses a variant even when its value is not first in the domain", () => {
		const item: Place = { id: placeId("item"), colourSet: text };
		const pick: HandlerTransition = {
			id: transitionId("pick"),
			variables: { old: text },
			guard: () => true,
			inputs: [{ place: item, variables: ["old"] }],
			variants: {
				fruit: {
					value: text,
					domain: ["apple", "pear", "plum"],
					outputs: [{ place: item, expression: (_binding, fruit) => [fruit] }],
				},
			},
		};
		const net: Net = { places: [item], transitions: [pick] };
		const context = createAnalysisContext({ net, initial: { [item.id]: ["apple"] }, maxStates: 3 });
		expect(context.stateSpace().parents[2]?.step).toMatchObject({ kind: "complete", value: "pear" });
		expect(noDeadTransitionsAnalyzer.analyze(context)).toStrictEqual({ status: "proved" });
	});

	test("proves structural invariants and semiflows with [t] terms even when a variant has no finite domain", () => {
		const net: Net = { places: [mutex, done], transitions: [makeLockHandler(undefined)] };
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

	test("models ordinary routing transitions as two-phase and enforces conservation at reservation, completion, and held states", () => {
		const received: Place = { id: placeId("received"), colourSet: unit };
		const cooling: Place = { id: placeId("cooling"), colourSet: unit };
		const routeId = transitionId("auto_approve");
		const route: PlainTransition = {
			id: routeId,
			variables: {},
			guard: () => true,
			inputs: [{ place: received, expression: () => [null] }],
			outputs: [{ place: cooling, expression: () => [null] }],
		};
		const routeIncidence: BoundaryIncidence = {
			places: [received.id, cooling.id],
			changes: new Map(),
			handlerChanges: new Map([
				[
					routeId,
					{
						inputs: new Map([[received.id, -1]]),
						variants: new Map([[DEFAULT_VARIANT, new Map([[cooling.id, 1]])]]),
					},
				],
			]),
		};
		const ctx = createAnalysisContext({
			net: { places: [received, cooling], transitions: [route] },
			initial: { [received.id]: [null] },
			incidence: routeIncidence,
			finals: [[cooling.id]],
		});

		// Omitting [auto_approve] fails at the reserved (in-flight / faulted-held) state.
		expect(checkPlaceInvariant(ctx, { weights: { [received.id]: 1, [cooling.id]: 1 }, constant: 1 })).toStrictEqual({
			status: "refuted",
			path: [{ kind: "reserve", transition: routeId, binding: {} }],
			marking: {},
			inFlight: [{ transition: routeId, binding: {} }],
			sum: 0n,
			expected: 1n,
		});

		// Including [auto_approve] proves both structurally and in semiflows.
		expect(
			checkPlaceInvariant(ctx, {
				weights: { [received.id]: 1, [cooling.id]: 1 },
				handlerWeights: { [routeId]: 1 },
				constant: 1,
			}),
		).toStrictEqual({ status: "proved", method: "structural" });
		expect(minimalSemiflowsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			semiflows: [
				{
					places: new Map([
						[received.id, 1n],
						[cooling.id, 1n],
					]),
					handlers: new Map([[routeId, 1n]]),
				},
			],
		});
		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			bounds: { [received.id]: 1, [cooling.id]: 1 },
			handlerBounds: { [routeId]: 1 },
		});
		expect(deadlockFreedomAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });
	});

	test.each(["#0", "0"])("place %s and its sink retain distinct token and reservation counts", (name) => {
		const inbox = unitPlace(name);
		const sink = plainTransition(name + ":", [[inbox, 1]], []);
		const context = createAnalysisContext({
			net: { places: [inbox], transitions: [sink] },
			initial: { [inbox.id]: [null] },
			incidence: {
				places: [inbox.id],
				changes: new Map(),
				handlerChanges: new Map([
					[sink.id, { inputs: new Map([[inbox.id, -1]]), variants: new Map([[DEFAULT_VARIANT, new Map()]]) }],
				]),
			},
		});
		expect(minimalSemiflowsAnalyzer.analyze(context)).toStrictEqual({ status: "proved", semiflows: [] });
		expect(checkPlaceInvariant(context, { weights: { [inbox.id]: 1 }, constant: 1 })).toStrictEqual({
			status: "refuted",
			path: [{ kind: "reserve", transition: sink.id, binding: {} }],
			marking: {},
			inFlight: [{ transition: sink.id, binding: {} }],
			sum: 0n,
			expected: 1n,
		});
	});

	test("a reservation witnesses a plain transition before its completion", () => {
		const sink: PlainTransition = {
			id: transitionId("release"),
			variables: {},
			guard: () => true,
			inputs: [{ place: mutex, expression: () => [null] }],
			outputs: [],
		};
		const net: Net = { places: [mutex], transitions: [sink] };
		const initial = { [mutex.id]: [null] };
		expect(noDeadTransitionsAnalyzer.analyze(createAnalysisContext({ net, initial, maxStates: 1 })).status).toBe(
			"unknown",
		);
		expect(noDeadTransitionsAnalyzer.analyze(createAnalysisContext({ net, initial, maxStates: 2 }))).toStrictEqual({
			status: "proved",
		});
	});

	test("excludes host sources from automatic exploration, quiescence checks, dead-transition reports, and unbounded pumps", () => {
		const inbox: Place = { id: placeId("inbox"), colourSet: unit };
		const archived: Place = { id: placeId("archived"), colourSet: unit };
		const arrive: HandlerTransition = {
			id: transitionId("arrive"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: {
				event: { value: unit, domain: [null], outputs: [{ place: inbox, expression: () => [null] }] },
			},
		};
		const plainTick: PlainTransition = {
			id: transitionId("tick"),
			variables: {},
			guard: () => true,
			inputs: [],
			outputs: [{ place: inbox, expression: () => [null] }],
		};
		const archive: PlainTransition = {
			id: transitionId("archive"),
			variables: {},
			guard: () => true,
			inputs: [{ place: inbox, expression: () => [null] }],
			outputs: [{ place: archived, expression: () => [null] }],
		};
		const ctx = createAnalysisContext({
			net: { places: [inbox, archived], transitions: [arrive, plainTick, archive] },
			initial: { [inbox.id]: [null] },
			finals: [[archived.id]],
			maxStates: 20,
		});

		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			bounds: { [inbox.id]: 1, [archived.id]: 1 },
			handlerBounds: { [archive.id]: 1 },
		});
		expect(deadlockFreedomAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });

		// Weighting a source in an invariant throws because sources never stay in flight.
		expect(() => checkPlaceInvariant(ctx, { weights: {}, handlerWeights: { [arrive.id]: 1 }, constant: 0 })).toThrow(
			new RangeError("invariant references unknown or non-consuming transition arrive"),
		);
	});

	test("decodes bounds, deadlocks, dead variants, broken invariants, and avoids slot id collisions", () => {
		const collidingSlot: Place = { id: placeId("#h:work"), colourSet: unit };
		const collidingComplete = transitionId("#c:work:ok");
		const startPlace: Place = { id: placeId("start"), colourSet: unit };
		const finishPlace: Place = { id: placeId("finish"), colourSet: unit };
		const dummy: PlainTransition = {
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
			transitions: [dummy, handler],
		};
		const initial: Marking = { [startPlace.id]: [null] };
		const ctx = createAnalysisContext({ net, initial, finals: [[finishPlace.id]], maxStates: 50 });

		expect(boundednessAnalyzer.analyze(ctx)).toStrictEqual({
			status: "proved",
			bounds: { [collidingSlot.id]: 0, [startPlace.id]: 1, [finishPlace.id]: 1 },
			handlerBounds: { [collidingComplete]: 0, [workId]: 1 },
		});
		expect(deadlockFreedomAnalyzer.analyze(ctx)).toStrictEqual({ status: "proved" });
		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "refuted",
			transitions: [collidingComplete],
			variants: [{ handler: workId, variant: "emptyDomain" }],
		});

		const broken = checkPlaceInvariant(ctx, { weights: { [startPlace.id]: 1, [finishPlace.id]: 1 }, constant: 1 });
		expect(broken).toStrictEqual({
			status: "refuted",
			path: [{ kind: "reserve", transition: workId, binding: {} }],
			marking: {},
			inFlight: [{ transition: workId, binding: {} }],
			sum: 0n,
			expected: 1n,
		});

		expect(
			checkPlaceInvariant(ctx, {
				weights: { [startPlace.id]: 1, [finishPlace.id]: 1 },
				handlerWeights: { [workId]: 1 },
				constant: 1,
			}),
		).toStrictEqual({ status: "proved", method: "state-space" });

		expect(() => checkPlaceInvariant(ctx, { weights: {}, handlerWeights: { [workId]: 1.5 }, constant: 0 })).toThrow(
			new RangeError("the weights and the constant of a place invariant must be integers: 1.5"),
		);
		expect(() =>
			checkPlaceInvariant(ctx, { weights: {}, handlerWeights: { [transitionId("ghost")]: 1 }, constant: 0 }),
		).toThrow(new RangeError("invariant references unknown or non-consuming transition ghost"));
	});

	test("handles complete-step counterexamples, shallow-copied contexts, manual contexts, prefix collisions, and dead variants only", () => {
		const hashPlace: Place = { id: placeId("0"), colourSet: unit };
		const hashTransId = transitionId("0");
		const start: Place = { id: placeId("start"), colourSet: unit };
		const out: Place = { id: placeId("out"), colourSet: text };
		const dummy: PlainTransition = {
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
		const net: Net = { places: [hashPlace, start, out], transitions: [dummy, handler] };
		const initial: Marking = { [start.id]: [null] };
		const ctx = createAnalysisContext({ net, initial, finals: [[out.id]], maxStates: 50 });

		expect(noDeadTransitionsAnalyzer.analyze(ctx)).toStrictEqual({
			status: "refuted",
			transitions: [hashTransId],
			variants: [{ handler: workId, variant: "deadVar" }],
		});

		const deadVarOnlyCtx = createAnalysisContext({
			net: { places: [start, out], transitions: [handler] },
			initial,
			finals: [[out.id]],
			maxStates: 50,
		});
		expect(noDeadTransitionsAnalyzer.analyze(deadVarOnlyCtx)).toStrictEqual({
			status: "refuted",
			transitions: [],
			variants: [{ handler: workId, variant: "deadVar" }],
		});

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

		const plainNet: Net = { places: [start], transitions: [] };
		const plainSpace = createAnalysisContext({
			net: plainNet,
			initial: { [start.id]: [null] },
			maxStates: 10,
		}).stateSpace();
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
	});

	test("refuses incomplete handler incidence, translates second-variant and semiflow limit reasons, and prevents handler/column collisions", () => {
		const net: Net = { places: [mutex, done], transitions: [makeLockHandler(["a"])] };
		const initial: Marking = { [mutex.id]: [null] };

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

		const errOnlyNet: Net = { places: [mutex, done], transitions: [makeLockHandler(undefined)] };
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
			net: { places: fanPlaces, transitions: [fanHandler] },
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
		expect(minimalSemiflowsAnalyzer.analyze(fanCtx)).toStrictEqual({
			status: "unknown",
			reason: "Farkas' algorithm needs more than 5 rows at handler work variant ok",
		});

		const aPlace: Place = { id: placeId("a"), colourSet: unit };
		const bPlace: Place = { id: placeId("b"), colourSet: unit };
		const h1Id = transitionId("first");
		const h2Id = transitionId("0:");
		const twoHandlersCtx = createAnalysisContext({
			net: {
				places: [aPlace, bPlace],
				transitions: [
					{
						id: h1Id,
						variables: {},
						guard: () => true,
						inputs: [{ place: aPlace, expression: () => [null] }],
						variants: {
							v1: { value: unit, domain: [null], outputs: [{ place: bPlace, expression: () => [null] }] },
						},
					},
					{
						id: h2Id,
						variables: {},
						guard: () => true,
						inputs: [{ place: bPlace, expression: () => [null] }],
						variants: {
							v2: { value: unit, domain: [null], outputs: [{ place: aPlace, expression: () => [null] }] },
						},
					},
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

	test("detects unbounded consuming handler activations and non-final deadlocks with in-flight handlers", () => {
		const ready: Place = { id: placeId("ready"), colourSet: unit };
		const pump: HandlerTransition = {
			id: transitionId("pump"),
			variables: {},
			guard: () => true,
			inputs: [{ place: ready, expression: () => [null] }],
			variants: {
				ok: {
					value: unit,
					domain: [null],
					outputs: [
						{ place: ready, expression: () => [null] },
						{ place: ready, expression: () => [null] },
					],
				},
			},
		};
		const pumpCtx = createAnalysisContext({
			net: { places: [ready], transitions: [pump] },
			initial: { [ready.id]: [null] },
			maxStates: 30,
		});
		const pumpVerdict = boundednessAnalyzer.analyze(pumpCtx);
		expect(pumpVerdict.status).toBe("refuted");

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
			net: { places: [stuckPlace], transitions: [stuck] },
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

	test("blocks slot aliasing in finals/weights, inconsistent manual contexts, empty reserve deltas, source dead-reports, `$&` labels, and late weight validation", () => {
		const p: Place = { id: placeId("p"), colourSet: unit };
		const q: Place = { id: placeId("q"), colourSet: unit };
		const stuck: HandlerTransition = {
			id: transitionId("stuck"),
			variables: {},
			guard: () => true,
			inputs: [{ place: p, expression: () => [null] }],
			variants: { never: { value: unit, domain: [], outputs: [] } },
		};
		// 1. Naming the private slot id `##0` in finals or weights must not satisfy proper completion or alias the slot.
		const slotCtx = createAnalysisContext({
			net: { places: [p], transitions: [stuck] },
			initial: { [p.id]: [null] },
			finals: [[placeId("##0")]],
			maxStates: 10,
		});
		expect(deadlockFreedomAnalyzer.analyze(slotCtx).status).toBe("refuted");
		expect(checkPlaceInvariant(slotCtx, { weights: { [p.id]: 1, [placeId("##0")]: 1 }, constant: 1 }).status).toBe(
			"refuted",
		);

		// 2. Manual context supplying an atomic state space or wrapped stateSpace still runs consistent two-phase analysis.
		const move: PlainTransition = {
			id: transitionId("move"),
			variables: {},
			guard: () => true,
			inputs: [{ place: p, expression: () => [null] }],
			outputs: [{ place: q, expression: () => [null] }],
		};
		const moveNet: Net = { places: [p, q], transitions: [move] };
		const atomicSpace = exploreStateSpace(moveNet, { [p.id]: [null] }, { maxStates: 10 });
		const manualAtomic: AnalysisContext = {
			net: moveNet,
			initial: { [p.id]: [null] },
			incidence: undefined,
			finals: [[q.id]],
			invariants: [],
			maxStates: 10,
			maxSemiflowRows: 100,
			// @ts-expect-error -- An atomic graph cannot represent the reservations in a context.
			stateSpace: () => atomicSpace,
		};
		expect(checkPlaceInvariant(manualAtomic, { weights: { [p.id]: 1, [q.id]: 1 }, constant: 1 }).status).toBe(
			"refuted",
		);

		const baseCtx = createAnalysisContext({ net: moveNet, initial: { [p.id]: [null] }, maxStates: 10 });
		const wrapped = { ...baseCtx, stateSpace: () => baseCtx.stateSpace() };
		expect(checkPlaceInvariant(wrapped, { weights: { [q.id]: 1 }, constant: 0 }).status).toBe("refuted");

		const sink: PlainTransition = {
			id: transitionId("sink"),
			variables: {},
			guard: () => true,
			inputs: [{ place: p, expression: () => [null] }],
			outputs: [],
		};
		// Shallow copy overriding initial does not reuse stale cached exploration from baseCtx.
		const emptyCtx = createAnalysisContext({ net: { places: [p], transitions: [sink] }, initial: {}, maxStates: 10 });
		expect(checkPlaceInvariant(emptyCtx, { weights: { [p.id]: 1 }, constant: 0 }).status).toBe("proved");
		const overriddenInitial = { ...emptyCtx, initial: { [p.id]: [null] } };
		expect(checkPlaceInvariant(overriddenInitial, { weights: { [p.id]: 1 }, constant: 0 }).status).toBe("refuted");

		// 3. A consuming sink requires negative integer input deltas for structural proofs.
		for (const delta of [undefined, Number.NaN, 0, 1]) {
			const inputs = new Map(delta === undefined ? [] : [[p.id, delta]]);
			const badSinkCtx = createAnalysisContext({
				net: { places: [p], transitions: [sink] },
				initial: { [p.id]: [null] },
				incidence: {
					places: [p.id],
					changes: new Map(),
					handlerChanges: new Map([[sink.id, { inputs, variants: new Map([[DEFAULT_VARIANT, new Map()]]) }]]),
				},
				maxStates: 10,
			});
			expect(minimalSemiflowsAnalyzer.analyze(badSinkCtx).status).toBe("unknown");
			expect(checkPlaceInvariant(badSinkCtx, { weights: { [p.id]: 1 }, constant: 1 }).status).toBe("refuted");
		}

		// 4. Direct noDeadTransitions excludes sources.
		const tick: PlainTransition = {
			id: transitionId("tick"),
			variables: {},
			guard: () => true,
			inputs: [],
			outputs: [{ place: p, expression: () => [null] }],
		};
		const directSpace = exploreStateSpace(
			{ places: [p, q], transitions: [tick, move] },
			{ [p.id]: [null] },
			{ maxStates: 10 },
		);
		expect(noDeadTransitions(directSpace)).toStrictEqual({ status: "proved" });

		// 5. Replacement labels containing `$&` are inserted literally.
		const dollarId = transitionId("pay$&now");
		const dollarHandler: HandlerTransition = {
			id: dollarId,
			variables: {},
			guard: () => true,
			inputs: [{ place: p, expression: () => [null] }],
			variants: { "ok$&1": { value: text, outputs: [{ place: q, expression: () => [null] }] } },
		};
		const dollarCtx = createAnalysisContext({
			net: { places: [p, q], transitions: [dollarHandler] },
			initial: { [p.id]: [null] },
			incidence: {
				places: [p.id, q.id],
				changes: new Map(),
				handlerChanges: new Map([
					[dollarId, { inputs: new Map([[p.id, -1]]), variants: new Map([["ok$&1", new Map([[q.id, 1]])]]) }],
				]),
			},
		});
		expect(checkPlaceInvariant(dollarCtx, { weights: { [q.id]: 1 }, constant: 0 })).toStrictEqual({
			status: "unknown",
			reason: "handler pay$&now variant ok$&1 has no finite domain for state-space exploration",
			structuralReason: "handler pay$&now variant ok$&1 changes the sum by 1",
		});

		// 6. Invalid place weights and constants throw eagerly even with unenumerable variants and no incidence.
		const unenumerableNoInc = createAnalysisContext({
			net: { places: [p, q], transitions: [dollarHandler] },
			initial: { [p.id]: [null] },
		});
		const invalidHalf = new RangeError("the weights and the constant of a place invariant must be integers: 0.5");
		expect(() => checkPlaceInvariant(unenumerableNoInc, { weights: { [p.id]: 0.5 }, constant: 1 })).toThrow(
			invalidHalf,
		);
		expect(() => checkPlaceInvariant(unenumerableNoInc, { weights: { [p.id]: 1 }, constant: 0.5 })).toThrow(
			invalidHalf,
		);
	});
});
