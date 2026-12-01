import type { BindingElement, Marking, Net, Transition, TransitionId } from "@petrus/petri-net";
import { enabledElements, fire, tokenKey } from "@petrus/petri-net";

/** A state of a state space: the index of its marking in `StateSpace.markings`. The initial marking is state 0. */
export type StateId = number;

/** One occurrence of a binding element: it leads from the marking of `from` to the marking of `to`. */
export type Edge = { readonly from: StateId; readonly element: BindingElement; readonly to: StateId };

/**
 * The markings that the net reaches from its initial marking, one binding element at a time (Jensen and Kristensen,
 * _Coloured Petri Nets_, chapter 9). Two markings are one state when each place holds the same multiset of tokens;
 * the order of arrival does not count. States are found breadth first, so the tree of `parents` gives a shortest
 * path to each state.
 */
export type StateSpace = {
	readonly net: Net;
	/** The marking of each state, the first representative found. */
	readonly markings: readonly Marking[];
	/** The edge by which the search first reached each state; `undefined` for the initial state. */
	readonly parents: readonly (Edge | undefined)[];
	/**
	 * The outgoing edges of each expanded state, in `enabledElements` order. The first `successors.length` states
	 * are expanded; a state after them was found but its successors were not computed.
	 */
	readonly successors: readonly (readonly Edge[])[];
	/** True when every reachable marking is a state and every state is expanded. */
	readonly complete: boolean;
	/** The `maxStates` the search ran with. */
	readonly maxStates: number;
};

/** How far a search may go: a positive integer. A search that would store more than `maxStates` markings stops there. */
export type StateSpaceLimits = { readonly maxStates: number };

/**
 * The same text for two markings with the same multiset on each place, whatever the order of places and tokens. A
 * place with no tokens counts as absent, as `fire` leaves it.
 */
export function markingKey(marking: Marking): string {
	const places = Object.entries(marking)
		.filter(([, tokens]) => tokens.length > 0)
		.map(([place, tokens]) => JSON.stringify([place, tokens.map(tokenKey).sort()]));
	return JSON.stringify(places.sort());
}

type Search = {
	readonly markings: Marking[];
	readonly parents: (Edge | undefined)[];
	readonly successors: (readonly Edge[])[];
	readonly index: Map<string, StateId>;
};

/**
 * Explores the markings that `net` reaches from `initial`, breadth first. Steps of many binding elements reach no
 * other markings: a step's elements fire one by one, in firing order (`packages/petri-net/docs/steps.md`), so the
 * interleaving search finds every marking that steps reach. It stops, incomplete, when the next new marking would
 * exceed `limits.maxStates`. Guards and arc expressions must be pure and deterministic, as `petri-net` requires.
 * A `maxStates` that is not a positive integer is a bug in the caller, so it throws a RangeError.
 */
export function exploreStateSpace(net: Net, initial: Marking, limits: StateSpaceLimits): StateSpace {
	if (!Number.isSafeInteger(limits.maxStates) || limits.maxStates < 1) {
		throw new RangeError(`maxStates must be a positive integer, not ${String(limits.maxStates)}`);
	}
	const transitions = new Map(net.transitions.map((transition) => [transition.id, transition]));
	const search: Search = { markings: [initial], parents: [undefined], successors: [], index: new Map() };
	search.index.set(markingKey(initial), 0);
	const space = { net, ...search, maxStates: limits.maxStates };
	// The iterator also visits the markings that the loop appends, so this is a breadth-first queue.
	for (const [from, marking] of search.markings.entries()) {
		const edges = successorsOf(search, transitions, { from, marking, net }, limits.maxStates);
		if (edges === undefined) {
			return { ...space, complete: false };
		}
		search.successors.push(edges);
	}
	return { ...space, complete: true };
}

/** The outgoing edges of one state, or `undefined` when a new marking would exceed the limit. */
function successorsOf(
	search: Search,
	transitions: ReadonlyMap<TransitionId, Transition>,
	state: { readonly from: StateId; readonly marking: Marking; readonly net: Net },
	maxStates: number,
): readonly Edge[] | undefined {
	const edges: Edge[] = [];
	for (const element of enabledElements(state.net, state.marking)) {
		const edge = edgeTo(search, { from: state.from, element }, occur(transitions, element, state.marking), maxStates);
		if (edge === undefined) {
			return undefined;
		}
		edges.push(edge);
	}
	return edges;
}

/** The edge to the state of `next`, which it adds when it is new; `undefined` when that would exceed the limit. */
function edgeTo(search: Search, occurrence: Omit<Edge, "to">, next: Marking, maxStates: number): Edge | undefined {
	const key = markingKey(next);
	const known = search.index.get(key);
	if (known !== undefined) {
		return { ...occurrence, to: known };
	}
	if (search.markings.length >= maxStates) {
		return undefined;
	}
	const edge = { ...occurrence, to: search.markings.length };
	search.index.set(key, edge.to);
	search.markings.push(next);
	search.parents.push(edge);
	return edge;
}

/** Fires an element that `enabledElements` listed. A failure would be a bug in `petri-net`, so it throws. */
function occur(transitions: ReadonlyMap<TransitionId, Transition>, element: BindingElement, marking: Marking): Marking {
	const transition = transitions.get(element.transition);
	const fired = transition === undefined ? undefined : fire(transition, element.binding, marking);
	if (fired?.ok !== true) {
		// Stryker disable next-line StringLiteral: enabledElements lists only elements that fire, so no test reaches this line.
		throw new Error(`the enabled element of ${element.transition} did not fire`);
	}
	return fired.value;
}

/** The binding elements from the initial marking to `state`, along the shortest path the search found. */
export function pathTo(space: StateSpace, state: StateId): readonly BindingElement[] {
	const path: BindingElement[] = [];
	for (let edge = space.parents[state]; edge !== undefined; edge = space.parents[edge.from]) {
		path.unshift(edge.element);
	}
	return path;
}

/** The reason a check that needs every reachable marking could not decide. */
export function incompleteReason(space: StateSpace): string {
	return `the search stopped at its limit of ${String(space.maxStates)} states before it found every reachable marking`;
}
