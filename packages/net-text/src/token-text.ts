import type { Token } from "@petrus/petri-net";

/** A token as the text format writes it: JSON, with Jensen's unit value `()` for `null`. */
export function tokenText(token: Token): string {
	return token === null ? "()" : JSON.stringify(token);
}
