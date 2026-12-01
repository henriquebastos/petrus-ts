import type { Result, Token } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error, join } from "./diagnostic.ts";
import type {
	ChainArc,
	ChainNode,
	Expression,
	Literal,
	Name,
	NetDocument,
	Statement,
	Term,
	WeightedPlace,
} from "./document.ts";
import type { Lexeme, LexemeKind } from "./lexer.ts";
import { lex } from "./lexer.ts";

/** A parsed document and the errors of the lines it could not read. Such a line is not in the document. */
export type ParsedNet = { readonly document: NetDocument; readonly diagnostics: readonly Diagnostic[] };

/**
 * Reads a net file. Each line holds one statement; `//` starts a comment. A line with an error gives one error, at
 * the first lexeme the parser did not expect, and the parser goes on with the next line.
 */
export function parseNet(source: string): ParsedNet {
	const { lines, diagnostics } = lex(source);
	const results = lines.map(statementOf);
	return {
		document: { statements: results.flatMap((result) => (result.ok ? [result.value] : [])) },
		diagnostics: [...diagnostics, ...results.flatMap((result) => (result.ok ? [] : [result.error]))].toSorted(
			(one, other) => one.span.start - other.span.start,
		),
	};
}

/**
 * The lexemes of one line, the next one to read, and the first error. After an error the parse goes on to the end
 * of the line, as each loop takes a lexeme, but it keeps only the first error, and the line gives no statement.
 */
type Cursor = { readonly lexemes: readonly Lexeme[]; index: number; failure: Diagnostic | undefined };

function statementOf(lexemes: readonly Lexeme[]): Result<Statement, Diagnostic> {
	const cursor: Cursor = { lexemes, index: 0, failure: undefined };
	const parsed = statement(cursor);
	if (cursor.index < lexemes.length) {
		fail(cursor, "the end of the line");
	}
	return cursor.failure === undefined ? ok(parsed) : err(cursor.failure);
}

const keywords = new Map<string, (cursor: Cursor, start: Span) => Statement>([
	["net", netStatement],
	["colour", colourStatement],
	["place", placeStatement],
	["marking", markingStatement],
	["final", finalStatement],
	["invariant", invariantStatement],
	["guard", guardStatement],
]);

function statement(cursor: Cursor): Statement {
	const first = peek(cursor);
	const keyword = first?.kind === "word" ? keywords.get(first.text) : undefined;
	if (first === undefined || keyword === undefined) {
		return chain(cursor);
	}
	cursor.index += 1;
	return keyword(cursor, first.span);
}

function netStatement(cursor: Cursor, start: Span): Statement {
	const name = word(cursor, "the name of the net");
	const title = stringAt(cursor);
	return { kind: "net", name, title, span: spanFrom(cursor, start) };
}

function colourStatement(cursor: Cursor, start: Span): Statement {
	const name = word(cursor, "the name of the colour set");
	expect(cursor, "=", "`=` and the tokens of the colour set");
	const values = [literal(cursor)];
	while (accept(cursor, "|") !== undefined) {
		values.push(literal(cursor));
	}
	if (isAt(cursor, ",")) {
		fail(cursor, "`|` between the values of a colour set");
	}
	return { kind: "colour", name, values, span: spanFrom(cursor, start) };
}

function placeStatement(cursor: Cursor, start: Span): Statement {
	const place = placeName(cursor);
	expect(cursor, ":", "`:` and the colour set of the place");
	const colour = word(cursor, "the name of a colour set");
	return { kind: "place", place, colour, span: spanFrom(cursor, start) };
}

function markingStatement(cursor: Cursor, start: Span): Statement {
	expect(cursor, "initial", "`initial`");
	const place = placeName(cursor);
	expect(cursor, "<-", "`<-` and the tokens of the place");
	const tokens = terms(cursor);
	return { kind: "marking", place, tokens, span: spanFrom(cursor, start) };
}

function guardStatement(cursor: Cursor, start: Span): Statement {
	expect(cursor, "[", "`[` and the name of a transition");
	const transition = word(cursor, "the name of the transition");
	expect(cursor, "]", "`]`");
	const expression = expressionOf(take(cursor, "cel", "a CEL expression in backticks"));
	return { kind: "guard", transition, expression, span: spanFrom(cursor, start) };
}

/** The expression of a `cel` lexeme: its text without the backticks. */
function expressionOf({ text, span }: Lexeme): Expression {
	return { source: text.slice(1, -1), span };
}

function finalStatement(cursor: Cursor, start: Span): Statement {
	const alternatives = [placeSum(cursor)];
	while (accept(cursor, ",") !== undefined) {
		alternatives.push(placeSum(cursor));
	}
	return { kind: "final", alternatives, span: spanFrom(cursor, start) };
}

function placeSum(cursor: Cursor): readonly Name[] {
	const places = [placeName(cursor)];
	while (accept(cursor, "+") !== undefined) {
		places.push(placeName(cursor));
	}
	return places;
}

function invariantStatement(cursor: Cursor, start: Span): Statement {
	const name = stringAt(cursor) ?? fail(cursor, "the name of the invariant, a string").text;
	const sum = [weightedPlace(cursor, minus(cursor))];
	for (let sign = signAhead(cursor); sign !== undefined; sign = signAhead(cursor)) {
		sum.push(weightedPlace(cursor, sign));
	}
	expect(cursor, "=", "`+`, `-` or `=` and the constant");
	const constant = minus(cursor) * integer(cursor, "an integer constant");
	return { kind: "invariant", name, sum, constant, span: spanFrom(cursor, start) };
}

/** -1 after a `-`, which it reads, and 1 otherwise. */
function minus(cursor: Cursor): number {
	return accept(cursor, "-") === undefined ? 1 : -1;
}

function signAhead(cursor: Cursor): number | undefined {
	if (accept(cursor, "+") !== undefined) {
		return 1;
	}
	return accept(cursor, "-") === undefined ? undefined : -1;
}

function weightedPlace(cursor: Cursor, sign: number): WeightedPlace {
	const weight = peek(cursor)?.kind === "number" ? integer(cursor, "an integer weight") : 1;
	return { weight: sign * weight, place: placeName(cursor) };
}

function chain(cursor: Cursor): Statement {
	const start = peek(cursor)?.span;
	const nodes = [node(cursor)];
	const arcs: ChainArc[] = [];
	do {
		arcs.push(arc(cursor));
		nodes.push(node(cursor));
	} while (["->", "-"].some((text) => isAt(cursor, text)));
	return { kind: "chain", nodes, arcs, span: spanFrom(cursor, start ?? hereSpan(cursor)) };
}

function node(cursor: Cursor): ChainNode {
	if (isAt(cursor, "[")) {
		cursor.index += 1;
		const name = word(cursor, "the name of the transition");
		expect(cursor, "]", "`]`");
		return { kind: "transition", name };
	}
	if (!isAt(cursor, "(")) {
		fail(
			cursor,
			"a statement (net, colour, place, marking, final, invariant or guard), a place (name) or a transition [name]",
		);
	}
	return { kind: "place", name: placeName(cursor) };
}

function arc(cursor: Cursor): ChainArc {
	const bare = accept(cursor, "->");
	if (bare !== undefined) {
		return { inscription: [], span: bare.span };
	}
	const start = expect(cursor, "-", "an arc: `->` or `-` inscription `->`");
	const inscription = terms(cursor);
	expect(cursor, "->", "`,` or `->`");
	return { inscription, span: spanFrom(cursor, start) };
}

function placeName(cursor: Cursor): Name {
	expect(cursor, "(", "a place: `(` name `)`");
	const name = word(cursor, "the name of a place");
	expect(cursor, ")", "`)`");
	return name;
}

function terms(cursor: Cursor): readonly Term[] {
	const list = [term(cursor)];
	while (accept(cursor, ",") !== undefined) {
		list.push(term(cursor));
	}
	return list;
}

function term(cursor: Cursor): Term {
	const start = hereSpan(cursor);
	const count = peek(cursor, 1)?.text === "*" ? countOf(cursor) : 1;
	const value = termValue(cursor);
	return { count, value, span: spanFrom(cursor, start) };
}

function termValue(cursor: Cursor): Term["value"] {
	const next = peek(cursor);
	if (next?.kind === "cel") {
		cursor.index += 1;
		return { kind: "expression", expression: expressionOf(next) };
	}
	return variableOrToken(cursor);
}

function variableOrToken(cursor: Cursor): Term["value"] {
	const next = peek(cursor);
	if (next?.kind === "word" && !wordTokens.has(next.text)) {
		cursor.index += 1;
		return { kind: "variable", name: next.text };
	}
	return { kind: "token", token: literal(cursor).token };
}

/** The largest count of a term. A count makes that many tokens, so a larger one would only exhaust memory. */
const maxCount = 10_000;

function isCount(count: number): boolean {
	return Number.isSafeInteger(count) && count >= 1 && count <= maxCount;
}

/** The count before `*`: a whole number from 1 to `maxCount`. */
function countOf(cursor: Cursor): number {
	const lexeme = peek(cursor);
	const count = lexeme?.kind === "number" ? Number(lexeme.text) : Number.NaN;
	if (!isCount(count)) {
		fail(cursor, `a count from 1 to ${String(maxCount)}`);
	}
	cursor.index += 2;
	return count;
}

const wordTokens = new Map<string, Token>([
	["true", true],
	["false", false],
	["null", null],
]);

function literal(cursor: Cursor): Literal {
	const start = hereSpan(cursor);
	const text = stringAt(cursor);
	if (text !== undefined) {
		return { token: text, span: start };
	}
	if (accept(cursor, "(") !== undefined) {
		expect(cursor, ")", "`)` of the unit token `()`");
		return { token: null, span: spanFrom(cursor, start) };
	}
	return wordOrNumber(cursor, start);
}

function wordOrNumber(cursor: Cursor, start: Span): Literal {
	const first = peek(cursor);
	if (first?.kind === "word" && wordTokens.has(first.text)) {
		cursor.index += 1;
		return { token: wordTokens.get(first.text) ?? null, span: start };
	}
	return numberLiteral(cursor, start);
}

function numberLiteral(cursor: Cursor, start: Span): Literal {
	const sign = minus(cursor);
	const lexeme = take(cursor, "number", "a token: a JSON string, number, true, false, null or ()");
	const magnitude = Number(lexeme.text);
	if (!Number.isFinite(magnitude)) {
		// A colour set holds only JSON values, and JSON has no infinity (packages/petri-net/src/net.ts).
		fail(cursor, "a finite number", lexeme);
	}
	return { token: sign * magnitude, span: spanFrom(cursor, start) };
}

function integer(cursor: Cursor, what: string): number {
	const lexeme = take(cursor, "number", what);
	const value = Number(lexeme.text);
	if (!Number.isSafeInteger(value)) {
		fail(cursor, what, lexeme);
	}
	return value;
}

/** The value of the string lexeme that comes next, which it reads, or `undefined` when no string comes next. */
function stringAt(cursor: Cursor): string | undefined {
	const lexeme = peek(cursor);
	if (lexeme?.kind !== "string") {
		return undefined;
	}
	cursor.index += 1;
	try {
		// The lexer takes only text in quotes, so the parse gives a string or throws.
		return String(JSON.parse(lexeme.text));
	} catch {
		return fail(cursor, "a JSON string: an escape or a control character is not valid", lexeme).text;
	}
}

function word(cursor: Cursor, what: string): Name {
	const { text, span } = take(cursor, "word", what);
	return { text, span };
}

function peek(cursor: Cursor, ahead = 0): Lexeme | undefined {
	return cursor.lexemes[cursor.index + ahead];
}

/** Whether the next lexeme is the symbol or word `text`. A string lexeme has its quotes, so it never matches. */
function isAt(cursor: Cursor, text: string): boolean {
	return peek(cursor)?.text === text;
}

function accept(cursor: Cursor, text: string): Lexeme | undefined {
	const next = peek(cursor);
	if (!isAt(cursor, text)) {
		return undefined;
	}
	cursor.index += 1;
	return next;
}

/** The span of the expected symbol, or of the place where it is missing. */
function expect(cursor: Cursor, text: string, what: string): Span {
	return (accept(cursor, text) ?? fail(cursor, what)).span;
}

function take(cursor: Cursor, kind: LexemeKind, what: string): Lexeme {
	const next = peek(cursor);
	if (next?.kind !== kind) {
		return fail(cursor, what);
	}
	cursor.index += 1;
	return next;
}

/** Records the first error of the line and returns an empty lexeme in its place. */
function fail(cursor: Cursor, what: string, found: Lexeme | undefined = peek(cursor)): Lexeme {
	const span = found?.span ?? hereSpan(cursor);
	cursor.failure ??= error("PT103", `expected ${what}, found ${described(found)}`, span);
	// Stryker disable next-line StringLiteral: a line with an error gives no statement, so no one reads this text
	return { kind: "symbol", text: "", span };
}

function described(found: Lexeme | undefined): string {
	return found === undefined ? "the end of the line" : `\`${found.text}\``;
}

/** The span of the next lexeme, or an empty span after the last one. */
function hereSpan(cursor: Cursor): Span {
	const next = cursor.lexemes[cursor.index];
	if (next !== undefined) {
		return next.span;
	}
	const last = cursor.lexemes.at(-1)?.span ?? { start: 0, end: 0, line: 1, column: 1 };
	return { start: last.end, end: last.end, line: last.line, column: last.column + last.end - last.start };
}

function spanFrom(cursor: Cursor, start: Span): Span {
	return join(start, cursor.lexemes[cursor.index - 1]?.span ?? start);
}
