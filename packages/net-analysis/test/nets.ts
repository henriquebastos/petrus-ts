import fc from "fast-check";
import type {
	ColourSet,
	ExpressionInputArc,
	Marking,
	Net,
	Place,
	PlaceId,
	PlainTransition,
	Token,
	TransitionId,
} from "@petrus/petri-net";
import { DEFAULT_VARIANT, placeId, tokensAt, transitionId } from "@petrus/petri-net";
import type { BoundaryIncidence, HandlerIncidence } from "../src/index.ts";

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
): PlainTransition {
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

type PtTransition = {
	readonly pre: readonly number[];
	readonly post: readonly number[];
	readonly read: number | null;
	readonly inhibit: number | null;
};

/** A place/transition net as plain numbers: the independent model of the tests. */
export type PtNet = {
	readonly transitions: readonly PtTransition[];
	readonly initial: readonly number[];
};

const counts = fc.array(fc.integer({ min: 0, max: 2 }), { minLength: ptPlaces.length, maxLength: ptPlaces.length });

const nonZeroCounts = counts.filter((row) => row.some((value) => value > 0));

const testedPlace = fc.option(fc.integer({ min: 0, max: ptPlaces.length - 1 }), { freq: 2 });

/** Small place/transition nets, bounded or not, with optional read and inhibitor arcs. */
export const ptNetArbitrary: fc.Arbitrary<PtNet> = fc.record({
	transitions: fc.array(fc.record({ pre: nonZeroCounts, post: counts, read: testedPlace, inhibit: testedPlace }), {
		minLength: 1,
		maxLength: 4,
	}),
	initial: counts,
});

/** The `Net` and initial `Marking` of a model net. */
export function toNet(model: PtNet): { readonly net: Net; readonly initial: Marking } {
	const pairs = (row: readonly number[]): readonly (readonly [Place, number])[] =>
		ptPlaces.map((place, index) => [place, row[index] ?? 0] as const).filter(([, count]) => count > 0);
	const testAt = (at: number | null): readonly ExpressionInputArc[] =>
		ptPlaces.flatMap((place, index) => (index === at ? [{ place, expression: () => [null] }] : []));
	return {
		net: {
			places: ptPlaces,
			transitions: model.transitions.map(({ pre, post, read, inhibit }, index) => ({
				...plainTransition(`t${String(index)}`, pairs(pre), pairs(post)),
				reads: testAt(read),
				inhibitors: testAt(inhibit),
			})),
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

/** The read adds one to the demand. An inhibitor needs an empty place. */
export function modelEnables(vector: readonly number[], { pre, read, inhibit }: PtTransition): boolean {
	return vector.every(
		(count, place) => count >= (pre[place] ?? 0) + Number(place === read) && (place !== inhibit || count === 0),
	);
}

function modelSuccessors(model: PtNet, vector: readonly number[]): readonly (readonly number[])[] {
	return model.transitions
		.filter((transition) => modelEnables(vector, transition))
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

/** Two-phase split incidence for every consuming transition of `model`. */
export function boundaryIncidenceOf(model: PtNet): BoundaryIncidence {
	const handlerChanges = new Map<TransitionId, HandlerIncidence>(
		model.transitions.map(({ pre, post }, index) => [
			transitionId(`t${String(index)}`),
			{
				inputs: new Map(
					ptPlaces.flatMap(({ id }, place) => {
						const count = pre[place] ?? 0;
						return count > 0 ? [[id, -count] as const] : [];
					}),
				),
				variants: new Map([
					[
						DEFAULT_VARIANT,
						new Map(
							ptPlaces.flatMap(({ id }, place) => {
								const count = post[place] ?? 0;
								return count > 0 ? [[id, count] as const] : [];
							}),
						),
					],
				]),
			},
		]),
	);
	return { ...incidenceOf(model), handlerChanges };
}
