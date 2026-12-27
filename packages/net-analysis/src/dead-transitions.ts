import type { TransitionId } from "@petrus/petri-net";
import { isSourceTransition } from "@petrus/petri-net";
import type { BoundaryDeadTransitions, CompiledBoundary } from "./boundary.ts";
import type { Unknown } from "./proof.ts";
import type { StateSpace } from "./state-space.ts";
import { incompleteReason } from "./state-space.ts";

/** Every consuming transition occurs on some edge of the state space. */
export type NoDeadTransition = { readonly status: "proved" };

/** No reachable marking enables any of `transitions`. */
export type DeadTransitions = { readonly status: "refuted"; readonly transitions: readonly TransitionId[] };

/**
 * Whether each consuming transition can occur: `proved` means that no consuming transition is dead (source transitions
 * fire only from outside the net and are excluded).
 * A transition that never occurs in an incomplete search may still occur later, so the result is then unknown.
 */
export function noDeadTransitions(space: StateSpace): NoDeadTransition | DeadTransitions | Unknown {
	const occurred = occurredTransitions(space);
	const dead = space.net.transitions
		.filter((transition) => !isSourceTransition(transition))
		.map(({ id }) => id)
		.filter((id) => !occurred.has(id));
	if (dead.length === 0) {
		return { status: "proved" };
	}
	return space.complete
		? { status: "refuted", transitions: dead }
		: { status: "unknown", reason: incompleteReason(space) };
}

/** A reservation witnesses a consuming transition. Any one result witnesses its explicit variant. */
export function noDeadBoundaryTransitions(
	compiled: CompiledBoundary,
	space: StateSpace,
): NoDeadTransition | BoundaryDeadTransitions | Unknown {
	const occurred = occurredTransitions(space);
	const transitions = [...compiled.slotOfHandler.keys()].filter((id) => !occurred.has(id));
	const variants = compiled.variantSlots
		.filter(({ ids }) => !ids.some((id) => occurred.has(id)))
		.map(({ handler, variant }) => ({ handler, variant }));
	if (transitions.length === 0 && variants.length === 0) {
		return { status: "proved" };
	}
	return space.complete
		? { status: "refuted", transitions, variants }
		: { status: "unknown", reason: incompleteReason(space) };
}

function occurredTransitions(space: StateSpace): ReadonlySet<TransitionId> {
	const occurred = new Set<TransitionId>();
	for (const edges of space.successors) {
		for (const edge of edges) {
			occurred.add(edge.element.transition);
		}
	}
	// A partial expansion retains parents for newly discovered states but no successor list.
	for (const parent of space.parents) {
		if (parent !== undefined) {
			occurred.add(parent.element.transition);
		}
	}
	return occurred;
}
