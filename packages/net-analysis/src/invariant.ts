import type { BindingElement, Marking, PlaceId } from "@petrus/petri-net";
import { tokensAt } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateSpace } from "./state-space.ts";
import { incompleteReason, pathTo } from "./state-space.ts";

/**
 * A place invariant (Jensen and Kristensen, _Coloured Petri Nets_, chapter 8, with each token counted as 1): the sum
 * of `weights[p]` times the number of tokens on `p` is `constant` in every reachable marking. Without a constant,
 * the claim is that the sum stays what the initial marking gives.
 */
export type PlaceInvariant = {
	readonly weights: ReadonlyMap<PlaceId, number>;
	readonly constant: number | undefined;
};

/** The sum is the constant in every reachable marking. */
export type InvariantHolds = { readonly status: "proved" };

/**
 * `path` leads from the initial marking to `marking`, whose sum is not `expected`. An empty path means that the
 * initial marking already gives another sum than the constant.
 */
export type InvariantBroken = {
	readonly status: "refuted";
	readonly path: readonly BindingElement[];
	readonly marking: Marking;
	readonly sum: number;
	readonly expected: number;
};

/** Checks the invariant on every marking of the state space. The refutation is the first wrong marking found. */
export function placeInvariant(
	space: StateSpace,
	invariant: PlaceInvariant,
): InvariantHolds | InvariantBroken | Unknown {
	const sums = space.markings.map((marking) => weightedSum(invariant.weights, marking));
	const expected = invariant.constant ?? sums[0] ?? 0;
	const wrong = sums.findIndex((sum) => sum !== expected);
	if (wrong >= 0) {
		return broken(space, wrong, sums, expected);
	}
	return space.complete ? { status: "proved" } : { status: "unknown", reason: incompleteReason(space) };
}

function broken(space: StateSpace, wrong: number, sums: readonly number[], expected: number): InvariantBroken {
	const marking = space.markings[wrong] ?? {};
	return { status: "refuted", path: pathTo(space, wrong), marking, sum: sums[wrong] ?? 0, expected };
}

/** The sum of each weight times the number of tokens on its place. */
export function weightedSum(weights: ReadonlyMap<PlaceId, number>, marking: Marking): number {
	return [...weights].reduce((sum, [place, weight]) => sum + weight * tokensAt(marking, place).length, 0);
}
