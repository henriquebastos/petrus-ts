import type { Marking, PlaceId, TransitionId } from "@petrus/petri-net";
import { placeId } from "@petrus/petri-net";
import type { InvariantHolds, PlaceInvariant } from "./invariant.ts";
import { requireIntegers, weightedSum } from "./invariant.ts";
import type { Unknown } from "./proof.ts";

/**
 * The incidence matrix C of a net, with each token counted as 1 (Murata 1989, section VI; Jensen and Kristensen,
 * _Coloured Petri Nets_, chapter 8): for each transition, the number of tokens that one occurrence adds to each
 * place, negative for the tokens it takes. A place that the transition leaves as it is may be absent. The arcs of a
 * `Net` are functions, which do not show their counts, so the caller builds the matrix: `@petrus/net-text` builds
 * it from the terms of each arc, each of which moves a fixed number of tokens.
 */
export type Incidence = {
	readonly places: readonly PlaceId[];
	/**
	 * One entry for every transition of the net: a missing one counts as changing no place, which would prove too
	 * much. A net with an arc whose count depends on the binding has no incidence matrix; leave it to the state space.
	 */
	readonly changes: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
};

/**
 * Proves a place invariant without the state space. When each transition keeps the weighted sum (w·C = 0), every
 * occurrence keeps it, so every reachable marking gives the sum of `initial`, however many markings there are.
 * Otherwise it decides nothing: a transition that changes the sum may never occur, so the state space must decide.
 * A weight or a constant that is not a safe integer is a bug in the caller: it throws a RangeError.
 */
export function structuralInvariant(
	incidence: Incidence,
	initial: Marking,
	invariant: PlaceInvariant,
): InvariantHolds | Unknown {
	requireIntegers(invariant);
	for (const [transition, change] of incidence.changes) {
		const delta = weightedChange(invariant.weights, change);
		if (delta !== 0n) {
			return { status: "unknown", reason: `transition ${transition} changes the sum by ${String(delta)}` };
		}
	}
	const sum = weightedSum(invariant.weights, initial);
	if (invariant.constant !== undefined && sum !== BigInt(invariant.constant)) {
		return { status: "unknown", reason: `the initial marking gives the sum ${String(sum)}` };
	}
	return { status: "proved" };
}

/** How much one occurrence changes the weighted sum: the product of the weights and one column of C. */
function weightedChange(weights: Readonly<Record<PlaceId, number>>, change: ReadonlyMap<PlaceId, number>): bigint {
	return Object.entries(weights).reduce(
		(sum, [place, weight]) => sum + BigInt(weight) * BigInt(change.get(placeId(place)) ?? 0),
		0n,
	);
}
