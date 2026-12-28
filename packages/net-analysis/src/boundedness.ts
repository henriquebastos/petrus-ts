import type { BindingElement, InhibitorArc, Marking, PlaceId, Token, TransitionId } from "@petrus/petri-net";
import { emptyMarking, tokenKey, tokensAt } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { StateId, StateSpace } from "./state-space.ts";
import { incompleteReason, pathTo } from "./state-space.ts";

/** Every place holds at most `bounds[place]` tokens in every reachable marking, and some marking holds that many. */
export type Bounded = { readonly status: "proved"; readonly bounds: Readonly<Record<PlaceId, number>> };

/**
 * The net is unbounded. `prefix` leads from the initial marking to a marking M, and `pump` leads from M to a
 * marking that holds every token of M and more, among them more on `place`. No inhibitor of `pump` tests an
 * added token, so each repetition adds the same tokens again.
 */
export type Unbounded = {
	readonly status: "refuted";
	readonly place: PlaceId;
	readonly prefix: readonly BindingElement[];
	readonly pump: readonly BindingElement[];
};

/**
 * A complete state space proves the bounds. An incomplete one refutes boundedness if a path adds tokens
 * without losing any (Karp and Miller) and no inhibitor on the path tests an added token.
 */
export function boundedness(space: StateSpace): Bounded | Unbounded | Unknown {
	if (space.complete) {
		return { status: "proved", bounds: bounds(space) };
	}
	let reason = incompleteReason(space);
	for (const { state, ancestor, place, blocked } of covers(space)) {
		if (blocked === undefined) {
			return witness(space, ancestor, state, place);
		}
		reason = `${incompleteReason(space)}. The inhibitor arc from (${blocked.place}) to [${blocked.transition}] prevents a sequence that adds tokens from repeating`;
	}
	return { status: "unknown", reason };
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

type InhibitorTest = { readonly place: PlaceId; readonly key: string; readonly transition: TransitionId };

type Cover = {
	readonly state: StateId;
	readonly ancestor: StateId;
	readonly place: PlaceId;
	readonly blocked: InhibitorTest | undefined;
};

/** Walk back from each state, keeping just the tests between its current ancestor and the state. */
function* covers(space: StateSpace): Generator<Cover> {
	const places = space.net.places.map(({ id }) => id);
	const arcs = new Map(Array.from(space.net.transitions.values(), ({ id, inhibitors }) => [id, inhibitors]));
	for (const [state, marking] of space.markings.entries()) {
		const tests: InhibitorTest[] = [];
		for (let edge = space.parents[state]; edge !== undefined; edge = space.parents[edge.from]) {
			addTests(tests, edge.element, arcs.get(edge.element.transition));
			const smaller = space.markings[edge.from] ?? emptyMarking;
			const place = growingPlace(places, smaller, marking);
			if (place !== undefined) {
				const blocked = tests.find((test) => count(marking, test) > count(smaller, test));
				yield { state, ancestor: edge.from, place, blocked };
			}
		}
	}
}

function addTests(tests: InhibitorTest[], element: BindingElement, arcs: readonly InhibitorArc[] | undefined): void {
	// The firing engine reads both lists by index, not through caller-defined iterators.
	Array.prototype.forEach.call(arcs ?? [], (arc: InhibitorArc) => {
		const tokens = arc.expression(element.binding);
		Array.prototype.forEach.call(tokens, (token: Token) => {
			tests.push({ place: arc.place.id, key: tokenKey(token), transition: element.transition });
		});
	});
}

function count(marking: Marking, test: InhibitorTest): number {
	return tokensAt(marking, test.place).filter((token) => tokenKey(token) === test.key).length;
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
