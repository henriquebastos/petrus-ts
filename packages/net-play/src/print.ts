import type { Name } from "@petrus/net-text";
import { maxTermCount, printTerms, tokenText } from "@petrus/net-text";
import type { BindingElement, Marking, PlaceId, Token } from "@petrus/petri-net";
import { tokenKey, tokensAt } from "@petrus/petri-net";
import type { Condition, PlayDocument, PlayStatement } from "./document.ts";
import { elementText } from "./run.ts";

/** Writes a play document as text, one statement on each line. Parsing the text gives the same document. */
export function printPlay(document: PlayDocument): string {
	return document.statements.map((statement) => `${statementText(statement)}\n`).join("");
}

type StatementOf<K extends PlayStatement["kind"]> = Extract<PlayStatement, { readonly kind: K }>;

const printers: { readonly [K in PlayStatement["kind"]]: (statement: StatementOf<K>) => string } = {
	play: ({ name, title }) => [`play ${name.text}`, ...(title === undefined ? [] : [JSON.stringify(title)])].join(" "),
	net: ({ file }) => `net ${JSON.stringify(file)}`,
	fire: ({ transition, binding }) =>
		`fire ${[`[${transition.text}]`, binding.map(({ variable, value }) => `${variable.text} = ${tokenText(value.token)}`).join(", ")].join(" ").trimEnd()}`,
	inject: ({ place, tokens }) => `inject (${place.text}) <- ${printTerms(tokens)}`,
	expect: ({ condition }) => `expect ${conditionText(condition)}`,
};

function statementText<K extends PlayStatement["kind"]>(statement: StatementOf<K>): string {
	const printer: (statement: StatementOf<K>) => string = printers[statement.kind];
	return printer(statement);
}

type ConditionOf<K extends Condition["kind"]> = Extract<Condition, { readonly kind: K }>;

const conditionPrinters: { readonly [K in Condition["kind"]]: (condition: ConditionOf<K>) => string } = {
	holds: ({ place, tokens }) => `(${place.text}) == ${printTerms(tokens)}`,
	empty: ({ place }) => `(${place.text}) empty`,
	count: ({ place, count }) => `(${place.text}) count ${String(count)}`,
	enabled: ({ transitions }) => `enabled ${transitionsText(transitions)}`,
	"not enabled": ({ transitions }) => `not enabled ${transitionsText(transitions)}`,
	quiescent: () => "quiescent",
};

function conditionText<K extends Condition["kind"]>(condition: ConditionOf<K>): string {
	const printer: (condition: ConditionOf<K>) => string = conditionPrinters[condition.kind];
	return printer(condition);
}

function transitionsText(names: readonly Name[]): string {
	return names.map(({ text }) => `[${text}]`).join(" ");
}

/** A path of a counterexample and the marking it reaches, to write as a play. */
export type Counterexample = {
	/** The file of the net, for the `net` line, as a play next to it names it. */
	readonly net: string | undefined;
	readonly path: readonly BindingElement[];
	readonly marking: Marking;
	/** Whether the play ends with `expect quiescent`: the path reaches a dead marking. */
	readonly quiescent: boolean;
	/**
	 * Places for which the play expects `empty` when they hold no token at the end. Whether a dead marking is final
	 * depends on its empty places, so a play to a deadlock lists every place of the net; other plays list none.
	 */
	readonly empty: readonly PlaceId[];
};

/**
 * The lines of a play that replays a counterexample: a `net` line, a `fire` step for each binding element, an
 * `expect` step for each place that holds tokens at the end, and one for each place of `empty` that holds none. A
 * play next to the net file passes with net-play.
 */
export function counterexamplePlay({ net, path, marking, quiescent, empty }: Counterexample): readonly string[] {
	return [
		...(net === undefined ? [] : [`net ${JSON.stringify(net)}`]),
		...path.map((element) => `fire ${elementText(element)}`),
		...Object.entries(marking)
			.filter(([, tokens]) => tokens.length > 0)
			.map(([place, tokens]) => `expect (${place}) == ${multisetText(tokens)}`),
		...empty.filter((place) => tokensAt(marking, place).length === 0).map((place) => `expect (${place}) empty`),
		...(quiescent ? ["expect quiescent"] : []),
	];
}

/** Equal tokens as one or more counted terms, in order of first appearance: `2 * "a", "b"`. */
function multisetText(tokens: readonly Token[]): string {
	const counts = new Map<string, { readonly token: Token; count: number }>();
	for (const token of tokens) {
		const entry = counts.get(tokenKey(token)) ?? { token, count: 0 };
		entry.count += 1;
		counts.set(tokenKey(token), entry);
	}
	return [...counts.values()].flatMap(({ token, count }) => countedTerms(token, count)).join(", ");
}

function countedTerms(token: Token, count: number): readonly string[] {
	const text = tokenText(token);
	const terms: string[] = [];
	for (let left = count; left > 0; left -= maxTermCount) {
		const chunk = Math.min(left, maxTermCount);
		terms.push(chunk === 1 ? text : `${String(chunk)} * ${text}`);
	}
	return terms;
}
