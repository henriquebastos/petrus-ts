import type { Name } from "@petrus/net-text";
import { maxTermCount, printTerms, tokenText } from "@petrus/net-text";
import type { Binding, Marking, PlaceId, Token, TransitionId } from "@petrus/petri-net";
import { tokenKey, tokensAt } from "@petrus/petri-net";
import type { BindingTerm, Condition, PlayDocument, PlayStatement } from "./document.ts";
import { elementText } from "./run.ts";

/** Writes a play document as text, one statement on each line. Parsing the text gives the same document. */
export function printPlay(document: PlayDocument): string {
	return document.statements.map((statement) => `${statementText(statement)}\n`).join("");
}

type StatementOf<K extends PlayStatement["kind"]> = Extract<PlayStatement, { readonly kind: K }>;

const printers: { readonly [K in PlayStatement["kind"]]: (statement: StatementOf<K>) => string } = {
	play: ({ name, title }) => [`play ${name.text}`, ...(title === undefined ? [] : [JSON.stringify(title)])].join(" "),
	net: ({ file }) => `net ${JSON.stringify(file)}`,
	fire: ({ transition, binding }) => `fire ${bindingLine(transition.text, binding)}`,
	reserve: ({ transition, binding }) => `reserve ${bindingLine(transition.text, binding)}`,
	complete: ({ transition, variant, binding, value }) =>
		completeLine(transition.text, variant.text, binding, value?.token),
	inject: ({ place, tokens }) => `inject (${place.text}) <- ${printTerms(tokens)}`,
	expect: ({ condition }) => `expect ${conditionText(condition)}`,
};

function bindingLine(transition: string, binding: readonly BindingTerm[]): string {
	return [
		`[${transition}]`,
		binding.map(({ variable, value }) => `${variable.text} = ${tokenText(value.token)}`).join(", "),
	]
		.join(" ")
		.trimEnd();
}

function completeLine(
	transition: string,
	variant: string,
	binding: readonly BindingTerm[],
	value: Token | undefined,
): string {
	const base = [
		`complete [${transition}] ${variant}`,
		binding.map(({ variable, value: lit }) => `${variable.text} = ${tokenText(lit.token)}`).join(", "),
	]
		.join(" ")
		.trimEnd();
	return value === undefined ? base : `${base} <- ${tokenText(value)}`;
}

function statementText<K extends PlayStatement["kind"]>(statement: StatementOf<K>): string {
	const printer: (statement: StatementOf<K>) => string = printers[statement.kind];
	return printer(statement);
}

type ConditionOf<K extends Condition["kind"]> = Extract<Condition, { readonly kind: K }>;

const conditionPrinters: { readonly [K in Condition["kind"]]: (condition: ConditionOf<K>) => string } = {
	holds: ({ place, tokens }) => `(${place.text}) == ${printTerms(tokens)}`,
	empty: ({ place }) => `(${place.text}) empty`,
	count: ({ place, count }) => `(${place.text}) count ${String(count)}`,
	"in-flight-empty": ({ handler }) => `[${handler.text}] empty`,
	"in-flight-count": ({ handler, count }) => `[${handler.text}] count ${String(count)}`,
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

/** One step in a counterexample trace: a plain firing, a handler reservation, or a handler variant completion. */
export type PlayStepElement =
	| { readonly kind: "fire"; readonly transition: TransitionId; readonly binding: Binding }
	| { readonly kind: "reserve"; readonly transition: TransitionId; readonly binding: Binding }
	| {
			readonly kind: "complete";
			readonly transition: TransitionId;
			readonly binding: Binding;
			readonly variant: string;
			readonly value: Token;
	  };

/** One in-flight handler activation present at the end of a counterexample trace. */
export type PlayInFlight = { readonly transition: TransitionId; readonly binding: Binding };

/** Formats a `PlayStepElement` as its `.play` step line (`fire`, `reserve`, or `complete`). */
export function playStepText(step: PlayStepElement): string {
	switch (step.kind) {
		case "fire":
			return `fire ${elementText(step)}`;
		case "reserve":
			return `reserve ${elementText(step)}`;
		case "complete": {
			const values = Object.entries(step.binding).map(([name, token]) => `${name} = ${tokenText(token)}`);
			const head = [`complete [${step.transition}] ${step.variant}`, values.join(", ")].join(" ").trimEnd();
			return step.value === null ? head : `${head} <- ${tokenText(step.value)}`;
		}
	}
}

/** A path of a counterexample and the marking (plus any in-flight handlers) it reaches, to write as a play. */
export type Counterexample = {
	/** The file of the net, for the `net` line, as a play next to it names it. */
	readonly net: string | undefined;
	readonly path: readonly PlayStepElement[];
	readonly marking: Marking;
	/** In-flight handler activations at the end of the path (empty for plain nets). */
	readonly inFlight?: readonly PlayInFlight[] | undefined;
	/** Whether the play ends with `expect quiescent`: the path reaches a dead marking. */
	readonly quiescent: boolean;
	/**
	 * Places for which the play expects `empty` when they hold no token at the end. Whether a dead marking is final
	 * depends on its empty places, so a play to a deadlock lists every place of the net; other plays list none.
	 */
	readonly empty: readonly PlaceId[];
};

/**
 * The lines of a play that replays a counterexample: a `net` line, a step for each boundary action, an `expect`
 * step for each place that holds tokens and each handler with in-flight activations, and one for each empty place.
 */
export function counterexamplePlay({
	net,
	path,
	marking,
	inFlight,
	quiescent,
	empty,
}: Counterexample): readonly string[] {
	return [
		...(net === undefined ? [] : [`net ${JSON.stringify(net)}`]),
		...path.map(playStepText),
		...Object.entries(marking)
			.filter(([, tokens]) => tokens.length > 0)
			.map(([place, tokens]) => `expect (${place}) == ${multisetText(tokens)}`),
		...inFlightExpectLines(inFlight),
		...empty.filter((place) => tokensAt(marking, place).length === 0).map((place) => `expect (${place}) empty`),
		...(quiescent ? ["expect quiescent"] : []),
	];
}

function inFlightExpectLines(inFlight: Counterexample["inFlight"]): readonly string[] {
	const counts = new Map<TransitionId, number>();
	for (const active of inFlight ?? []) {
		counts.set(active.transition, (counts.get(active.transition) ?? 0) + 1);
	}
	return [...counts].map(([handler, count]) => `expect [${handler}] count ${String(count)}`);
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
