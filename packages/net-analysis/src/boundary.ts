import type {
	Binding,
	BindingElement,
	ColourSet,
	HandlerVariant,
	Marking,
	Net,
	Place,
	PlaceId,
	PlainTransition,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import {
	asInputTransition,
	isHandlerTransition,
	isSourceTransition,
	placeId,
	tokenKey,
	transitionId,
	variantsOf,
} from "@petrus/petri-net";
import type { Bounded, Unbounded } from "./boundedness.ts";
import type { Deadlock, NoDeadlock } from "./deadlock.ts";
import type { InvariantBroken, PlaceInvariant } from "./invariant.ts";
import type { Semiflow, Semiflows } from "./semiflows.ts";
import type { Edge, StateId, StateSpace } from "./state-space.ts";
import type { Incidence } from "./structural.ts";

/** Token deltas of one internal consuming transition: inputs consumed on reserve, and per-variant outputs on complete. */
export type HandlerIncidence = {
	readonly inputs: ReadonlyMap<PlaceId, number>;
	readonly variants: ReadonlyMap<string, ReadonlyMap<PlaceId, number>>;
};

/** An incidence matrix carrying split reserve/completion deltas for every internal consuming transition. */
export type BoundaryIncidence = Incidence & {
	readonly handlerChanges?: ReadonlyMap<TransitionId, HandlerIncidence> | undefined;
};

/** A place invariant that may also weight in-flight activations `[t]` of any consuming transition. */
export type BoundaryInvariant = PlaceInvariant & {
	readonly handlerWeights?: Readonly<Record<TransitionId, number>> | undefined;
};

/** One in-flight activation of an internal consuming transition in a reachable state. */
export type HandlerActivation = {
	readonly transition: TransitionId;
	readonly binding: Binding;
};

/** One step in an analysis path or counterexample: a reservation or a variant completion. */
export type BoundaryStep =
	| { readonly kind: "fire"; readonly transition: TransitionId; readonly binding: Binding }
	| { readonly kind: "reserve"; readonly transition: TransitionId; readonly binding: Binding }
	| {
			readonly kind: "complete";
			readonly transition: TransitionId;
			readonly binding: Binding;
			readonly variant: string;
			readonly value: Token;
	  };

/** One reservation or completion between states of the authored net. */
export type BoundaryEdge = {
	readonly from: StateId;
	readonly step: Extract<BoundaryStep, { readonly kind: "reserve" | "complete" }>;
	readonly to: StateId;
};

/** State `i` pairs `markings[i]` with `inFlight[i]`. State 0 is the initial state. */
export type BoundaryStateSpace = {
	readonly net: Net;
	readonly markings: readonly Marking[];
	readonly inFlight: readonly (readonly HandlerActivation[])[];
	/** The first edge to each state, or `undefined` for state 0. */
	readonly parents: readonly (BoundaryEdge | undefined)[];
	/** Outgoing edges for each fully expanded state, in breadth-first order. */
	readonly successors: readonly (readonly BoundaryEdge[])[];
	readonly complete: boolean;
	readonly maxStates: number;
};

/** A minimal P-semiflow over real places and in-flight transition activation counters. */
export type BoundarySemiflow = {
	readonly places: ReadonlyMap<PlaceId, bigint>;
	readonly handlers: ReadonlyMap<TransitionId, bigint>;
};

/** One explicit variant that no reachable marking ever completes. */
export type DeadVariant = { readonly handler: TransitionId; readonly variant: string };

/** Every place and in-flight activation counter has a finite token bound on the state space. */
export type BoundaryBounded = {
	readonly status: "proved";
	readonly bounds: Readonly<Record<PlaceId, number>>;
	readonly handlerBounds: Readonly<Record<TransitionId, number>>;
};

/** One place or in-flight activation counter can grow without bound. */
export type BoundaryUnbounded = {
	readonly status: "refuted";
	readonly target:
		| { readonly kind: "place"; readonly place: PlaceId }
		| { readonly kind: "handler"; readonly handler: TransitionId };
	readonly prefix: readonly BoundaryStep[];
	readonly pump: readonly BoundaryStep[];
};

/** A reachable dead marking that is not final, with real place tokens and any in-flight activations. */
export type BoundaryDeadlock = {
	readonly status: "refuted";
	readonly path: readonly BoundaryStep[];
	readonly marking: Marking;
	readonly inFlight: readonly HandlerActivation[];
};

/** Consuming transitions or explicit variants that never occur from the initial marking. */
export type BoundaryDeadTransitions = {
	readonly status: "refuted";
	readonly transitions: readonly TransitionId[];
	readonly variants: readonly DeadVariant[];
};

/** A reachable state where a boundary invariant's weighted sum differs from its expected constant. */
export type BoundaryInvariantBroken = {
	readonly status: "refuted";
	readonly path: readonly BoundaryStep[];
	readonly marking: Marking;
	readonly inFlight: readonly HandlerActivation[];
	readonly sum: bigint;
	readonly expected: bigint;
};

/** Every minimal P-semiflow decoded onto real places and active-firing counters. */
export type BoundarySemiflows = {
	readonly status: "proved";
	readonly semiflows: readonly BoundarySemiflow[];
};

type CompletionInfo = {
	readonly handler: TransitionId;
	readonly variant: string;
	readonly value: Token;
};

type HandlerSlot = {
	readonly id: PlaceId;
	readonly variants: readonly string[];
};

type VariantSlot = {
	readonly handler: TransitionId;
	readonly variant: string;
	readonly ids: readonly TransitionId[];
};

/** Internal two-phase compilation of every consuming transition, excluding sources, private to `@petrus/net-analysis`. */
export type CompiledBoundary = {
	readonly plainNet: Net;
	readonly authoredPlaces: ReadonlySet<PlaceId>;
	readonly unenumerableReason: string | undefined;
	readonly slotOfHandler: ReadonlyMap<TransitionId, HandlerSlot>;
	readonly handlerOfSlot: ReadonlyMap<PlaceId, TransitionId>;
	readonly explicitHandlers: ReadonlySet<TransitionId>;
	readonly completions: ReadonlyMap<TransitionId, CompletionInfo>;
	readonly variantSlots: readonly VariantSlot[];
	readonly bindings: ReadonlyMap<Token, Binding>;
};

const slotColour: ColourSet = {
	// Stryker disable next-line StringLiteral: internal synthetic slot colour set name is never surfaced to callers.
	name: "in-flight",
	contains: () => true,
};

/**
 * Compiles every consuming transition (both ordinary routes/sinks and explicit variant transitions) into a private
 * slot place, a reservation transition, and completion transitions. Excludes source transitions (no consuming inputs)
 * from automatic state-space exploration and internal quiescence checks.
 */
export function compileBoundary(net: Net): CompiledBoundary {
	const placePrefix = disjointPrefix(net.places.map(({ id }) => id));
	const transitionPrefix = disjointPrefix(net.transitions.map(({ id }) => id));
	const extraPlaces: Place[] = [];
	const compiledTransitions: PlainTransition[] = [];
	const slotOfHandler = new Map<TransitionId, HandlerSlot>();
	const handlerOfSlot = new Map<PlaceId, TransitionId>();
	const explicitHandlers = new Set<TransitionId>();
	const completions = new Map<TransitionId, CompletionInfo>();
	const variantSlots: VariantSlot[] = [];
	const bindings = new Map<Token, Binding>();
	let unenumerableReason: string | undefined;

	for (const transition of net.transitions) {
		if (isSourceTransition(transition)) {
			continue;
		}
		const slotId = placeId(`${placePrefix}${String(extraPlaces.length)}`);
		const slot: Place = { id: slotId, colourSet: slotColour };
		const variants = variantsOf(transition);
		slotOfHandler.set(transition.id, { id: slotId, variants: Object.keys(variants) });
		handlerOfSlot.set(slotId, transition.id);
		if (isHandlerTransition(transition)) {
			explicitHandlers.add(transition.id);
		}
		extraPlaces.push(slot);
		compiledTransitions.push(reserveTransition(transition, slot, bindings));
		const reason = addVariantCompletions(transition, variants, slot, {
			transitionPrefix,
			compiledTransitions,
			completions,
			variantSlots,
			bindings,
			trackVariants: isHandlerTransition(transition),
		});
		unenumerableReason ??= reason;
	}

	return {
		plainNet: { places: [...net.places, ...extraPlaces], transitions: compiledTransitions },
		authoredPlaces: new Set(net.places.map(({ id }) => id)),
		unenumerableReason,
		slotOfHandler,
		handlerOfSlot,
		explicitHandlers,
		completions,
		variantSlots,
		bindings,
	};
}

function disjointPrefix(existing: Iterable<string>): string {
	let longest = 0;
	for (const id of existing) {
		longest = Math.max(longest, id.length);
	}
	return "#".repeat(longest + 1);
}

function reserveTransition(transition: Transition, slot: Place, bindings: Map<Token, Binding>): PlainTransition {
	const base = asInputTransition(transition);
	return {
		...base,
		outputs: [
			{
				place: slot,
				expression: (binding) => {
					const key = tokenKey(binding);
					bindings.set(key, binding);
					return [key];
				},
			},
		],
	};
}

type CompletionAccumulator = {
	readonly transitionPrefix: string;
	readonly compiledTransitions: PlainTransition[];
	readonly completions: Map<TransitionId, CompletionInfo>;
	readonly variantSlots: VariantSlot[];
	readonly bindings: ReadonlyMap<Token, Binding>;
	readonly trackVariants: boolean;
};

function addVariantCompletions(
	transition: Transition,
	variants: Readonly<Record<string, HandlerVariant>>,
	slot: Place,
	acc: CompletionAccumulator,
): string | undefined {
	let unenumerableReason: string | undefined;
	for (const [variantName, variant] of Object.entries(variants)) {
		const reason = addOneVariant(transition, variantName, variant, slot, acc);
		unenumerableReason ??= reason;
	}
	return unenumerableReason;
}

function addOneVariant(
	transition: Transition,
	variantName: string,
	variant: HandlerVariant,
	slot: Place,
	acc: CompletionAccumulator,
): string | undefined {
	if (variant.domain === undefined) {
		recordVariantSlot(acc, transition.id, variantName, []);
		return `handler ${transition.id} variant ${variantName} has no finite domain for state-space exploration`;
	}
	const ids = variant.domain.map((value) => pushCompletion(transition.id, variantName, variant, value, slot, acc));
	recordVariantSlot(acc, transition.id, variantName, ids);
	return undefined;
}

function recordVariantSlot(
	acc: CompletionAccumulator,
	handler: TransitionId,
	variant: string,
	ids: readonly TransitionId[],
): void {
	if (acc.trackVariants) {
		acc.variantSlots.push({ handler, variant, ids });
	}
}

function pushCompletion(
	handlerId: TransitionId,
	variantName: string,
	variant: HandlerVariant,
	value: Token,
	slot: Place,
	acc: CompletionAccumulator,
): TransitionId {
	const id = transitionId(`${acc.transitionPrefix}${String(acc.completions.size)}`);
	acc.completions.set(id, { handler: handlerId, variant: variantName, value });
	acc.compiledTransitions.push({
		id,
		variables: { busy: slot.colourSet },
		guard: () => true,
		inputs: [{ place: slot, variables: ["busy"] }],
		outputs: variant.outputs.map((arc) => ({
			place: arc.place,
			expression: ({ busy }) => arc.expression(lookupBinding(acc.bindings, busy), value),
		})),
	});
	return id;
}

function lookupBinding(bindings: ReadonlyMap<Token, Binding>, key: Token | undefined): Binding {
	const found = key === undefined ? undefined : bindings.get(key);
	if (found === undefined) {
		// Stryker disable next-line StringLiteral: internal slot holds only keys inserted by reserveTransition
		throw new TypeError("internal handler slot token is not a recorded binding");
	}
	return found;
}

/** Encoded incidence matrix paired with human-readable labels for internal completion columns. */
export type EncodedIncidence = {
	readonly incidence: Incidence;
	readonly columnLabels: ReadonlyMap<string, string>;
};

/**
 * Encodes a `BoundaryIncidence` onto the compiled internal slot places for Farkas and structural proofs.
 * Every consuming transition must provide its split reserve/completion deltas in `handlerChanges`.
 * Source transitions are excluded from internal structural balance.
 */
export function encodeIncidence(
	compiled: CompiledBoundary,
	incidence: BoundaryIncidence | undefined,
): EncodedIncidence | undefined {
	if (incidence === undefined) {
		return undefined;
	}
	const changes = new Map<TransitionId, ReadonlyMap<PlaceId, number>>();
	const columnPrefix = disjointPrefix(compiled.slotOfHandler.keys());
	const columnLabels = new Map<string, string>();
	const places = [...incidence.places];
	for (const [handler, slot] of compiled.slotOfHandler) {
		const spec = resolveHandlerIncidence(slot, incidence.handlerChanges?.get(handler));
		if (spec === undefined) {
			return undefined;
		}
		places.push(slot.id);
		encodeHandlerIncidence(compiled, handler, slot.id, spec, { changes, columnPrefix, columnLabels });
	}
	return { incidence: { places, changes }, columnLabels };
}

function resolveHandlerIncidence(slot: HandlerSlot, spec: HandlerIncidence | undefined): HandlerIncidence | undefined {
	if (spec === undefined || !hasConsumingInputs(spec) || !slot.variants.every((name) => spec.variants.has(name))) {
		return undefined;
	}
	return spec;
}

function hasConsumingInputs(spec: HandlerIncidence): boolean {
	if (spec.inputs.size === 0) {
		return false;
	}
	for (const delta of spec.inputs.values()) {
		if (!Number.isSafeInteger(delta) || delta >= 0) {
			return false;
		}
	}
	return true;
}

type IncidenceAccumulator = {
	readonly changes: Map<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly columnPrefix: string;
	readonly columnLabels: Map<string, string>;
};

function encodeHandlerIncidence(
	compiled: CompiledBoundary,
	handler: TransitionId,
	slot: PlaceId,
	spec: HandlerIncidence,
	acc: IncidenceAccumulator,
): void {
	acc.changes.set(handler, withDelta(spec.inputs, slot, 1));
	const isExplicit = compiled.explicitHandlers.has(handler);
	for (const [variant, outputs] of spec.variants) {
		const id = transitionId(`${acc.columnPrefix}${String(acc.columnLabels.size)}:`);
		acc.changes.set(id, withDelta(outputs, slot, -1));
		acc.columnLabels.set(
			id,
			isExplicit ? `handler ${handler} variant ${variant}` : `transition ${handler} completion`,
		);
	}
}

/** Replaces internal incidence column identifiers in structural reasons with readable transition/variant labels. */
export function formatStructuralReason(reason: string, columnLabels: ReadonlyMap<string, string>): string {
	for (const [id, label] of columnLabels) {
		const token = `transition ${id}`;
		if (reason.includes(token)) {
			return reason.replace(token, () => label);
		}
	}
	return reason;
}

function withDelta(base: ReadonlyMap<PlaceId, number>, slot: PlaceId, delta: number): ReadonlyMap<PlaceId, number> {
	const next = new Map(base);
	next.set(slot, delta);
	return next;
}

/**
 * Encodes a `BoundaryInvariant` by validating every weight and constant as a safe integer, restricting place weights
 * to authored places (so unknown place ids cannot alias internal slot places), and projecting `handlerWeights` onto
 * internal slot places.
 */
export function encodeInvariant(compiled: CompiledBoundary, invariant: BoundaryInvariant): PlaceInvariant {
	checkInvariantConstant(invariant.constant);
	const weights = authoredWeights(compiled, invariant.weights);
	addHandlerWeights(compiled, invariant.handlerWeights, weights);
	return { weights: Object.fromEntries(weights), constant: invariant.constant };
}

function checkInvariantConstant(constant: number | undefined): void {
	if (constant !== undefined && !Number.isSafeInteger(constant)) {
		throw new RangeError(`the weights and the constant of a place invariant must be integers: ${String(constant)}`);
	}
}

function authoredWeights(compiled: CompiledBoundary, raw: Readonly<Record<PlaceId, number>>): Map<PlaceId, number> {
	const weights = new Map<PlaceId, number>();
	for (const [place, weight] of Object.entries(raw)) {
		if (!Number.isSafeInteger(weight)) {
			throw new RangeError(`the weights and the constant of a place invariant must be integers: ${String(weight)}`);
		}
		const id = placeId(place);
		if (compiled.authoredPlaces.has(id)) {
			weights.set(id, weight);
		}
	}
	return weights;
}

function addHandlerWeights(
	compiled: CompiledBoundary,
	handlerWeights: Readonly<Record<TransitionId, number>> | undefined,
	weights: Map<PlaceId, number>,
): void {
	if (handlerWeights === undefined) {
		return;
	}
	for (const [handler, weight] of Object.entries(handlerWeights)) {
		if (!Number.isSafeInteger(weight)) {
			throw new RangeError(`the weights and the constant of a place invariant must be integers: ${String(weight)}`);
		}
		const slot = compiled.slotOfHandler.get(transitionId(handler));
		if (slot === undefined) {
			throw new RangeError(`invariant references unknown or non-consuming transition ${handler}`);
		}
		weights.set(slot.id, weight);
	}
}

/** Exposes only authored data, not the compiled net or its search index. */
export function decodeStateSpace(net: Net, compiled: CompiledBoundary, space: StateSpace): BoundaryStateSpace {
	const states = space.markings.map((marking) => decodeMarking(compiled, marking));
	const decodeEdge = ({ from, element, to }: Edge): BoundaryEdge => ({
		from,
		step: decodeStep(compiled, element),
		to,
	});
	return {
		net,
		markings: states.map(({ marking }) => marking),
		inFlight: states.map(({ inFlight }) => inFlight),
		parents: space.parents.map((edge) => (edge === undefined ? undefined : decodeEdge(edge))),
		successors: space.successors.map((edges) => edges.map(decodeEdge)),
		complete: space.complete,
		maxStates: space.maxStates,
	};
}

function decodeStep(compiled: CompiledBoundary, element: BindingElement): BoundaryEdge["step"] {
	const completion = compiled.completions.get(element.transition);
	if (completion !== undefined) {
		return {
			kind: "complete",
			transition: completion.handler,
			binding: lookupBinding(compiled.bindings, element.binding.busy),
			variant: completion.variant,
			value: completion.value,
		};
	}
	return { kind: "reserve", transition: element.transition, binding: element.binding };
}

/** Splits an internal marking into real authored places and in-flight activations. */
function decodeMarking(
	compiled: CompiledBoundary,
	marking: Marking,
): { readonly marking: Marking; readonly inFlight: readonly HandlerActivation[] } {
	const real = new Map<PlaceId, readonly Token[]>();
	const inFlight: HandlerActivation[] = [];
	for (const [id, tokens] of Object.entries(marking)) {
		const handler = compiled.handlerOfSlot.get(placeId(id));
		if (handler !== undefined) {
			for (const token of tokens) {
				inFlight.push({ transition: handler, binding: lookupBinding(compiled.bindings, token) });
			}
		} else {
			real.set(placeId(id), tokens);
		}
	}
	return { marking: Object.fromEntries(real), inFlight };
}

/** Decodes a pure boundedness verdict onto real places and active-firing counters. */
export function decodeBoundedness(
	compiled: CompiledBoundary,
	verdict: Bounded | Unbounded,
): BoundaryBounded | BoundaryUnbounded {
	if (verdict.status === "proved") {
		const bounds = new Map<PlaceId, number>();
		const handlerBounds = new Map<TransitionId, number>();
		for (const [id, bound] of Object.entries(verdict.bounds)) {
			const handler = compiled.handlerOfSlot.get(placeId(id));
			if (handler !== undefined) {
				handlerBounds.set(handler, bound);
			} else {
				bounds.set(placeId(id), bound);
			}
		}
		return {
			status: "proved",
			bounds: Object.fromEntries(bounds),
			handlerBounds: Object.fromEntries(handlerBounds),
		};
	}
	const handler = compiled.handlerOfSlot.get(verdict.place);
	return {
		status: "refuted",
		target: handler === undefined ? { kind: "place", place: verdict.place } : { kind: "handler", handler },
		prefix: verdict.prefix.map((element) => decodeStep(compiled, element)),
		pump: verdict.pump.map((element) => decodeStep(compiled, element)),
	};
}

/** Decodes a pure deadlock verdict onto boundary steps, real places, and in-flight activations. */
export function decodeDeadlock(
	compiled: CompiledBoundary,
	verdict: NoDeadlock | Deadlock,
): NoDeadlock | BoundaryDeadlock {
	if (verdict.status === "proved") {
		return verdict;
	}
	const state = decodeMarking(compiled, verdict.marking);
	return {
		status: "refuted",
		path: verdict.path.map((element) => decodeStep(compiled, element)),
		marking: state.marking,
		inFlight: state.inFlight,
	};
}

/** Decodes a pure invariant refutation onto boundary steps, real places, and in-flight activations. */
export function decodeInvariantBroken(compiled: CompiledBoundary, verdict: InvariantBroken): BoundaryInvariantBroken {
	const state = decodeMarking(compiled, verdict.marking);
	return {
		status: "refuted",
		path: verdict.path.map((element) => decodeStep(compiled, element)),
		marking: state.marking,
		inFlight: state.inFlight,
		sum: verdict.sum,
		expected: verdict.expected,
	};
}

/** Decodes pure Farkas semiflows into real place weights and active-firing counter weights. */
export function decodeSemiflows(compiled: CompiledBoundary, verdict: Semiflows): BoundarySemiflows {
	return {
		status: "proved",
		semiflows: verdict.semiflows.map((semiflow) => decodeOneSemiflow(compiled, semiflow)),
	};
}

function decodeOneSemiflow(compiled: CompiledBoundary, semiflow: Semiflow): BoundarySemiflow {
	const places = new Map<PlaceId, bigint>();
	const handlers = new Map<TransitionId, bigint>();
	for (const [id, weight] of semiflow) {
		const handler = compiled.handlerOfSlot.get(id);
		if (handler !== undefined) {
			handlers.set(handler, weight);
		} else {
			places.set(id, weight);
		}
	}
	return { places, handlers };
}
