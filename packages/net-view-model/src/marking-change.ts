import type { Token } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { ViewMarking } from "./model.ts";
import { viewTokens } from "./model.ts";

/** The tokens that left and the tokens that arrived between two markings. A place without a difference has no entry. */
export type MarkingChange = { readonly removed: ViewMarking; readonly added: ViewMarking };

/**
 * A JSON value by its shape: null, a boolean, a number, a string, an array of these or an object of these.
 * It does not look at the class of an object: a `Date` or a `Map` has no enumerable property of its own, and
 * passes as an empty object.
 */
function isToken(value: unknown): value is Token {
	if (value === null || ["boolean", "number", "string"].includes(typeof value)) return true;
	if (Array.isArray(value)) return value.every(isToken);
	return typeof value === "object" && Object.values(value).every(isToken);
}

function keyOf(token: unknown): string {
	if (!isToken(token)) throw new TypeError("A displayed token must be a JSON value");
	return tokenKey(token);
}

/** The tokens of `from` that `other` does not cover, counted by `tokenKey`. Order follows `from`. */
function minus(from: readonly unknown[], other: readonly unknown[]): readonly unknown[] {
	const covered = new Map<string, number>();
	for (const token of other) {
		const key = keyOf(token);
		covered.set(key, (covered.get(key) ?? 0) + 1);
	}
	return from.filter((token) => {
		const key = keyOf(token);
		const left = covered.get(key) ?? 0;
		covered.set(key, left - 1);
		return left <= 0;
	});
}

function differences(places: readonly string[], from: ViewMarking, other: ViewMarking): ViewMarking {
	return Object.fromEntries(
		places
			.map((place) => [place, minus(viewTokens(from, place), viewTokens(other, place))] as const)
			.filter(([, tokens]) => tokens.length > 0),
	);
}

/**
 * The multiset difference of two markings, place by place. Tokens are equal when their `tokenKey` is equal.
 * A token that an occurrence takes and puts back is on neither side, so this is derived, not the occurrence's effect.
 */
export function markingChange(before: ViewMarking, after: ViewMarking): MarkingChange {
	const places = [...new Set([...Object.keys(before), ...Object.keys(after)])];
	return { removed: differences(places, before, after), added: differences(places, after, before) };
}
