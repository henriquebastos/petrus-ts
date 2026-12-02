import type { Token } from "@petrus/petri-net";

/**
 * A token as the text format writes it: JSON, with Jensen's unit value `()` for `null`, and a space after each `:`
 * and `,` of an object or an array, as in `{"id": 1, "tags": ["a", "b"]}`.
 */
export function tokenText(token: Token): string {
	return token === null ? "()" : jsonText(token);
}

function jsonText(token: Token): string {
	if (typeof token !== "object" || token === null) {
		return JSON.stringify(token);
	}
	return isList(token) ? `[${token.map(jsonText).join(", ")}]` : objectText(token);
}

function objectText(token: Readonly<Record<string, Token>>): string {
	const entries = Object.entries(token).map(([key, value]) => `${JSON.stringify(key)}: ${jsonText(value)}`);
	return `{${entries.join(", ")}}`;
}

function isList(token: readonly Token[] | Readonly<Record<string, Token>>): token is readonly Token[] {
	return Array.isArray(token);
}
