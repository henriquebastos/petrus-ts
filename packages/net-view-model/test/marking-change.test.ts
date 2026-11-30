import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import type { Token } from "@petrus/petri-net";
import type { ViewMarking } from "../src/index.ts";
import { markingChange, viewTokens } from "../src/index.ts";

/** Few places and few token values, so equal tokens and shared places are common. Key order varies on purpose. */
const token: fc.Arbitrary<Token> = fc.oneof(
	fc.integer({ min: 0, max: 2 }),
	fc.constantFrom("a", "b", null, true),
	fc.constantFrom<Token>({ x: 1, y: 2 }, { y: 2, x: 1 }, { x: [1, { z: null }] }),
);
const marking: fc.Arbitrary<ViewMarking> = fc.dictionary(
	fc.constantFrom("p", "q", "r", "constructor"),
	fc.array(token, { maxLength: 5 }),
);

/** An oracle that does not use `tokenKey`: equal JSON values give equal text, whatever the order of their keys. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value !== "object" || value === null) return JSON.stringify(value);
	const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
	return `{${fields.map(([key, field]) => `${key}:${canonical(field)}`).join(",")}}`;
}

function counts(tokens: readonly unknown[]): ReadonlyMap<string, number> {
	const result = new Map<string, number>();
	for (const key of tokens.map(canonical)) result.set(key, (result.get(key) ?? 0) + 1);
	return result;
}

/** `before` minus `gone` plus `arrived`, without the keys that end at zero. */
function rebuilt(
	before: ReadonlyMap<string, number>,
	gone: ReadonlyMap<string, number>,
	arrived: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
	const result = new Map(before);
	for (const [key, count] of gone) result.set(key, (result.get(key) ?? 0) - count);
	for (const [key, count] of arrived) result.set(key, (result.get(key) ?? 0) + count);
	return new Map([...result].filter(([, count]) => count !== 0));
}

test.prop([marking, marking])(
	"before minus removed plus added is after, and no place has an equal token on both sides",
	(before, after) => {
		const { removed, added } = markingChange(before, after);
		for (const place of new Set([...Object.keys(before), ...Object.keys(after)])) {
			const gone = counts(viewTokens(removed, place));
			const arrived = counts(viewTokens(added, place));
			expect(rebuilt(counts(viewTokens(before, place)), gone, arrived)).toStrictEqual(
				counts(viewTokens(after, place)),
			);
			expect([...gone.keys()].filter((key) => arrived.has(key))).toStrictEqual([]);
			expect([...gone.values(), ...arrived.values()].every((count) => count > 0)).toBe(true);
		}
		expect(Object.values(removed).every((tokens) => tokens.length > 0)).toBe(true);
		expect(Object.values(added).every((tokens) => tokens.length > 0)).toBe(true);
	},
);

test("a marking change keeps token values, counts duplicates and ignores the order of object keys", () => {
	expect(
		markingChange(
			{ orders: ["first", "first", { a: 1, b: 2 }], free: ["slot"], idle: [] },
			{ orders: ["first", { b: 2, a: 1 }], busy: [{ order: "first" }], free: ["slot"] },
		),
	).toStrictEqual({ removed: { orders: ["first"] }, added: { busy: [{ order: "first" }] } });
	expect(markingChange({}, {})).toStrictEqual({ removed: {}, added: {} });
});

test("a marking change rejects a token that is not a JSON value", () => {
	expect(() => markingChange({ p: [undefined] }, {})).toThrow("A displayed token must be a JSON value");
	expect(() => markingChange({ p: [{ run: () => 1 }] }, { p: [1] })).toThrow(TypeError);
});
