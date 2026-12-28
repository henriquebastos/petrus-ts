import type {
	HandlerVariant,
	InputArc,
	Marking,
	Net,
	Place,
	PlaceId,
	OutputArc,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { isHandlerTransition, tokensAt } from "@petrus/petri-net";
import { boundedness } from "./boundedness.ts";
import type {
	BoundaryBounded,
	BoundaryDeadlock,
	BoundaryDeadTransitions,
	BoundaryIncidence,
	BoundaryInvariant,
	BoundaryInvariantBroken,
	BoundarySemiflows,
	BoundaryStateSpace,
	BoundaryUnbounded,
	CompiledBoundary,
	EncodedIncidence,
	HandlerIncidence,
} from "./boundary.ts";
import {
	compileBoundary,
	decodeBoundedness,
	decodeDeadlock,
	decodeInvariantBroken,
	decodeSemiflows,
	decodeStateSpace,
	encodeIncidence,
	encodeInvariant,
	formatStructuralReason,
} from "./boundary.ts";
import type { NoDeadTransition } from "./dead-transitions.ts";
import { noDeadBoundaryTransitions } from "./dead-transitions.ts";
import type { NoDeadlock } from "./deadlock.ts";
import { deadlockFreedom } from "./deadlock.ts";
import { placeInvariant } from "./invariant.ts";
import type { Unknown } from "./proof.ts";
import { minimalSemiflows } from "./semiflows.ts";
import type { StateSpace } from "./state-space.ts";
import { cloneMarking, cloneToken, exploreStateSpace } from "./state-space.ts";
import { structuralInvariant } from "./structural.ts";

const defaultMaxStates = 10_000;
const defaultMaxSemiflowRows = 1000;

/**
 * Inputs for creating a shared `AnalysisContext`. Only `net` and `initial` are required; structural inputs
 * (`incidence`, `finals`, `invariants`) and search limits (`maxStates`, `maxSemiflowRows`) are optional so callers
 * supply only what their analyzers need.
 */
export type AnalysisInput = {
	readonly net: Net;
	readonly initial: Marking;
	readonly incidence?: BoundaryIncidence | undefined;
	readonly finals?: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants?: readonly BoundaryInvariant[] | undefined;
	readonly maxStates?: number | undefined;
	readonly maxSemiflowRows?: number | undefined;
};

/**
 * Shared pure context passed to every `NetAnalyzer`. State-space exploration is lazy and cached: structural
 * analyzers never trigger it, and multiple state-space analyzers share one exploration without redundant work.
 */
export type AnalysisContext = {
	readonly net: Net;
	readonly initial: Marking;
	readonly incidence: BoundaryIncidence | undefined;
	readonly finals: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants: readonly BoundaryInvariant[];
	readonly maxStates: number;
	readonly maxSemiflowRows: number;
	readonly stateSpace: () => BoundaryStateSpace;
};

/** A decoupled, composable mathematical analysis over a shared `AnalysisContext`. */
export type NetAnalyzer<TResult = unknown, TId extends string = string> = {
	readonly id: TId;
	readonly analyze: (context: AnalysisContext) => TResult;
};

/** One analyzer's output from `runAnalyzers`. */
export type AnalysisResult<TResult = unknown, TId extends string = string> = {
	readonly id: TId;
	readonly result: TResult;
};

/** The `AnalysisResult` type produced by one `NetAnalyzer`. */
export type AnalyzerOutput<TAnalyzer> =
	TAnalyzer extends NetAnalyzer<infer TResult, infer TId> ? AnalysisResult<TResult, TId> : never;

/** Tuple or array of `AnalysisResult`s matching each analyzer in `TAnalyzers` by position. */
export type AnalyzerOutputs<TAnalyzers extends readonly NetAnalyzer[]> = {
	readonly [K in keyof TAnalyzers]: AnalyzerOutput<TAnalyzers[K]>;
};

/** How a place invariant was proved: by the incidence matrix alone, or on the state space. */
export type InvariantProofMethod = "structural" | "state-space";

/** A place invariant proved either structurally (w·C = 0) or on every reachable marking of the state space. */
export type InvariantProved = {
	readonly status: "proved";
	readonly method: InvariantProofMethod;
};

/** A place invariant that neither the incidence matrix nor the state space could decide. */
export type InvariantUnknown = Unknown & {
	readonly structuralReason: string | undefined;
};

/** Outcome of checking one boundary invariant against an `AnalysisContext`. */
export type InvariantVerdict = InvariantProved | BoundaryInvariantBroken | InvariantUnknown;

/** Union of verdicts produced by `defaultAnalyzers`. */
export type BuiltInVerdict =
	| BoundaryBounded
	| BoundaryUnbounded
	| NoDeadlock
	| BoundaryDeadlock
	| NoDeadTransition
	| BoundaryDeadTransitions
	| BoundarySemiflows
	| Unknown
	| readonly InvariantVerdict[];

type InternalContext = {
	readonly net: Net;
	readonly initial: Marking;
	readonly incidence: BoundaryIncidence | undefined;
	readonly maxStates: number;
	readonly compiled: CompiledBoundary;
	readonly encodedIncidence: EncodedIncidence | undefined;
	readonly explore: () => StateSpace;
};

const internalsByStateSpace = new WeakMap<AnalysisContext["stateSpace"], InternalContext>();
const internalsByContext = new WeakMap<AnalysisContext, InternalContext>();

function matchesInternal(
	context: AnalysisContext,
	candidate: InternalContext | undefined,
): candidate is InternalContext {
	return (
		candidate?.net === context.net &&
		candidate.initial === context.initial &&
		candidate.incidence === context.incidence &&
		candidate.maxStates === context.maxStates
	);
}

function internalOf(context: AnalysisContext): InternalContext {
	const bySpace = internalsByStateSpace.get(context.stateSpace);
	if (matchesInternal(context, bySpace)) {
		return bySpace;
	}
	const byContext = internalsByContext.get(context);
	if (matchesInternal(context, byContext)) {
		return byContext;
	}
	const compiled = compileBoundary(snapshotNet(context.net));
	const initial = cloneMarking(context.initial);
	const maxStates = context.maxStates;
	const created: InternalContext = {
		net: context.net,
		initial: context.initial,
		incidence: context.incidence,
		maxStates,
		compiled,
		encodedIncidence: encodeIncidence(compiled, snapshotIncidence(context.incidence)),
		explore: sharedSearch(compiled, initial, maxStates),
	};
	internalsByContext.set(context, created);
	return created;
}

function sharedSearch(compiled: CompiledBoundary, initial: Marking, maxStates: number): () => StateSpace {
	let cached: StateSpace | undefined;
	return () => {
		if (compiled.unenumerableReason !== undefined) {
			throw new RangeError(compiled.unenumerableReason);
		}
		cached ??= exploreStateSpace(compiled.plainNet, initial, { maxStates });
		return cached;
	};
}

/** Snapshots the inputs and shares one lazy search and one authored view across analyzers. */
export function createAnalysisContext(input: AnalysisInput): AnalysisContext {
	const net = snapshotNet(input.net);
	const initial = cloneMarking(input.initial);
	const incidence = snapshotIncidence(input.incidence);
	const finals = snapshotFinals(input.finals);
	const invariants = snapshotInvariants(input.invariants);
	const maxStates = input.maxStates ?? defaultMaxStates;
	const maxSemiflowRows = input.maxSemiflowRows ?? defaultMaxSemiflowRows;
	const compiled = compileBoundary(net);
	const encodedIncidence = encodeIncidence(compiled, incidence);
	const explore = sharedSearch(compiled, initial, maxStates);
	let view: BoundaryStateSpace | undefined;
	const context: AnalysisContext = {
		net,
		initial,
		incidence,
		finals,
		invariants,
		maxStates,
		maxSemiflowRows,
		stateSpace: () => {
			view ??= decodeStateSpace(net, compiled, explore());
			return view;
		},
	};
	internalsByStateSpace.set(context.stateSpace, {
		net,
		initial,
		incidence,
		maxStates,
		compiled,
		encodedIncidence,
		explore,
	});
	return context;
}

function snapshotNet(net: Net): Net {
	const places = new Map<Place, Place>();
	const snappedPlaces = net.places.map((place) => clonePlace(place, places));
	const transitions = Array.from(net.transitions.values(), (transition) => cloneTransition(transition, places));
	return { places: snappedPlaces, transitions };
}

function clonePlace(place: Place, seen: Map<Place, Place>): Place {
	const existing = seen.get(place);
	if (existing !== undefined) {
		return existing;
	}
	const copy: Place = { id: place.id, colourSet: place.colourSet };
	seen.set(place, copy);
	return copy;
}

/** Capture the method and receiver without invoking a callback's own bind property. */
function method<A extends unknown[], R>(receiver: object, fn: (...args: A) => R): (...args: A) => R {
	return (...args) => Reflect.apply(fn, receiver, args);
}

function cloneTransition(transition: Transition, places: Map<Place, Place>): Transition {
	const common = {
		id: transition.id,
		variables: { ...transition.variables },
		guard: method(transition, transition.guard),
		inputs: Array.from(transition.inputs.values(), (arc) => cloneInputArc(arc, places)),
		...(transition.joinKeys === undefined ? {} : { joinKeys: cloneJoinKeys(transition.joinKeys) }),
		...cloneTests(transition, places),
	};
	if (!isHandlerTransition(transition)) return { ...common, outputs: cloneOutputs(transition.outputs, places) };
	const variants = Object.fromEntries(
		Object.entries(transition.variants).map(([name, variant]) => [name, cloneVariant(variant, places)]),
	);
	return { ...common, variants };
}

function cloneTests(transition: Transition, places: Map<Place, Place>): Pick<Transition, "reads" | "inhibitors"> {
	return {
		...(transition.reads === undefined
			? {}
			: { reads: Array.from(transition.reads.values(), (arc) => cloneInputArc(arc, places)) }),
		...(transition.inhibitors === undefined ? {} : { inhibitors: cloneOutputs(transition.inhibitors, places) }),
	};
}

function cloneOutputs(arcs: readonly OutputArc[], places: Map<Place, Place>): readonly OutputArc[] {
	return Array.from(arcs.values(), (arc) => ({
		place: clonePlace(arc.place, places),
		expression: method(arc, arc.expression),
	}));
}

function cloneVariant(variant: HandlerVariant, places: Map<Place, Place>): HandlerVariant {
	const outputs = Array.from(variant.outputs.values(), (arc) => ({
		place: clonePlace(arc.place, places),
		expression: method(arc, arc.expression),
	}));
	return variant.domain === undefined
		? { value: variant.value, outputs }
		: { value: variant.value, domain: variant.domain.map((token) => cloneToken(token)), outputs };
}

function cloneJoinKeys(
	joinKeys: Partial<Record<string, (value: Token) => string>>,
): Partial<Record<string, (value: Token) => string>> {
	return Object.fromEntries(
		Object.entries(joinKeys).flatMap(([name, fn]) =>
			fn === undefined ? [] : [[name, method(joinKeys, fn)] as const],
		),
	);
}

function cloneInputArc(arc: InputArc, places: Map<Place, Place>): InputArc {
	const place = clonePlace(arc.place, places);
	return arc.variables === undefined
		? { place, expression: method(arc, arc.expression) }
		: { place, variables: [...arc.variables.values()] };
}

function snapshotIncidence(incidence: BoundaryIncidence | undefined): BoundaryIncidence | undefined {
	if (incidence === undefined) {
		return undefined;
	}
	const places = [...incidence.places];
	const changes = new Map([...incidence.changes].map(([transition, delta]) => [transition, new Map(delta)]));
	if (incidence.handlerChanges === undefined) {
		return { places, changes };
	}
	const handlerChanges = new Map<TransitionId, HandlerIncidence>(
		[...incidence.handlerChanges].map(([handler, spec]) => [
			handler,
			{
				inputs: new Map(spec.inputs),
				variants: new Map([...spec.variants].map(([name, delta]) => [name, new Map(delta)])),
			},
		]),
	);
	return { places, changes, handlerChanges };
}

function snapshotFinals(
	finals: readonly (readonly PlaceId[])[] | undefined,
): readonly (readonly PlaceId[])[] | undefined {
	return finals?.map((alternative) => [...alternative]);
}

function snapshotInvariants(invariants: readonly BoundaryInvariant[] | undefined): readonly BoundaryInvariant[] {
	return invariants === undefined
		? []
		: invariants.map((invariant) =>
				invariant.handlerWeights === undefined
					? { weights: { ...invariant.weights }, constant: invariant.constant }
					: {
							weights: { ...invariant.weights },
							handlerWeights: { ...invariant.handlerWeights },
							constant: invariant.constant,
						},
			);
}

/**
 * Whether `marking` satisfies van der Aalst's proper completion for one of `finals`: every place in the matched
 * alternative must exist in `places` and hold at least one token, and every other place in `places` must be empty.
 */
export function isFinalMarking(
	finals: readonly (readonly PlaceId[])[] | undefined,
	places: readonly PlaceId[],
	marking: Marking,
): boolean {
	const known = new Set(places);
	const meets = (alternative: readonly PlaceId[]): boolean =>
		alternative.every((place) => known.has(place)) &&
		places.every((place) => alternative.includes(place) === tokensAt(marking, place).length > 0);
	return finals?.some(meets) === true;
}

/**
 * Checks one boundary invariant against `context`. When `context.incidence` is present, tries `structuralInvariant`
 * first so an invariant kept by every transition and handler is proved without exploring the state space; otherwise
 * falls back to `placeInvariant` on the shared state space.
 */
export function checkPlaceInvariant(context: AnalysisContext, invariant: BoundaryInvariant): InvariantVerdict {
	const { compiled, encodedIncidence, explore } = internalOf(context);
	const encoded = encodeInvariant(compiled, invariant);
	const structural = tryStructuralInvariant(encodedIncidence, context.initial, encoded);
	if (structural.proved) {
		return { status: "proved", method: "structural" };
	}
	if (compiled.unenumerableReason !== undefined) {
		return { status: "unknown", reason: compiled.unenumerableReason, structuralReason: structural.reason };
	}
	return stateSpaceInvariant(compiled, explore(), encoded, structural.reason);
}

function tryStructuralInvariant(
	encodedIncidence: ReturnType<typeof encodeIncidence>,
	initial: Marking,
	encoded: ReturnType<typeof encodeInvariant>,
): { readonly proved: boolean; readonly reason: string | undefined } {
	if (encodedIncidence === undefined) {
		return { proved: false, reason: undefined };
	}
	const verdict = structuralInvariant(encodedIncidence.incidence, initial, encoded);
	if (verdict.status === "proved") {
		return { proved: true, reason: undefined };
	}
	return { proved: false, reason: formatStructuralReason(verdict.reason, encodedIncidence.columnLabels) };
}

function stateSpaceInvariant(
	compiled: CompiledBoundary,
	space: StateSpace,
	invariant: ReturnType<typeof encodeInvariant>,
	structuralReason: string | undefined,
): InvariantVerdict {
	const verdict = placeInvariant(space, invariant);
	switch (verdict.status) {
		case "proved":
			return { status: "proved", method: "state-space" };
		case "refuted":
			return decodeInvariantBroken(compiled, verdict);
		case "unknown":
			return { status: "unknown", reason: verdict.reason, structuralReason };
	}
}

/**
 * Runs `analyzers` in order against a shared `AnalysisContext`, preserving each analyzer's literal `id` and result
 * type even for heterogeneous analyzer tuples.
 */
export function runAnalyzers<const TAnalyzers extends readonly NetAnalyzer[]>(
	context: AnalysisContext,
	analyzers: TAnalyzers,
): AnalyzerOutputs<TAnalyzers>;
export function runAnalyzers(context: AnalysisContext, analyzers: readonly NetAnalyzer[]): readonly AnalysisResult[] {
	return analyzers.map((analyzer) => ({ id: analyzer.id, result: analyzer.analyze(context) }));
}

/** Checks whether every place and handler counter has a finite token bound on the shared state space. */
export const boundednessAnalyzer: NetAnalyzer<BoundaryBounded | BoundaryUnbounded | Unknown, "boundedness"> = {
	id: "boundedness",
	analyze: (context) => {
		const { compiled, explore } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		const verdict = boundedness(explore());
		return verdict.status === "unknown" ? verdict : decodeBoundedness(compiled, verdict);
	},
};

/** Checks whether every reachable dead marking satisfies `context.finals` with empty `inFlight` (proper completion). */
export const deadlockFreedomAnalyzer: NetAnalyzer<NoDeadlock | BoundaryDeadlock | Unknown, "deadlock-freedom"> = {
	id: "deadlock-freedom",
	analyze: (context) => {
		const { compiled, explore } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		const allPlaces = compiled.plainNet.places.map(({ id }) => id);
		const verdict = deadlockFreedom(explore(), (marking) =>
			isFinalCompiledMarking(context.finals, compiled.authoredPlaces, allPlaces, marking),
		);
		return verdict.status === "unknown" ? verdict : decodeDeadlock(compiled, verdict);
	},
};

function isFinalCompiledMarking(
	finals: readonly (readonly PlaceId[])[] | undefined,
	authoredPlaces: ReadonlySet<PlaceId>,
	allPlaces: readonly PlaceId[],
	marking: Marking,
): boolean {
	return (
		finals?.some(
			(alternative) =>
				alternative.every((place) => authoredPlaces.has(place)) &&
				allPlaces.every((place) => alternative.includes(place) === tokensAt(marking, place).length > 0),
		) === true
	);
}

/** Checks whether every consuming transition and explicit variant occurs on at least one edge of the state space. */
export const noDeadTransitionsAnalyzer: NetAnalyzer<
	NoDeadTransition | BoundaryDeadTransitions | Unknown,
	"no-dead-transitions"
> = {
	id: "no-dead-transitions",
	analyze: (context) => {
		const { compiled, explore } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		return noDeadBoundaryTransitions(compiled, explore());
	},
};

/** Checks every invariant in `context.invariants`, trying structural proof first and falling back to the state space. */
export const placeInvariantsAnalyzer: NetAnalyzer<readonly InvariantVerdict[], "place-invariants"> = {
	id: "place-invariants",
	analyze: (context) => context.invariants.map((invariant) => checkPlaceInvariant(context, invariant)),
};

/** Finds every minimal P-semiflow from `context.incidence` (over places and handler counters) without state-space search. */
export const minimalSemiflowsAnalyzer: NetAnalyzer<BoundarySemiflows | Unknown, "minimal-semiflows"> = {
	id: "minimal-semiflows",
	analyze: (context) => {
		const { compiled, encodedIncidence } = internalOf(context);
		if (encodedIncidence === undefined) {
			return { status: "unknown", reason: "no incidence matrix is available" };
		}
		const verdict = minimalSemiflows(encodedIncidence.incidence, { maxRows: context.maxSemiflowRows });
		return verdict.status === "unknown"
			? { status: "unknown", reason: formatStructuralReason(verdict.reason, encodedIncidence.columnLabels) }
			: decodeSemiflows(compiled, verdict);
	},
};

/** The built-in mathematical analyzers in default pipeline order. */
export const defaultAnalyzers: readonly [
	typeof boundednessAnalyzer,
	typeof deadlockFreedomAnalyzer,
	typeof noDeadTransitionsAnalyzer,
	typeof placeInvariantsAnalyzer,
	typeof minimalSemiflowsAnalyzer,
] = [
	boundednessAnalyzer,
	deadlockFreedomAnalyzer,
	noDeadTransitionsAnalyzer,
	placeInvariantsAnalyzer,
	minimalSemiflowsAnalyzer,
];
