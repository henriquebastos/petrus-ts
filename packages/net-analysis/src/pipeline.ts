import type {
	Binding,
	HandlerTransition,
	HandlerVariant,
	InputArc,
	Marking,
	Net,
	Place,
	PlaceId,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { tokensAt } from "@petrus/petri-net";
import { boundedness } from "./boundedness.ts";
import type {
	BoundaryBounded,
	BoundaryDeadlock,
	BoundaryDeadTransitions,
	BoundaryIncidence,
	BoundaryInvariant,
	BoundaryInvariantBroken,
	BoundarySemiflows,
	BoundaryUnbounded,
	CompiledBoundary,
	EncodedIncidence,
	HandlerIncidence,
} from "./boundary.ts";
import {
	compileBoundary,
	decodeBoundedness,
	decodeDeadlock,
	decodeDeadTransitions,
	decodeInvariantBroken,
	decodeSemiflows,
	encodeIncidence,
	encodeInvariant,
	formatStructuralReason,
} from "./boundary.ts";
import type { NoDeadTransition } from "./dead-transitions.ts";
import { noDeadTransitions } from "./dead-transitions.ts";
import type { NoDeadlock } from "./deadlock.ts";
import { deadlockFreedom } from "./deadlock.ts";
import { placeInvariant } from "./invariant.ts";
import type { Unknown } from "./proof.ts";
import { minimalSemiflows } from "./semiflows.ts";
import type { Edge, StateSpace } from "./state-space.ts";
import { cloneMarking, cloneToken, exploreStateSpace, markingKey } from "./state-space.ts";
import { structuralInvariant } from "./structural.ts";

const defaultMaxStates = 10_000;
const defaultMaxSemiflowRows = 1000;

/**
 * Inputs for creating a shared `AnalysisContext`. Only `net` and `initial` are required; structural inputs
 * (`incidence`, `finals`, `invariants`), search limits (`maxStates`, `maxSemiflowRows`) and a pre-explored
 * `stateSpace` (for plain nets without handlers) are optional so callers supply only what their analyzers need.
 */
export type AnalysisInput = {
	readonly net: Net;
	readonly initial: Marking;
	readonly incidence?: BoundaryIncidence | undefined;
	readonly finals?: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants?: readonly BoundaryInvariant[] | undefined;
	readonly stateSpace?: StateSpace | undefined;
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
	readonly stateSpace: () => StateSpace;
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
	readonly compiled: CompiledBoundary;
	readonly encodedIncidence: EncodedIncidence | undefined;
};

const internals = new WeakMap<AnalysisContext["stateSpace"], InternalContext>();

function internalOf(context: AnalysisContext): InternalContext {
	const existing = internals.get(context.stateSpace);
	if (existing !== undefined) {
		return existing;
	}
	const compiled = compileBoundary(context.net);
	return {
		compiled,
		encodedIncidence: encodeIncidence(compiled, context.incidence),
	};
}

/**
 * Builds a shared `AnalysisContext` with lazy, memoized state-space exploration. All mutable container inputs (`net`
 * structure including `handlers`, `initial`, `incidence`, `finals`, `invariants` and any supplied `stateSpace`) are
 * snapshotted eagerly so later container mutations cannot invalidate cached proofs.
 */
export function createAnalysisContext(input: AnalysisInput): AnalysisContext {
	const { net: rawNet, stateSpace: supplied } = input;
	const net = snapshotNet(rawNet);
	const initial = cloneMarking(input.initial);
	const incidence = snapshotIncidence(input.incidence);
	const finals = snapshotFinals(input.finals);
	const invariants = snapshotInvariants(input.invariants);
	const maxStates = resolveMaxStates(input);
	const maxSemiflowRows = input.maxSemiflowRows ?? defaultMaxSemiflowRows;
	let cached = snapshotStateSpace(supplied, rawNet, net, initial, maxStates);
	const compiled = compileBoundary(net);
	const encodedIncidence = encodeIncidence(compiled, incidence);
	const context: AnalysisContext = {
		net,
		initial,
		incidence,
		finals,
		invariants,
		maxStates,
		maxSemiflowRows,
		stateSpace: () => {
			if (compiled.unenumerableReason !== undefined) {
				throw new RangeError(compiled.unenumerableReason);
			}
			cached ??= exploreStateSpace(compiled.plainNet, initial, { maxStates });
			return cached;
		},
	};
	internals.set(context.stateSpace, { compiled, encodedIncidence });
	return context;
}

function resolveMaxStates(input: AnalysisInput): number {
	return input.maxStates ?? input.stateSpace?.maxStates ?? defaultMaxStates;
}

function snapshotNet(net: Net): Net {
	const places = new Map<Place, Place>();
	const snappedPlaces = net.places.map((place) => clonePlace(place, places));
	const transitions = net.transitions.map((transition) => cloneTransition(transition, places));
	if (net.handlers === undefined) {
		return { places: snappedPlaces, transitions };
	}
	return {
		places: snappedPlaces,
		transitions,
		handlers: net.handlers.map((handler) => cloneHandler(handler, places)),
	};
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

function cloneTransition(transition: Transition, places: Map<Place, Place>): Transition {
	const variables = { ...transition.variables };
	const guard = transition.guard.bind(transition);
	const inputs = transition.inputs.map((arc) => cloneInputArc(arc, places));
	const outputs = transition.outputs.map((arc) => ({
		place: clonePlace(arc.place, places),
		expression: arc.expression.bind(arc),
	}));
	return transition.joinKeys === undefined
		? { id: transition.id, variables, guard, inputs, outputs }
		: { id: transition.id, variables, guard, joinKeys: cloneJoinKeys(transition.joinKeys), inputs, outputs };
}

function cloneHandler(handler: HandlerTransition, places: Map<Place, Place>): HandlerTransition {
	const variables = { ...handler.variables };
	const guard = handler.guard.bind(handler);
	const inputs = handler.inputs.map((arc) => cloneInputArc(arc, places));
	const variants = Object.fromEntries(
		Object.entries(handler.variants).map(([name, variant]) => [name, cloneVariant(variant, places)]),
	);
	return handler.joinKeys === undefined
		? { id: handler.id, variables, guard, inputs, variants }
		: { id: handler.id, variables, guard, joinKeys: cloneJoinKeys(handler.joinKeys), inputs, variants };
}

function cloneVariant(variant: HandlerVariant, places: Map<Place, Place>): HandlerVariant {
	const outputs = variant.outputs.map((arc) => ({
		place: clonePlace(arc.place, places),
		expression: arc.expression.bind(arc),
	}));
	return variant.domain === undefined
		? { value: variant.value, outputs }
		: { value: variant.value, domain: variant.domain.map((token) => cloneToken(token)), outputs };
}

function cloneJoinKeys(
	joinKeys: Partial<Record<string, (value: Token) => string>>,
): Partial<Record<string, (value: Token) => string>> {
	return Object.fromEntries(
		Object.entries(joinKeys).flatMap(([name, fn]) => (fn === undefined ? [] : [[name, fn.bind(joinKeys)] as const])),
	);
}

function cloneInputArc(arc: InputArc, places: Map<Place, Place>): InputArc {
	const place = clonePlace(arc.place, places);
	return arc.variables === undefined
		? { place, expression: arc.expression.bind(arc) }
		: { place, variables: [...arc.variables] };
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

function cloneBinding(binding: Binding): Binding {
	return Object.fromEntries(Object.entries(binding).map(([name, token]) => [name, cloneToken(token)]));
}

function cloneEdge(edge: Edge, seen: Map<Edge, Edge>): Edge {
	const existing = seen.get(edge);
	if (existing !== undefined) {
		return existing;
	}
	const copy: Edge = {
		from: edge.from,
		element: { transition: edge.element.transition, binding: cloneBinding(edge.element.binding) },
		to: edge.to,
	};
	seen.set(edge, copy);
	return copy;
}

function snapshotStateSpace(
	space: StateSpace | undefined,
	rawNet: Net,
	snappedNet: Net,
	initial: Marking,
	maxStates: number,
): StateSpace | undefined {
	if (space === undefined) {
		return undefined;
	}
	if ((rawNet.handlers?.length ?? 0) > 0) {
		throw new RangeError("stateSpace cannot be pre-supplied for a net with handlers");
	}
	validateStateSpace(space, rawNet, initial, maxStates);
	const edges = new Map<Edge, Edge>();
	return {
		net: snappedNet,
		markings: space.markings.map(cloneMarking),
		parents: space.parents.map((edge) => (edge === undefined ? undefined : cloneEdge(edge, edges))),
		successors: space.successors.map((list) => list.map((edge) => cloneEdge(edge, edges))),
		complete: space.complete,
		maxStates: space.maxStates,
	};
}

function validateStateSpace(space: StateSpace, net: Net, initial: Marking, maxStates: number): void {
	if (space.net !== net) {
		throw new RangeError("stateSpace must be explored from the same net");
	}
	validateInitialMarking(space.markings[0], initial);
	validateStateSpaceLimits(space);
	if (space.maxStates !== maxStates) {
		throw new RangeError(
			`maxStates (${String(maxStates)}) must match stateSpace.maxStates (${String(space.maxStates)})`,
		);
	}
}

function validateInitialMarking(root: Marking | undefined, initial: Marking): void {
	if (root === undefined || markingKey(root) !== markingKey(initial)) {
		throw new RangeError("stateSpace initial marking must match context initial marking");
	}
}

function validateStateSpaceLimits(space: StateSpace): void {
	if (!Number.isSafeInteger(space.maxStates) || space.maxStates < 1) {
		throw new RangeError(`stateSpace.maxStates must be a positive integer, not ${String(space.maxStates)}`);
	}
	if (space.markings.length > space.maxStates) {
		throw new RangeError(
			`stateSpace has ${String(space.markings.length)} markings, exceeding stateSpace.maxStates (${String(space.maxStates)})`,
		);
	}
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
	const { compiled, encodedIncidence } = internalOf(context);
	const encoded = encodeInvariant(compiled, invariant);
	const structural = tryStructuralInvariant(encodedIncidence, context.initial, encoded);
	if (structural.proved) {
		return { status: "proved", method: "structural" };
	}
	if (compiled.unenumerableReason !== undefined) {
		return { status: "unknown", reason: compiled.unenumerableReason, structuralReason: structural.reason };
	}
	return stateSpaceInvariant(compiled, context.stateSpace(), encoded, structural.reason);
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
		const { compiled } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		const verdict = boundedness(context.stateSpace());
		return verdict.status === "unknown" ? verdict : decodeBoundedness(compiled, verdict);
	},
};

/** Checks whether every reachable dead marking satisfies `context.finals` with empty `inFlight` (proper completion). */
export const deadlockFreedomAnalyzer: NetAnalyzer<NoDeadlock | BoundaryDeadlock | Unknown, "deadlock-freedom"> = {
	id: "deadlock-freedom",
	analyze: (context) => {
		const { compiled } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		const places = compiled.plainNet.places.map(({ id }) => id);
		const verdict = deadlockFreedom(context.stateSpace(), (marking) =>
			isFinalMarking(context.finals, places, marking),
		);
		return verdict.status === "unknown" ? verdict : decodeDeadlock(compiled, verdict);
	},
};

/** Checks whether every transition, handler, and handler variant occurs on at least one edge of the state space. */
export const noDeadTransitionsAnalyzer: NetAnalyzer<
	NoDeadTransition | BoundaryDeadTransitions | Unknown,
	"no-dead-transitions"
> = {
	id: "no-dead-transitions",
	analyze: (context) => {
		const { compiled } = internalOf(context);
		if (compiled.unenumerableReason !== undefined) {
			return { status: "unknown", reason: compiled.unenumerableReason };
		}
		const verdict = noDeadTransitions(context.stateSpace());
		return verdict.status === "unknown" ? verdict : decodeDeadTransitions(compiled, verdict);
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
