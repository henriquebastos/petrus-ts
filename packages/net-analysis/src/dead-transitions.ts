import type { TransitionId } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateSpace } from "./state-space.ts";
import { incompleteReason } from "./state-space.ts";

/** Every transition occurs on some edge of the state space. */
export type NoDeadTransition = { readonly status: "proved" };

/** No reachable marking enables any of `transitions`. */
export type DeadTransitions = { readonly status: "refuted"; readonly transitions: readonly TransitionId[] };

/**
 * Whether each transition can occur: `proved` means that no transition is dead (Jensen and Kristensen: a dead transition is enabled in no reachable marking).
 * A transition that never occurs in an incomplete search may still occur later, so the result is then unknown.
 */
export function noDeadTransitions(space: StateSpace): NoDeadTransition | DeadTransitions | Unknown {
	const occurred = new Set(space.successors.flatMap((edges) => edges.map(({ element }) => element.transition)));
	const dead = space.net.transitions.map(({ id }) => id).filter((id) => !occurred.has(id));
	if (dead.length === 0) {
		return { status: "proved" };
	}
	return space.complete
		? { status: "refuted", transitions: dead }
		: { status: "unknown", reason: incompleteReason(space) };
}
