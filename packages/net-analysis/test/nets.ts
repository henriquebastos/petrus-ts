import fc from "fast-check";
import type { ColourSet, Marking, Net, Place, PlaceId, Token, Transition, TransitionId } from "@petrus/petri-net";
import { placeId, tokensAt, transitionId } from "@petrus/petri-net";

/** Jensen's UNIT: one value. A place of this colour set is a place of a place/transition net. */
const unit: ColourSet = { name: "UNIT", contains: (token) => token === null };

export function unitPlace(name: string): Place {
	return { id: placeId(name), colourSet: unit };
}

function units(count: number): readonly Token[] {
	return Array.from({ length: count }, () => null);
}

/** A transition of a place/transition net: it takes `inputs[p]` tokens from each place and puts `outputs[p]`. */
export function plainTransition(
	name: string,
	inputs: readonly (readonly [Place, number])[],
	outputs: readonly (readonly [Place, number])[],
): Transition {
	return {
		id: transitionId(name),
		variables: {},
		guard: () => true,
		inputs: inputs.map(([place, count]) => ({ place, expression: () => units(count) })),
		outputs: outputs.map(([place, count]) => ({ place, expression: () => units(count) })),
	};
}

/** A marking of a place/transition net: `counts[p]` tokens on each place. */
export function unitMarking(counts: readonly (readonly [Place, number])[]): Marking {
	return Object.fromEntries(counts.filter(([, count]) => count > 0).map(([place, count]) => [place.id, units(count)]));
}

/** The places of generated nets. Two names are properties of every plain object. */
export const ptPlaces: readonly Place[] = ["a", "b", "constructor", "__proto__"].map(unitPlace);

/** A place/transition net as plain numbers: the independent model of the tests. */
export type PtNet = {
	readonly transitions: readonly { readonly pre: readonly number[]; readonly post: readonly number[] }[];
	readonly initial: readonly number[];
};

const counts = fc.array(fc.integer({ min: 0, max: 2 }), { minLength: ptPlaces.length, maxLength: ptPlaces.length });

/** Small place/transition nets, bounded or not. */
export const ptNetArbitrary: fc.Arbitrary<PtNet> = fc.record({
	transitions: fc.array(fc.record({ pre: counts, post: counts }), { minLength: 1, maxLength: 4 }),
	initial: counts,
});

/** The `Net` and initial `Marking` of a model net. */
export function toNet(model: PtNet): { readonly net: Net; readonly initial: Marking } {
	const pairs = (row: readonly number[]): readonly (readonly [Place, number])[] =>
		ptPlaces.map((place, index) => [place, row[index] ?? 0] as const).filter(([, count]) => count > 0);
	return {
		net: {
			places: ptPlaces,
			transitions: model.transitions.map(({ pre, post }, index) =>
				plainTransition(`t${String(index)}`, pairs(pre), pairs(post)),
			),
		},
		initial: unitMarking(pairs(model.initial)),
	};
}

/** The token count on each place, in the order of `ptPlaces`. */
export function countsOf(marking: Marking): readonly number[] {
	return ptPlaces.map(({ id }) => tokensAt(marking, id).length);
}

/** A reachable count vector of a model net and the least number of firings that reach it. */
export type ModelState = { readonly vector: readonly number[]; readonly distance: number };

/** The reachable count vectors of a model net, by its own breadth-first search, or `undefined` past `limit`. */
export function modelReachable(model: PtNet, limit: number): readonly ModelState[] | undefined {
	const seen = new Map([[JSON.stringify(model.initial), { vector: model.initial, distance: 0 }]]);
	for (const { vector, distance } of seen.values()) {
		for (const next of modelSuccessors(model, vector)) {
			const key = JSON.stringify(next);
			seen.set(key, seen.get(key) ?? { vector: next, distance: distance + 1 });
		}
		if (seen.size > limit) {
			return undefined;
		}
	}
	return [...seen.values()];
}

/** The least distance of the states that `matches`, or `undefined` when none does. */
export function leastDistance(
	states: readonly ModelState[],
	matches: (vector: readonly number[]) => boolean,
): number | undefined {
	return states.find(({ vector }) => matches(vector))?.distance;
}

/** Whether a transition with `pre` is enabled at `vector`. */
export function modelEnables(vector: readonly number[], pre: readonly number[]): boolean {
	return vector.every((count, place) => count >= (pre[place] ?? 0));
}

function modelSuccessors(model: PtNet, vector: readonly number[]): readonly (readonly number[])[] {
	return model.transitions
		.filter(({ pre }) => modelEnables(vector, pre))
		.map(({ pre, post }) => vector.map((count, place) => count - (pre[place] ?? 0) + (post[place] ?? 0)));
}

/** The incidence matrix of a model net: for each transition, `post - pre` on each place. */
export function incidenceOf(model: PtNet): {
	readonly places: readonly PlaceId[];
	readonly changes: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
} {
	return {
		places: ptPlaces.map(({ id }) => id),
		changes: new Map(
			model.transitions.map(({ pre, post }, index) => [
				transitionId(`t${String(index)}`),
				new Map(ptPlaces.map(({ id }, place) => [id, (post[place] ?? 0) - (pre[place] ?? 0)])),
			]),
		),
	};
}
