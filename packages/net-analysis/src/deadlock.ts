import type { BindingElement, Marking } from "@petrus/petri-net";
import { emptyMarking } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateSpace } from "./state-space.ts";
import { incompleteReason, pathTo } from "./state-space.ts";

/** No reachable marking is dead unless it is final. */
export type NoDeadlock = { readonly status: "proved" };

/** `path` leads from the initial marking to `marking`, where no binding element is enabled and which is not final. */
export type Deadlock = {
	readonly status: "refuted";
	readonly path: readonly BindingElement[];
	readonly marking: Marking;
};

/**
 * Whether the net can stop in a marking that is not final: a dead marking, where no binding element is enabled
 * (Jensen and Kristensen, _Coloured Petri Nets_, section 9.2). `isFinal` says which dead markings are the net's
 * intended ends. The refutation is the dead marking that the search found first, so its path is a shortest one.
 */
export function deadlockFreedom(
	space: StateSpace,
	isFinal: (marking: Marking) => boolean,
): NoDeadlock | Deadlock | Unknown {
	const dead = space.successors.findIndex(
		(edges, state) => edges.length === 0 && !isFinal(space.markings[state] ?? emptyMarking),
	);
	if (dead >= 0) {
		return { status: "refuted", path: pathTo(space, dead), marking: space.markings[dead] ?? emptyMarking };
	}
	return space.complete ? { status: "proved" } : { status: "unknown", reason: incompleteReason(space) };
}
