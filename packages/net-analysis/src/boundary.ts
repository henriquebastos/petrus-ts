import type {
	Binding,
	BindingElement,
	ColourSet,
	HandlerTransition,
	HandlerVariant,
	Marking,
	Net,
	Place,
	PlaceId,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { placeId, tokenKey, transitionId } from "@petrus/petri-net";
import type { Bounded, Unbounded } from "./boundedness.ts";
import type { DeadTransitions, NoDeadTransition } from "./dead-transitions.ts";
import type { Deadlock, NoDeadlock } from "./deadlock.ts";
import type { InvariantBroken, PlaceInvariant } from "./invariant.ts";
import type { Semiflow, Semiflows } from "./semiflows.ts";
import type { Incidence } from "./structural.ts";

/** Token deltas of one handler transition: inputs consumed on reserve, and per-variant outputs on complete. */
export type HandlerIncidence = {
	readonly inputs: ReadonlyMap<PlaceId, number>;
	readonly variants: ReadonlyMap<string, ReadonlyMap<PlaceId, number>>;
};

/** An incidence matrix for a net with optional handler transitions. */
export type BoundaryIncidence = Incidence & {
	readonly handlerChanges?: ReadonlyMap<TransitionId, HandlerIncidence> | undefined;
};

/** A place invariant that may also weight in-flight handler activations `[h]`. */
export type BoundaryInvariant = PlaceInvariant & {
	readonly handlerWeights?: Readonly<Record<TransitionId, number>> | undefined;
};

/** One in-flight activation of a handler transition in a reachable state. */
export type HandlerActivation = {
	readonly transition: TransitionId;
	readonly binding: Binding;
};

/** One step in an analysis path or counterexample: a plain firing, a handler reservation, or a variant completion. */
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

/** A minimal P-semiflow over real places and in-flight handler counters. */
export type BoundarySemiflow = {
	readonly places: ReadonlyMap<PlaceId, bigint>;
	readonly handlers: ReadonlyMap<TransitionId, bigint>;
};

/** One handler variant that no reachable marking ever completes. */
export type DeadVariant = { readonly handler: TransitionId; readonly variant: string };

/** Every place and in-flight handler counter has a finite token bound on the state space. */
export type BoundaryBounded = {
	readonly status: "proved";
	readonly bounds: Readonly<Record<PlaceId, number>>;
	readonly handlerBounds: Readonly<Record<TransitionId, number>>;
};

/** One place or in-flight handler counter can grow without bound. */
export type BoundaryUnbounded = {
	readonly status: "refuted";
	readonly target:
		| { readonly kind: "place"; readonly place: PlaceId }
		| { readonly kind: "handler"; readonly handler: TransitionId };
	readonly prefix: readonly BoundaryStep[];
	readonly pump: readonly BoundaryStep[];
};

/** A reachable dead marking that is not final, with real place tokens and any in-flight handler activations. */
export type BoundaryDeadlock = {
	readonly status: "refuted";
	readonly path: readonly BoundaryStep[];
	readonly marking: Marking;
	readonly inFlight: readonly HandlerActivation[];
};

/** Plain transitions, handlers, or handler variants that never occur from the initial marking. */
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

/** Every minimal P-semiflow decoded onto real places and handler counters. */
export type BoundarySemiflows = {
	readonly status: "proved";
	readonly semiflows: readonly BoundarySemiflow[];
};

type CompletionInfo = {
	readonly handler: TransitionId;
	readonly variant: string;
	readonly value: Token;
};

type VariantSlot = {
	readonly handler: TransitionId;
	readonly variant: string;
	readonly ids: readonly TransitionId[];
};

/** Internal two-phase compilation of a net with handlers, private to `@petrus/net-analysis`. */
export type CompiledBoundary = {
	readonly plainNet: Net;
	readonly unenumerableReason: string | undefined;
	readonly slotOfHandler: ReadonlyMap<TransitionId, PlaceId>;
	readonly handlerOfSlot: ReadonlyMap<PlaceId, TransitionId>;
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
 * Compiles a net with optional `handlers` into an internal plain net using collision-free slot places so the pure
 * analysis algorithms run unchanged.
 */
export function compileBoundary(net: Net): CompiledBoundary {
	const handlers = net.handlers ?? [];
	const placePrefix = disjointPrefix(net.places.map(({ id }) => id));
	const transitionPrefix = disjointPrefix([...net.transitions, ...handlers].map(({ id }) => id));
	const extraPlaces: Place[] = [];
	const extraTransitions: Transition[] = [];
	const slotOfHandler = new Map<TransitionId, PlaceId>();
	const handlerOfSlot = new Map<PlaceId, TransitionId>();
	const completions = new Map<TransitionId, CompletionInfo>();
	const variantSlots: VariantSlot[] = [];
	const bindings = new Map<Token, Binding>();
	let unenumerableReason: string | undefined;

	for (const [index, handler] of handlers.entries()) {
		const slotId = placeId(`${placePrefix}${String(index)}`);
		const slot: Place = { id: slotId, colourSet: slotColour };
		slotOfHandler.set(handler.id, slotId);
		handlerOfSlot.set(slotId, handler.id);
		extraPlaces.push(slot);
		extraTransitions.push(reserveTransition(handler, slot, bindings));
		const reason = addVariantCompletions(handler, slot, {
			transitionPrefix,
			extraTransitions,
			completions,
			variantSlots,
			bindings,
		});
		unenumerableReason ??= reason;
	}

	return {
		plainNet: { places: [...net.places, ...extraPlaces], transitions: [...net.transitions, ...extraTransitions] },
		unenumerableReason,
		slotOfHandler,
		handlerOfSlot,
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
	return "#".repeat(longest);
}

function reserveTransition(handler: HandlerTransition, slot: Place, bindings: Map<Token, Binding>): Transition {
	const { variants: _variants, ...base } = handler;
	return {
		...base,
		guard: (binding) => handler.guard(binding),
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
	readonly extraTransitions: Transition[];
	readonly completions: Map<TransitionId, CompletionInfo>;
	readonly variantSlots: VariantSlot[];
	readonly bindings: ReadonlyMap<Token, Binding>;
};

function addVariantCompletions(
	handler: HandlerTransition,
	slot: Place,
	acc: CompletionAccumulator,
): string | undefined {
	let unenumerableReason: string | undefined;
	for (const [variantName, variant] of Object.entries(handler.variants)) {
		if (variant.domain === undefined) {
			unenumerableReason ??= `handler ${handler.id} variant ${variantName} has no finite domain for state-space exploration`;
			acc.variantSlots.push({ handler: handler.id, variant: variantName, ids: [] });
			continue;
		}
		const ids = variant.domain.map((value) => pushCompletion(handler, variantName, variant, value, slot, acc));
		acc.variantSlots.push({ handler: handler.id, variant: variantName, ids });
	}
	return unenumerableReason;
}

function pushCompletion(
	handler: HandlerTransition,
	variantName: string,
	variant: HandlerVariant,
	value: Token,
	slot: Place,
	acc: CompletionAccumulator,
): TransitionId {
	const id = transitionId(`${acc.transitionPrefix}${String(acc.completions.size)}`);
	acc.completions.set(id, { handler: handler.id, variant: variantName, value });
	acc.extraTransitions.push({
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

/** Encoded incidence matrix paired with human-readable labels for internal handler variant columns. */
export type EncodedIncidence = {
	readonly incidence: Incidence;
	readonly columnLabels: ReadonlyMap<string, string>;
};

/**
 * Encodes a `BoundaryIncidence` onto the compiled internal slot places for Farkas and structural proofs.
 * Returns `undefined` when `incidence` is omitted or lacks incidence columns for any declared handler or variant.
 */
export function encodeIncidence(
	compiled: CompiledBoundary,
	incidence: BoundaryIncidence | undefined,
): EncodedIncidence | undefined {
	if (incidence === undefined) {
		return undefined;
	}
	const changes = new Map(incidence.changes);
	const columnPrefix = disjointPrefix([...changes.keys(), ...compiled.slotOfHandler.keys()]);
	const columnLabels = new Map<string, string>();
	for (const [handler, slot] of compiled.slotOfHandler) {
		const spec = resolveHandlerIncidence(compiled, handler, incidence.handlerChanges);
		if (spec === undefined) {
			return undefined;
		}
		encodeHandlerIncidence(handler, slot, spec, { changes, columnPrefix, columnLabels });
	}
	return { incidence: { places: [...incidence.places, ...compiled.slotOfHandler.values()], changes }, columnLabels };
}

function resolveHandlerIncidence(
	compiled: CompiledBoundary,
	handler: TransitionId,
	handlerChanges: ReadonlyMap<TransitionId, HandlerIncidence> | undefined,
): HandlerIncidence | undefined {
	const spec = handlerChanges?.get(handler);
	if (spec === undefined || !hasAllVariantColumns(compiled, handler, spec)) {
		return undefined;
	}
	return spec;
}

function hasAllVariantColumns(compiled: CompiledBoundary, handler: TransitionId, spec: HandlerIncidence): boolean {
	for (const slot of compiled.variantSlots) {
		if (slot.handler === handler && !spec.variants.has(slot.variant)) {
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
	handler: TransitionId,
	slot: PlaceId,
	spec: HandlerIncidence,
	acc: IncidenceAccumulator,
): void {
	acc.changes.set(handler, withDelta(spec.inputs, slot, 1));
	for (const [variant, outputs] of spec.variants) {
		const id = transitionId(`${acc.columnPrefix}${String(acc.columnLabels.size)}:`);
		acc.changes.set(id, withDelta(outputs, slot, -1));
		acc.columnLabels.set(id, `handler ${handler} variant ${variant}`);
	}
}

/** Replaces internal incidence column identifiers in structural reasons with readable handler/variant labels. */
export function formatStructuralReason(reason: string, columnLabels: ReadonlyMap<string, string>): string {
	for (const [id, label] of columnLabels) {
		const token = `transition ${id}`;
		if (reason.includes(token)) {
			return reason.replace(token, label);
		}
	}
	return reason;
}

function withDelta(base: ReadonlyMap<PlaceId, number>, slot: PlaceId, delta: number): ReadonlyMap<PlaceId, number> {
	const next = new Map(base);
	next.set(slot, delta);
	return next;
}

/** Encodes a `BoundaryInvariant` by projecting `handlerWeights` onto internal slot places. */
export function encodeInvariant(compiled: CompiledBoundary, invariant: BoundaryInvariant): PlaceInvariant {
	const handlerWeights = invariant.handlerWeights;
	if (handlerWeights === undefined) {
		return { weights: invariant.weights, constant: invariant.constant };
	}
	const weights = new Map<PlaceId, number>(
		Object.entries(invariant.weights).map(([place, weight]) => [placeId(place), weight]),
	);
	for (const [handler, weight] of Object.entries(handlerWeights)) {
		if (!Number.isSafeInteger(weight)) {
			throw new RangeError(`the weights and the constant of a place invariant must be integers: ${String(weight)}`);
		}
		const slot = compiled.slotOfHandler.get(transitionId(handler));
		if (slot === undefined) {
			throw new RangeError(`invariant references unknown handler ${handler}`);
		}
		weights.set(slot, weight);
	}
	return { weights: Object.fromEntries(weights), constant: invariant.constant };
}

/** Decodes one internal binding element into a clean `BoundaryStep` (`fire`, `reserve`, or `complete`). */
function decodeStep(compiled: CompiledBoundary, element: BindingElement): BoundaryStep {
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
	if (compiled.slotOfHandler.has(element.transition)) {
		return { kind: "reserve", transition: element.transition, binding: element.binding };
	}
	return { kind: "fire", transition: element.transition, binding: element.binding };
}

/** Splits an internal marking into real authored places and in-flight handler activations. */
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

/** Decodes a pure boundedness verdict onto real places and handler counters. */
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

/** Decodes a pure dead-transitions verdict into dead plain/handler transitions and dead handler variants. */
export function decodeDeadTransitions(
	compiled: CompiledBoundary,
	verdict: NoDeadTransition | DeadTransitions,
): NoDeadTransition | BoundaryDeadTransitions {
	const deadSet = new Set<TransitionId>(verdict.status === "refuted" ? verdict.transitions : []);
	const transitions = [...deadSet].filter((id) => !compiled.completions.has(id));
	const variants = compiled.variantSlots
		.filter((slot) => isDeadVariant(slot, deadSet))
		.map(({ handler, variant }) => ({ handler, variant }));
	return transitions.length === 0 && variants.length === 0
		? { status: "proved" }
		: { status: "refuted", transitions, variants };
}

function isDeadVariant(slot: VariantSlot, deadSet: ReadonlySet<TransitionId>): boolean {
	const [first] = slot.ids;
	return first === undefined || deadSet.has(first);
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

/** Decodes pure Farkas semiflows into real place weights and handler counter weights. */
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
