import { tokenText } from "@petrus/net-text";
import type { BindingElement, Marking, Token } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";

/**
 * One line for each binding element, in firing order: `label: [transition] variable = token, ...`. An empty path
 * is one line that names the initial marking.
 */
export function pathLines(label: string, path: readonly BindingElement[]): readonly string[] {
	if (path.length === 0) {
		return [`${label}: nothing; the initial marking`];
	}
	return path.map(({ transition, binding }) => {
		const values = Object.entries(binding).map(([variable, token]) => `${variable} = ${tokenText(token)}`);
		return [`${label}: [${transition}]`, values.join(", ")].join(" ").trimEnd();
	});
}

/**
 * The marking after the path: a heading, then one `marking initial` line for each place that holds tokens, so an
 * agent can paste the lines into a file as its start: `marking initial (place) <- 2 * "a", "b"`.
 */
export function markingLines(marking: Marking): readonly string[] {
	const places = Object.entries(marking).filter(([, tokens]) => tokens.length > 0);
	if (places.length === 0) {
		return ["marking after the path: every place is empty"];
	}
	return [
		"marking after the path:",
		...places.map(([place, tokens]) => `  marking initial (${place}) <- ${multiset(tokens)}`),
	];
}

/** Equal tokens as one term with a count, in order of first appearance. */
function multiset(tokens: readonly Token[]): string {
	const counts = new Map<string, { readonly token: Token; count: number }>();
	for (const token of tokens) {
		const entry = counts.get(tokenKey(token)) ?? { token, count: 0 };
		entry.count += 1;
		counts.set(tokenKey(token), entry);
	}
	return [...counts.values()]
		.map(({ token, count }) => (count === 1 ? tokenText(token) : `${String(count)} * ${tokenText(token)}`))
		.join(", ");
}
