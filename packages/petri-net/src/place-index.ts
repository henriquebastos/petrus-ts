import type { KeyedToken, Token } from "./token.ts";
import { keyedToken } from "./token.ts";

/** Arrival numbers preserve both the stored order and the representative of equal tokens. */
export type PlaceIndex = {
	nextSeq: number;
	readonly tokens: Map<number, KeyedToken>;
	readonly copies: Map<string, Map<number, KeyedToken>>;
	readonly stored: number[];
};

export function emptyPlaceIndex(): PlaceIndex {
	return { nextSeq: 0, tokens: new Map(), copies: new Map(), stored: [] };
}

export function appendIndexed(place: PlaceIndex, token: Token): string {
	const entry = keyedToken(token);
	const { key } = entry;
	const seq = place.nextSeq++;
	const copies = place.copies.get(key) ?? new Map<number, KeyedToken>();
	copies.set(seq, entry);
	place.copies.set(key, copies);
	place.tokens.set(seq, entry);
	place.stored.push(seq);
	return key;
}

export function frontAt(place: PlaceIndex, key: string): readonly [number, Token] | undefined {
	const front = place.copies.get(key)?.entries().next().value;
	return front === undefined ? undefined : [front[0], front[1].bindingValue];
}

export function removeIndexed(place: PlaceIndex, key: string): { readonly index: number; readonly token: Token } {
	const copies = place.copies.get(key);
	const front = copies?.entries().next().value;
	if (copies === undefined || front === undefined) {
		throw new RangeError(`the indexed place holds no token ${key}`);
	}
	const [seq, { token }] = front;
	copies.delete(seq);
	if (copies.size === 0) {
		place.copies.delete(key);
	}
	place.tokens.delete(seq);
	const index = storedIndex(place.stored, seq);
	place.stored.splice(index, 1);
	return { index, token };
}

function storedIndex(stored: readonly number[], seq: number): number {
	let low = 0;
	let high = stored.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if ((stored[middle] ?? Infinity) < seq) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	return low;
}
