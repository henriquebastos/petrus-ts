import type { BindingElement, Marking, PlaceId } from "@petrus/petri-net";
import { emptyMarking, placeId, tokensAt } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateSpace } from "./state-space.ts";
import { incompleteReason, pathTo } from "./state-space.ts";

/**
 * A place invariant (Jensen and Kristensen, _Coloured Petri Nets_, chapter 8, with each token counted as 1): the sum
 * of `weights[p]` times the number of tokens on `p` is `constant` in every reachable marking. Without a constant,
 * the claim is that the sum stays what the initial marking gives. Weights and the constant are integers, as in
 * Jensen and Kristensen, so each sum is exact.
 */
export type PlaceInvariant = {
	readonly weights: Readonly<Record<PlaceId, number>>;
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

/**
 * Checks the invariant on every marking of the state space. The refutation is the first wrong marking found, so its
 * path is a shortest one. A weight or a constant that is not a safe integer is a bug in the caller: it throws a
 * RangeError, because a sum of fractions is not exact.
 */
export function placeInvariant(
	space: StateSpace,
	invariant: PlaceInvariant,
): InvariantHolds | InvariantBroken | Unknown {
	requireIntegers(invariant);
	const sums = space.markings.map((marking) => weightedSum(invariant.weights, marking));
	const expected = invariant.constant ?? sums[0] ?? 0;
	const wrong = sums.findIndex((sum) => sum !== expected);
	if (wrong >= 0) {
		return broken(space, wrong, sums, expected);
	}
	return space.complete ? { status: "proved" } : { status: "unknown", reason: incompleteReason(space) };
}

function requireIntegers(invariant: PlaceInvariant): void {
	const numbers = [...Object.values(invariant.weights), invariant.constant ?? 0];
	if (!numbers.every((number) => Number.isSafeInteger(number))) {
		throw new RangeError(`the weights and the constant of a place invariant must be integers: ${numbers.join(", ")}`);
	}
}

function broken(space: StateSpace, wrong: number, sums: readonly number[], expected: number): InvariantBroken {
	const marking = space.markings[wrong] ?? emptyMarking;
	return { status: "refuted", path: pathTo(space, wrong), marking, sum: sums[wrong] ?? 0, expected };
}

/** The sum of each weight times the number of tokens on its place. */
export function weightedSum(weights: Readonly<Record<PlaceId, number>>, marking: Marking): number {
	return Object.entries(weights).reduce(
		(sum, [place, weight]) => sum + weight * tokensAt(marking, placeId(place)).length,
		0,
	);
}
