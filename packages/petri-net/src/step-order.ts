import { demandByPlace, expressionTokens, inhibitorsByPlace } from "./fire.ts";
import type { PlaceId } from "./ids.ts";
import type { Binding, Transition } from "./net.ts";
import type { Token, TokenCounts } from "./token.ts";
import { countKeys, keyedTokens, tokenKey } from "./token.ts";

export type Demand = ReadonlyMap<PlaceId, TokenCounts>;
export type Needs = { readonly inputs: Demand; readonly reads: Demand; readonly inhibitors: Demand };

export function countsOf(tokens: ReadonlyMap<PlaceId, readonly Token[]>): Demand {
	return new Map([...tokens].map(([place, values]) => [place, countKeys(keyedTokens(values))]));
}

export function testsOf(transition: Transition, binding: Binding): Pick<Needs, "reads" | "inhibitors"> {
	return {
		reads: countsOf(demandByPlace(transition, binding, transition.reads ?? [])),
		inhibitors: countsOf(inhibitorsByPlace(transition, binding)),
	};
}

type Order<T> = {
	readonly take: (item: T, needs: () => Needs) => boolean;
	readonly ordered: () => readonly T[];
};
type Occurrence = { readonly transition: Transition; readonly element: { readonly binding: Binding } };

/** One group holds all the occurrences that can invalidate the same test. */
type Group<T> = { readonly writers: Node<T>[] };
type Node<T> = { readonly item: T; readonly tests: readonly Group<T>[]; pending: number };

export function stepOrder<T extends Occurrence>(transitions: readonly Transition[]): Order<T> {
	if (!transitions.some((t) => Boolean(t.reads?.length) || Boolean(t.inhibitors?.length))) {
		const items: T[] = [];
		return {
			take: (item) => {
				items.push(item);
				return true;
			},
			ordered: () => items,
		};
	}
	const groups = new Map<string, Group<T>>();
	const nodes: Node<T>[] = [];
	function group(key: string): Group<T> {
		const found = groups.get(key) ?? { writers: [] };
		groups.set(key, found);
		return found;
	}
	function take(item: T, requirements: () => Needs): boolean {
		const needs = requirements();
		const tests = [...keys("take", needs.reads), ...keys("give", needs.inhibitors)].map(group);
		const effects = new Set([...keys("take", needs.inputs), ...outputKeys(item)].map(group));
		if (closesCycle(tests, effects)) return false;
		const node = { item, tests, pending: 0 };
		nodes.push(node);
		for (const effect of effects) effect.writers.push(node);
		return true;
	}
	return { take, ordered: () => serial(nodes) };
}

function keys(action: string, demand: Demand): string[] {
	return [...demand].flatMap(([place, counts]) =>
		[...counts.keys()].map((key) => JSON.stringify([action, place, key])),
	);
}

function outputKeys({ transition, element }: Occurrence): string[] {
	return transition.outputs.flatMap((arc) =>
		expressionTokens(transition, "output", arc, element.binding).map((token) =>
			JSON.stringify(["give", arc.place.id, tokenKey(token)]),
		),
	);
}

/** Follow successors through each group once. The new node is not yet a writer, so it cannot block itself. */
function closesCycle<T>(tests: readonly Group<T>[], effects: ReadonlySet<Group<T>>): boolean {
	const reachable = new Set(tests);
	for (const group of reachable) {
		for (const writer of group.writers) {
			for (const test of writer.tests) {
				if (effects.has(test)) return true;
				reachable.add(test);
			}
		}
	}
	return false;
}

function successors<T>(node: Node<T>): Node<T>[] {
	return node.tests.flatMap((group) => group.writers).filter((writer) => writer !== node);
}

/** Kahn's algorithm. Scanning in policy order breaks ties between ready nodes. */
function serial<T>(nodes: readonly Node<T>[]): readonly T[] {
	for (const node of nodes) {
		for (const writer of successors(node)) writer.pending++;
	}
	return nodes.map(() => {
		const ready = nodes.find((node) => node.pending === 0);
		// Stryker disable next-line ConditionalExpression,StringLiteral: a nonempty acyclic graph always has a ready node.
		if (ready === undefined) throw new Error("cycle in the step order");
		ready.pending = Number.POSITIVE_INFINITY;
		for (const writer of successors(ready)) writer.pending--;
		return ready.item;
	});
}
