import type { EvaluatedInputs } from "./fire.ts";
import type { Demand } from "./step-order.ts";
import { countsOf, stepOrder, testsOf, stepOutputs } from "./step-order.ts";
import {
	applyOutputs,
	checkEnablement,
	demandFromArcs,
	enabledBindingsIn,
	enabledBindingsWithArcs,
	isSourceTransition,
} from "./fire.ts";
import type { PlaceId, TransitionId } from "./ids.ts";
import { placeId } from "./ids.ts";
import type { KeyedMarking, Marking } from "./marking.ts";
import { keyedMarking } from "./marking.ts";
import type { ArcMovement, Binding, Net, Transition, TestEvidence } from "./net.ts";
import type { Token } from "./token.ts";
import { tokenKey, materializeBinding } from "./token.ts";

/** A transition and a binding of its variables: what fires. */
export type BindingElement = { readonly transition: TransitionId; readonly binding: Binding };

/** One reserved firing in a step, with its actual per-arc FIFO consumed tokens preserved before aggregation. */
export type ReservedElement = {
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly inputs: readonly ArcMovement[];
	readonly tests: readonly TestEvidence[];
};

/**
 * Orders and filters the enabled binding elements, for example by priority. It must be pure and deterministic.
 * It may list an element twice to fire it twice when the tokens allow. It cannot make two elements share a token:
 * allocation prevents that.
 */
export type SelectionPolicy = (enabled: readonly BindingElement[]) => readonly BindingElement[];

/** What a synchronous step fired, in firing order, and the marking after it. */
export type FiredStep = { readonly fired: readonly BindingElement[]; readonly marking: Marking };

/** What an automatic reservation step reserved, in firing order, and the marking after consuming its inputs. */
export type ReservedStep = { readonly reserved: readonly ReservedElement[]; readonly marking: Marking };

/** The default policy: it keeps the order of `enabledElements`. A policy that sorts stably keeps it as its tie-break. */
export const definitionOrder: SelectionPolicy = (enabled) => enabled;

/**
 * Every enabled binding element: transitions in definition order, then `enabledBindings` order. Includes enabled
 * source transitions so inspection and manual simulation can display them.
 */
export function enabledElements(net: Net, marking: Marking): readonly BindingElement[] {
	return enabledElementsIn(net.transitions, keyedMarking(marking));
}

/** Enabled binding elements eligible for automatic scheduling: excludes source transitions (no incoming arcs). */
export function enabledAutomaticElements(net: Net, marking: Marking): readonly BindingElement[] {
	return enabledElementsIn(automaticTransitions(net), keyedMarking(marking));
}

function automaticTransitions(net: Net): readonly Transition[] {
	return [...net.transitions.values()].filter((transition) => !isSourceTransition(transition));
}

function enabledElementsIn(transitions: readonly Transition[], marking: KeyedMarking): readonly BindingElement[] {
	return [...transitions.values()].flatMap((transition) =>
		enabledBindingsIn(transition, marking).map((binding) => ({ transition: transition.id, binding })),
	);
}

type CachedArcs = WeakMap<Binding, EvaluatedInputs & { readonly transition: TransitionId }>;

type Taken = EvaluatedInputs & { readonly element: BindingElement; readonly transition: Transition };

/**
 * Selects a compatible reservation step for automatic (consuming) transitions without evaluating any output arcs.
 * Excludes source transitions from the policy input and throws if the policy returns an unknown or source transition.
 */
export function reserveStep(net: Net, marking: Marking, policy: SelectionPolicy): ReservedStep {
	const keyed = keyedMarking(marking);
	const { elements, cache } = enumerateAutomatic(net, keyed);
	const taken = allocate(net, keyed, policy(elements), cache, "reserve");
	return consumeStep(marking, keyed, taken);
}

/**
 * Selects a step of automatic (consuming) transitions and fires it synchronously. Plain transitions produce outputs
 * immediately; explicit variant transitions only reserve inputs. Excludes and rejects source transitions.
 */
export function fireStep(net: Net, marking: Marking, policy: SelectionPolicy): FiredStep {
	const keyed = keyedMarking(marking);
	const { elements, cache } = enumerateAutomatic(net, keyed);
	const taken = allocate(net, keyed, policy(elements), cache, "fire");
	const { marking: remaining } = consumeStep(marking, keyed, taken);
	return {
		fired: taken.map(({ element }) => element),
		marking: applyOutputs(remaining, taken.flatMap(stepOutputs)),
	};
}

function enumerateAutomatic(
	net: Net,
	marking: KeyedMarking,
): { readonly elements: readonly BindingElement[]; readonly cache: CachedArcs } {
	const cache: CachedArcs = new WeakMap();
	const elements: BindingElement[] = [];
	for (const transition of automaticTransitions(net)) {
		for (const { binding, ...evaluated } of enabledBindingsWithArcs(transition, marking)) {
			cache.set(binding, { transition: transition.id, ...evaluated });
			elements.push({ transition: transition.id, binding });
		}
	}
	return { elements, cache };
}

/** Walks the elements in order and takes each one whose input tokens the ones taken before it left free. */
function allocate(
	net: Net,
	marking: KeyedMarking,
	elements: readonly BindingElement[],
	cache: CachedArcs,
	mode: "reserve" | "fire",
): readonly Taken[] {
	const byId = new Map(Array.from(net.transitions.values(), (transition) => [transition.id, transition]));

	const freeAt = remainingCounts(marking);

	const choices = [...elements.values()].flatMap(({ transition: id, binding }) => {
		const element = { transition: id, binding };
		const transition = transitionOf(byId, element);
		const item = allocatedArcs(transition, element, marking, cache);
		return item === undefined ? [] : [{ ...item, demand: countsOf(demandFromArcs(item.arcs)) }];
	});
	const order = stepOrder(choices, mode);
	for (const item of choices) {
		const { demand } = item;
		if (!fitsArcs(demand, freeAt)) continue;
		if (order.take(item, () => ({ inputs: demand, ...testsOf(item.tests) }))) {
			demand.forEach((wanted, place) => {
				takeFree(freeAt(place), wanted);
			});
		}
	}
	return order.ordered();
}

function allocatedArcs(
	transition: Transition,
	element: BindingElement,
	marking: KeyedMarking,
	cache: CachedArcs,
): Taken | undefined {
	const cached = cache.get(element.binding);
	if (cached?.transition === transition.id) {
		return { element, transition, arcs: cached.arcs, tests: cached.tests };
	}
	const binding = materializeBinding(element.binding, `${transition.id}: policy binding`);
	const checked = checkEnablement(transition, binding, marking.counts);
	return checked.ok ? { element: { transition: transition.id, binding }, transition, ...checked.value } : undefined;
}

function remainingCounts(marking: KeyedMarking): (place: PlaceId) => Map<string, number> {
	const free = new Map<PlaceId, Map<string, number>>();
	return (place) => {
		const counts = free.get(place) ?? new Map(marking.counts(place));
		free.set(place, counts);
		return counts;
	};
}

function fitsArcs(demand: Demand, freeAt: (place: PlaceId) => ReadonlyMap<string, number>): boolean {
	return [...demand].every(([place, wanted]) => {
		const available = freeAt(place);
		return [...wanted].every(([key, need]) => (available.get(key) ?? 0) >= need);
	});
}

function transitionOf(byId: ReadonlyMap<TransitionId, Transition>, element: BindingElement): Transition {
	const transition = byId.get(element.transition);
	if (transition === undefined) {
		throw new Error(`the policy chose ${element.transition}, which is not a transition of the net`);
	}
	if (isSourceTransition(transition)) {
		throw new Error(
			`the policy chose source transition ${element.transition}, which cannot be scheduled automatically`,
		);
	}
	return transition;
}

function takeFree(counts: Map<string, number>, wanted: ReadonlyMap<string, number>): void {
	for (const [key, need] of wanted) counts.set(key, (counts.get(key) ?? 0) - need);
}

type PlaceQueue = {
	readonly queues: Map<string, { readonly indices: number[]; head: number }>;
	readonly removed: Set<number>;
	readonly tokens: readonly { readonly token: Token; readonly key: string }[];
};

/** Consumes all taken firings in O(N) using per-place FIFO queues built once from `keyed`. */
function consumeStep(marking: Marking, keyed: KeyedMarking, taken: readonly Taken[]): ReservedStep {
	if (taken.length === 0) {
		return { reserved: [], marking };
	}
	const places = new Map<PlaceId, PlaceQueue>();
	const queueOf = (place: PlaceId): PlaceQueue => {
		const existing = places.get(place);
		if (existing !== undefined) return existing;
		const built = buildQueue(keyed.tokens(place));
		places.set(place, built);
		return built;
	};
	const reserved = taken.map(({ element, arcs, tests }) => ({
		transition: element.transition,
		binding: element.binding,
		inputs: arcs.map((arc) => ({
			arcId: arc.arcId,
			place: arc.place,
			tokens: popTokens(queueOf(arc.place), arc.tokens),
		})),
		tests,
	}));
	return { reserved, marking: rebuildMarking(marking, places) };
}

function buildQueue(tokens: readonly { readonly token: Token; readonly key: string }[]): PlaceQueue {
	const queues = new Map<string, { readonly indices: number[]; head: number }>();
	for (const [index, entry] of tokens.entries()) {
		const bucket = queues.get(entry.key) ?? { indices: [], head: 0 };
		bucket.indices.push(index);
		queues.set(entry.key, bucket);
	}
	return { queues, removed: new Set(), tokens };
}

function popTokens(place: PlaceQueue, wanted: readonly Token[]): readonly Token[] {
	const taken: Token[] = [];
	for (const token of wanted) {
		taken.push(popOne(place, tokenKey(token)));
	}
	return taken;
}

function popOne(place: PlaceQueue, key: string): Token {
	const bucket = place.queues.get(key);
	const index = bucket?.indices[bucket.head++];
	if (index === undefined) {
		throw new Error(`allocated token ${key} is no longer available in place queue`);
	}
	const entry = place.tokens[index];
	if (entry === undefined) {
		// Stryker disable next-line StringLiteral: buildQueue takes each index from this same unchanged token array.
		throw new Error(`allocated token ${key} missing at index ${String(index)}`);
	}
	place.removed.add(index);
	return entry.token;
}

function rebuildMarking(marking: Marking, places: ReadonlyMap<PlaceId, PlaceQueue>): Marking {
	const entries: [string, readonly Token[]][] = [];
	for (const [place, tokens] of Object.entries(marking)) {
		const touched = places.get(placeId(place));
		const next = touched === undefined ? tokens : survivorsOf(touched);
		if (next.length > 0) {
			entries.push([place, next]);
		}
	}
	return Object.fromEntries(entries);
}

function survivorsOf(touched: PlaceQueue): readonly Token[] {
	return touched.tokens.filter((_entry, index) => !touched.removed.has(index)).map(({ token }) => token);
}
