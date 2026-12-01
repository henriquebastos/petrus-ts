import type { BindingElement, Marking, PlaceId, Token } from "@petrus/petri-net";
import { emptyMarking, tokenKey, tokensAt } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateId, StateSpace } from "./state-space.ts";
import { incompleteReason, pathTo } from "./state-space.ts";

/** Every place holds at most `bounds[place]` tokens in every reachable marking, and some marking holds that many. */
export type Bounded = { readonly status: "proved"; readonly bounds: Readonly<Record<PlaceId, number>> };

/**
 * The net is unbounded. `prefix` leads from the initial marking to a marking M, and `pump` leads from M to a
 * marking that holds every token of M and more, among them more on `place`. So `pump` stays enabled after itself,
 * and each repetition adds the same tokens again.
 */
export type Unbounded = {
	readonly status: "refuted";
	readonly place: PlaceId;
	readonly prefix: readonly BindingElement[];
	readonly pump: readonly BindingElement[];
};

/**
 * Whether the number of tokens on each place has a bound. A complete state space proves the bounds. An incomplete
 * one refutes boundedness when the search tree holds a path from a marking M to a larger marking M' (Karp and Miller):
 * enabling in `petri-net` is monotone, because a guard and an arc expression read only the binding and no arc
 * tests for absence, so the path from M fires again from M' and adds the same tokens each time. A net whose tokens
 * grow without one covering another, such as a counter, stays unknown.
 */
export function boundedness(space: StateSpace): Bounded | Unbounded | Unknown {
	if (space.complete) {
		return { status: "proved", bounds: bounds(space) };
	}
	return pumpingWitness(space) ?? { status: "unknown", reason: incompleteReason(space) };
}

function bounds(space: StateSpace): Readonly<Record<PlaceId, number>> {
	return Object.fromEntries(
		space.net.places.map(({ id }) => [
			id,
			// A reduce, because spreading more than about 10^5 arguments into Math.max throws a RangeError.
			space.markings.reduce((most, marking) => Math.max(most, tokensAt(marking, id).length), 0),
		]),
	);
}

/** The first state, in search order, whose marking strictly covers the marking of one of its tree ancestors. */
function pumpingWitness(space: StateSpace): Unbounded | undefined {
	const places = space.net.places.map(({ id }) => id);
	for (const [state, marking] of space.markings.entries()) {
		for (let edge = space.parents[state]; edge !== undefined; edge = space.parents[edge.from]) {
			const place = growingPlace(places, space.markings[edge.from] ?? emptyMarking, marking);
			if (place !== undefined) {
				return witness(space, edge.from, state, place);
			}
		}
	}
	return undefined;
}

function witness(space: StateSpace, ancestor: StateId, state: StateId, place: PlaceId): Unbounded {
	const prefix = pathTo(space, ancestor);
	return { status: "refuted", place, prefix, pump: pathTo(space, state).slice(prefix.length) };
}

/**
 * The first of `places` that holds more tokens in `larger` than in `smaller`, when `larger` holds every token of
 * `smaller` on each of `places`; otherwise `undefined`.
 */
function growingPlace(places: readonly PlaceId[], smaller: Marking, larger: Marking): PlaceId | undefined {
	if (!places.every((place) => holdsAll(tokensAt(larger, place), tokensAt(smaller, place)))) {
		return undefined;
	}
	return places.find((place) => tokensAt(larger, place).length > tokensAt(smaller, place).length);
}

/** Whether `available` holds an equal token for each of `wanted`, counting repeats. */
function holdsAll(available: readonly Token[], wanted: readonly Token[]): boolean {
	const counts = new Map<string, number>();
	for (const token of available) {
		const key = tokenKey(token);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return wanted.every((token) => {
		const key = tokenKey(token);
		const left = counts.get(key) ?? 0;
		counts.set(key, left - 1);
		return left > 0;
	});
}
