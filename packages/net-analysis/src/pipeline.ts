import type { Binding, InputArc, Marking, Net, Place, PlaceId, Token, Transition } from "@petrus/petri-net";
import { tokensAt } from "@petrus/petri-net";
import type { Bounded, Unbounded } from "./boundedness.ts";
import { boundedness } from "./boundedness.ts";
import type { DeadTransitions, NoDeadTransition } from "./dead-transitions.ts";
import { noDeadTransitions } from "./dead-transitions.ts";
import type { Deadlock, NoDeadlock } from "./deadlock.ts";
import { deadlockFreedom } from "./deadlock.ts";
import type { InvariantBroken, PlaceInvariant } from "./invariant.ts";
import { placeInvariant } from "./invariant.ts";
import type { Unknown } from "./proof.ts";
import type { Semiflows } from "./semiflows.ts";
import { minimalSemiflows } from "./semiflows.ts";
import type { Edge, StateSpace } from "./state-space.ts";
import { cloneMarking, cloneToken, exploreStateSpace, markingKey } from "./state-space.ts";
import type { Incidence } from "./structural.ts";
import { structuralInvariant } from "./structural.ts";

const defaultMaxStates = 10_000;
const defaultMaxSemiflowRows = 1000;

/**
 * Inputs for creating a shared `AnalysisContext`. Only `net` and `initial` are required; structural inputs
 * (`incidence`, `finals`, `invariants`), search limits (`maxStates`, `maxSemiflowRows`) and a pre-explored
 * `stateSpace` are optional so callers supply only what their analyzers need.
 */
export type AnalysisInput = {
	readonly net: Net;
	readonly initial: Marking;
	readonly incidence?: Incidence | undefined;
	readonly finals?: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants?: readonly PlaceInvariant[] | undefined;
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
	readonly incidence: Incidence | undefined;
	readonly finals: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants: readonly PlaceInvariant[];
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

/** Outcome of checking one place invariant against an `AnalysisContext`. */
export type InvariantVerdict = InvariantProved | InvariantBroken | InvariantUnknown;

/** Union of verdicts produced by `defaultAnalyzers`. */
export type BuiltInVerdict =
	| Bounded
	| Unbounded
	| NoDeadlock
	| Deadlock
	| NoDeadTransition
	| DeadTransitions
	| Semiflows
	| Unknown
	| readonly InvariantVerdict[];

/**
 * Builds a shared `AnalysisContext` with lazy, memoized state-space exploration. All mutable container inputs (`net`
 * structure, `initial`, `incidence`, `finals`, `invariants` and any supplied `stateSpace` including its edges and
 * bindings) are snapshotted eagerly so later container mutations cannot invalidate cached proofs; callers must still
 * keep `ColourSet` behaviour and transition/arc callback state pure and stable because original `ColourSet`
 * references and method receivers are preserved. If `input.stateSpace` is provided, it must belong to `input.net`,
 * start at `input.initial`, have a valid `maxStates` (`>= 1` and `>= markings.length`), and match `input.maxStates`
 * when explicitly supplied (otherwise a `RangeError` is thrown). Without `input.stateSpace`, the first call to
 * `context.stateSpace()` explores from `initial` up to `maxStates` (default 10,000) and caches the result.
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
	return {
		net,
		initial,
		incidence,
		finals,
		invariants,
		maxStates,
		maxSemiflowRows,
		stateSpace: () => {
			cached ??= exploreStateSpace(net, initial, { maxStates });
			return cached;
		},
	};
}

function resolveMaxStates(input: AnalysisInput): number {
	return input.maxStates ?? input.stateSpace?.maxStates ?? defaultMaxStates;
}

function snapshotNet(net: Net): Net {
	const places = new Map<Place, Place>();
	return {
		places: net.places.map((place) => clonePlace(place, places)),
		transitions: net.transitions.map((transition) => cloneTransition(transition, places)),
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

function snapshotIncidence(incidence: Incidence | undefined): Incidence | undefined {
	if (incidence === undefined) {
		return undefined;
	}
	return {
		places: [...incidence.places],
		changes: new Map([...incidence.changes].map(([transition, delta]) => [transition, new Map(delta)])),
	};
}

function snapshotFinals(
	finals: readonly (readonly PlaceId[])[] | undefined,
): readonly (readonly PlaceId[])[] | undefined {
	return finals?.map((alternative) => [...alternative]);
}

function snapshotInvariants(invariants: readonly PlaceInvariant[] | undefined): readonly PlaceInvariant[] {
	return invariants === undefined
		? []
		: invariants.map((invariant) => ({ weights: { ...invariant.weights }, constant: invariant.constant }));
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
 * Checks one place invariant against `context`. When `context.incidence` is present, tries `structuralInvariant`
 * first so an invariant kept by every transition is proved without exploring the state space; otherwise falls back
 * to `placeInvariant` on the shared state space.
 */
export function checkPlaceInvariant(context: AnalysisContext, invariant: PlaceInvariant): InvariantVerdict {
	const structural =
		context.incidence === undefined ? undefined : structuralInvariant(context.incidence, context.initial, invariant);
	if (structural?.status === "proved") {
		return { status: "proved", method: "structural" };
	}
	return stateSpaceInvariant(context.stateSpace(), invariant, structural?.reason);
}

function stateSpaceInvariant(
	space: StateSpace,
	invariant: PlaceInvariant,
	structuralReason: string | undefined,
): InvariantVerdict {
	const verdict = placeInvariant(space, invariant);
	switch (verdict.status) {
		case "proved":
			return { status: "proved", method: "state-space" };
		case "refuted":
			return verdict;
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

/** Checks whether every place has a finite token bound on the shared state space. */
export const boundednessAnalyzer: NetAnalyzer<Bounded | Unbounded | Unknown, "boundedness"> = {
	id: "boundedness",
	analyze: (context) => boundedness(context.stateSpace()),
};

/** Checks whether every reachable dead marking satisfies `context.finals` (proper completion). */
export const deadlockFreedomAnalyzer: NetAnalyzer<NoDeadlock | Deadlock | Unknown, "deadlock-freedom"> = {
	id: "deadlock-freedom",
	analyze: (context) => {
		const places = context.net.places.map(({ id }) => id);
		return deadlockFreedom(context.stateSpace(), (marking) => isFinalMarking(context.finals, places, marking));
	},
};

/** Checks whether every transition occurs on at least one edge of the shared state space. */
export const noDeadTransitionsAnalyzer: NetAnalyzer<
	NoDeadTransition | DeadTransitions | Unknown,
	"no-dead-transitions"
> = {
	id: "no-dead-transitions",
	analyze: (context) => noDeadTransitions(context.stateSpace()),
};

/** Checks every invariant in `context.invariants`, trying structural proof first and falling back to the state space. */
export const placeInvariantsAnalyzer: NetAnalyzer<readonly InvariantVerdict[], "place-invariants"> = {
	id: "place-invariants",
	analyze: (context) => context.invariants.map((invariant) => checkPlaceInvariant(context, invariant)),
};

/** Finds every minimal P-semiflow from `context.incidence` without exploring the state space. */
export const minimalSemiflowsAnalyzer: NetAnalyzer<Semiflows | Unknown, "minimal-semiflows"> = {
	id: "minimal-semiflows",
	analyze: (context) =>
		context.incidence === undefined
			? { status: "unknown", reason: "no incidence matrix is available" }
			: minimalSemiflows(context.incidence, { maxRows: context.maxSemiflowRows }),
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
