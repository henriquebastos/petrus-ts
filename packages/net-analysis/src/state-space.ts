import type { BindingElement, Marking, Net, Token, Transition, TransitionId } from "@petrus/petri-net";
import { enabledAutomaticElements, fire, isHandlerTransition, tokenKey } from "@petrus/petri-net";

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

type CloneFrame =
	| { readonly kind: "array"; readonly target: Token[]; readonly index: number; readonly value: Token }
	| { readonly kind: "object"; readonly target: Record<string, Token>; readonly key: string; readonly value: Token };

/** Pure iterative deep copy of a JSON token, memoizing shared composite subtrees in `seen` so DAGs copy in O(V + E). */
export function cloneToken(root: Token, seen?: Map<object, Token>): Token {
	if (root === null || typeof root !== "object") {
		return root;
	}
	const memo = seen ?? new Map<object, Token>();
	const stack: CloneFrame[] = [];
	const copy = startCopy(root, stack, memo);
	for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
		assignFrame(frame, stepCopy(frame.value, stack, memo));
	}
	return copy;
}

function stepCopy(value: Token, stack: CloneFrame[], seen: Map<object, Token>): Token {
	return value === null || typeof value !== "object" ? value : startCopy(value, stack, seen);
}

function startCopy(
	value: readonly Token[] | Readonly<Record<string, Token>>,
	stack: CloneFrame[],
	seen: Map<object, Token>,
): Token {
	const existing = seen.get(value);
	if (existing !== undefined) {
		return existing;
	}
	const copy = isTokenArray(value) ? pushArray(value, stack) : pushObject(value, stack);
	seen.set(value, copy);
	return copy;
}

function pushArray(value: readonly Token[], stack: CloneFrame[]): Token[] {
	const target: Token[] = [];
	for (const [index, entry] of value.entries()) {
		stack.push({ kind: "array", target, index, value: entry });
	}
	return target;
}

function pushObject(value: Readonly<Record<string, Token>>, stack: CloneFrame[]): Record<string, Token> {
	const target: Record<string, Token> = {};
	// Push in reverse so LIFO pops preserve original property insertion order.
	for (const [key, entry] of Object.entries(value).reverse()) {
		stack.push({ kind: "object", target, key, value: entry });
	}
	return target;
}

function assignFrame(frame: CloneFrame, copy: Token): void {
	if (frame.kind === "array") {
		frame.target[frame.index] = copy;
		return;
	}
	Object.defineProperty(frame.target, frame.key, { value: copy, enumerable: true });
}

function isTokenArray(token: readonly Token[] | Readonly<Record<string, Token>>): token is readonly Token[] {
	return Array.isArray(token);
}

/** Deep copy of a marking, sharing a memo map across places so DAG-shared tokens copy in O(V + E). */
export function cloneMarking(marking: Marking): Marking {
	const seen = new Map<object, Token>();
	return Object.fromEntries(
		Object.entries(marking).map(([place, tokens]) => [place, tokens.map((token) => cloneToken(token, seen))]),
	);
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
	validateExplorationInput(net, limits);
	const transitions = new Map(Array.from(net.transitions.values(), (transition) => [transition.id, transition]));
	const root = cloneMarking(initial);
	const search: Search = { markings: [root], parents: [undefined], successors: [], index: new Map() };
	search.index.set(markingKey(root), 0);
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

function validateExplorationInput(net: Net, limits: StateSpaceLimits): void {
	if (!Number.isSafeInteger(limits.maxStates) || limits.maxStates < 1) {
		throw new RangeError(`maxStates must be a positive integer, not ${String(limits.maxStates)}`);
	}
	requirePlainNet(net);
}

function requirePlainNet(net: Net): void {
	if (net.transitions.some(isHandlerTransition)) {
		throw new RangeError(
			"exploreStateSpace requires a plain net without variant transitions; use createAnalysisContext",
		);
	}
}

/** The outgoing edges of one state, or `undefined` when a new marking would exceed the limit. */
function successorsOf(
	search: Search,
	transitions: ReadonlyMap<TransitionId, Transition>,
	state: { readonly from: StateId; readonly marking: Marking; readonly net: Net },
	maxStates: number,
): readonly Edge[] | undefined {
	const edges: Edge[] = [];
	for (const element of enabledAutomaticElements(state.net, state.marking)) {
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
	search.markings.push(cloneMarking(next));
	search.parents.push(edge);
	return edge;
}

/** Fires an element that `enabledElements` listed. A failure would be a bug in `petri-net`, so it throws. */
function occur(transitions: ReadonlyMap<TransitionId, Transition>, element: BindingElement, marking: Marking): Marking {
	const transition = transitions.get(element.transition);
	const fired =
		transition === undefined || isHandlerTransition(transition)
			? undefined
			: fire(transition, element.binding, marking);
	if (fired?.ok !== true) {
		// Stryker disable next-line StringLiteral: enabledAutomaticElements lists only elements that fire, so no test reaches this line.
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
