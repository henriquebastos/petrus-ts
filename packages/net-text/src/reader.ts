import type { Result, Token } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error, join } from "./diagnostic.ts";
import type { Expression, Literal, Name, Term } from "./document.ts";
import type { Lexeme, LexemeKind } from "./lexer.ts";
import { lex } from "./lexer.ts";

/** The values of the lines that read, and the errors of the others and of the lexer, in source order. */
export type ReadLines<T> = { readonly values: readonly T[]; readonly diagnostics: readonly Diagnostic[] };

/**
 * Lexes the source and reads each line with `read`. A line with an error gives one error and no value; the other
 * lines are read.
 */
export function readLines<T>(source: string, read: (reader: LineReader) => T): ReadLines<T> {
	const { lines, diagnostics } = lex(source);
	const results = lines.map((lexemes) => readLine(lexemes, read));
	return {
		values: results.flatMap((result) => (result.ok ? [result.value] : [])),
		diagnostics: [...diagnostics, ...results.flatMap((result) => (result.ok ? [] : [result.error]))].toSorted(
			(one, other) => one.span.start - other.span.start,
		),
	};
}

/**
 * Reads one line of lexemes with `read`, which must take every lexeme. The result is the value, or the first error
 * of the line: PT103 at the first lexeme the reader did not expect. The `.pnet` parser and the `.play` parser of
 * net-play read their lines with this and the functions below.
 */
function readLine<T>(lexemes: readonly Lexeme[], read: (reader: LineReader) => T): Result<T, Diagnostic> {
	const reader: LineReader = { lexemes, index: 0, failure: undefined };
	const value = read(reader);
	if (reader.index < lexemes.length) {
		failExpecting(reader, "the end of the line");
	}
	return reader.failure === undefined ? ok(value) : err(reader.failure);
}

/**
 * The lexemes of one line, the index of the next one to read, and the first error. A parser moves `index` past a
 * keyword it has looked at with `peek`; the functions of this module do the rest.
 */
export type LineReader = { readonly lexemes: readonly Lexeme[]; index: number; failure: Diagnostic | undefined };

/** The expression of a `cel` lexeme: its text without the backticks. */
export function expressionOf({ text, span }: Lexeme): Expression {
	return { source: text.slice(1, -1), span };
}

/** -1 after a `-`, which it reads, and 1 otherwise. */
export function readMinus(cursor: LineReader): number {
	return acceptSymbol(cursor, "-") === undefined ? 1 : -1;
}

/** A place: `(` name `)`. Supports qualified names such as `a.place` or `t:busy`. */
export function readPlace(cursor: LineReader): Name {
	expectSymbol(cursor, "(", "a place: `(` name `)`");
	const name = readQualifiedWord(cursor, "the name of a place");
	expectSymbol(cursor, ")", "`)`");
	return name;
}

/** Terms separated by commas: `2 * x, "a", `n + 1``. Each is a variable, a token or an expression, with a count. */
export function readTerms(cursor: LineReader, maxDepth: number = maxTokenDepth): readonly Term[] {
	const list = [term(cursor, maxDepth)];
	while (acceptSymbol(cursor, ",") !== undefined) {
		list.push(term(cursor, maxDepth));
	}
	return list;
}

function term(cursor: LineReader, maxDepth: number): Term {
	const start = hereSpan(cursor);
	const weight = peek(cursor, 1)?.text === "*" ? { count: countOf(cursor), countSpan: start } : { count: 1 };
	const value = termValue(cursor, maxDepth);
	const next = peek(cursor);
	if (isNumber(value) && startsTerm(next)) {
		failExpecting(
			cursor,
			`\`*\` between a count and its token, as in \`2 * ()\`, or \`,\` between two terms${arcEnd(next)}`,
		);
	}
	return { ...weight, value, span: spanSince(cursor, start) };
}

function isNumber(value: Term["value"]): boolean {
	// Stryker disable next-line ConditionalExpression: a variable or an expression has no token, so typeof finds no number
	return value.kind === "token" && typeof value.token === "number";
}

/** A number followed by one of these most likely misses the `*` of a count. */
function startsTerm(lexeme: Lexeme | undefined): boolean {
	return openers.has(lexeme?.text) || termKinds.has(lexeme?.kind);
}

const openers: ReadonlySet<string | undefined> = new Set(["(", "{", "["]);

/** A `[` after a number may be the transition after an arc that misses its `->`. */
function arcEnd(next: Lexeme | undefined): string {
	return next?.text === "[" ? ", or the `->` that ends an arc" : "";
}

const termKinds: ReadonlySet<LexemeKind | undefined> = new Set<LexemeKind>(["string", "number", "word", "cel"]);

function termValue(cursor: LineReader, maxDepth: number): Term["value"] {
	const next = peek(cursor);
	if (next?.kind === "cel") {
		cursor.index += 1;
		return { kind: "expression", expression: expressionOf(next) };
	}
	return variableOrToken(cursor, maxDepth);
}

function variableOrToken(cursor: LineReader, maxDepth: number): Term["value"] {
	const next = peek(cursor);
	if (next?.kind === "word" && !wordTokens.has(next.text)) {
		cursor.index += 1;
		return { kind: "variable", name: next.text };
	}
	return { kind: "token", token: readLiteral(cursor, maxDepth).token };
}

/** The largest count of a single term (`10000 * x`). Larger multisets split across multiple terms. */
export const maxTermCount = 10_000;

function isCount(count: number): boolean {
	return Number.isSafeInteger(count) && count >= 1 && count <= maxTermCount;
}

/** The count before `*`: a whole number from 1 to `maxTermCount`. */
function countOf(cursor: LineReader): number {
	const lexeme = peek(cursor);
	const count = lexeme?.kind === "number" ? Number(lexeme.text) : Number.NaN;
	if (!isCount(count)) {
		failExpecting(cursor, `a count from 1 to ${String(maxTermCount)}`);
	}
	cursor.index += 2;
	return count;
}

const wordTokens = new Map<string, Token>([
	["true", true],
	["false", false],
	["null", null],
]);

/**
 * A token: a JSON string, number, `true`, `false`, `null`, `()` for `null`, an object `{"key": token, ...}` or an
 * array `[token, ...]`.
 */
export function readLiteral(cursor: LineReader, maxDepth: number = maxTokenDepth): Literal {
	return literal(cursor, 0, maxDepth);
}

/** How deep objects and arrays may nest in a net token. Handler busy bindings add one level in plays (33). */
export const maxTokenDepth = 32;

function literal(cursor: LineReader, depth: number, maxDepth: number): Literal {
	const start = hereSpan(cursor);
	const text = readString(cursor);
	if (text !== undefined) {
		return { token: text, span: start };
	}
	if (acceptSymbol(cursor, "(") !== undefined) {
		expectSymbol(cursor, ")", "`)` of the unit token `()`");
		return { token: null, span: spanSince(cursor, start) };
	}
	return aggregate(cursor, depth, maxDepth, start);
}

function aggregate(cursor: LineReader, depth: number, maxDepth: number, start: Span): Literal {
	const reader = aggregateReaders.get(peek(cursor)?.text);
	if (reader === undefined) {
		return wordOrNumber(cursor, start);
	}
	if (depth >= maxDepth) {
		failExpecting(cursor, `a token that nests objects and arrays at most ${String(maxDepth)} deep`);
		return { token: null, span: start };
	}
	cursor.index += 1;
	return { token: reader(cursor, depth + 1, maxDepth), span: spanSince(cursor, start) };
}

const aggregateReaders = new Map<string | undefined, (cursor: LineReader, depth: number, maxDepth: number) => Token>([
	["{", objectEntries],
	["[", arrayItems],
]);

/** The entries of an object after its `{`, to its `}`. A key is a JSON string, and an object has each key once. */
function objectEntries(cursor: LineReader, depth: number, maxDepth: number): Token {
	const entries = new Map<string, Token>();
	if (acceptSymbol(cursor, "}") === undefined) {
		do {
			const key = objectKey(cursor, entries);
			expectSymbol(cursor, ":", "`:` and the value of the key");
			entries.set(key, literal(cursor, depth, maxDepth).token);
		} while (acceptSymbol(cursor, ",") !== undefined);
		expectSymbol(cursor, "}", "`,` or the `}` that closes the object");
	}
	return Object.fromEntries(entries);
}

function objectKey(cursor: LineReader, entries: ReadonlyMap<string, Token>): string {
	const lexeme = peek(cursor);
	const key = readString(cursor) ?? failExpecting(cursor, "a key of the object: a JSON string").text;
	if (entries.has(key)) {
		fail(
			cursor,
			error("PT104", `the object has the key ${JSON.stringify(key)} twice`, lexeme?.span ?? hereSpan(cursor)),
		);
	}
	return key;
}

/** The items of an array after its `[`, to its `]`. */
function arrayItems(cursor: LineReader, depth: number, maxDepth: number): Token {
	const items: Token[] = [];
	if (acceptSymbol(cursor, "]") === undefined) {
		do {
			items.push(literal(cursor, depth, maxDepth).token);
		} while (acceptSymbol(cursor, ",") !== undefined);
		expectSymbol(cursor, "]", "`,` or the `]` that closes the array");
	}
	return items;
}

/** Records the first error of the line. */
export function fail(cursor: LineReader, diagnostic: Diagnostic): void {
	cursor.failure ??= diagnostic;
}

function wordOrNumber(cursor: LineReader, start: Span): Literal {
	const first = peek(cursor);
	if (first?.kind === "word" && wordTokens.has(first.text)) {
		cursor.index += 1;
		return { token: wordTokens.get(first.text) ?? null, span: start };
	}
	return numberLiteral(cursor, start);
}

function numberLiteral(cursor: LineReader, start: Span): Literal {
	const sign = readMinus(cursor);
	const lexeme = take(
		cursor,
		"number",
		"a token: a JSON string, number, true, false, null, (), an object or an array",
	);
	const magnitude = Number(lexeme.text);
	if (!Number.isFinite(magnitude)) {
		// A colour set holds only JSON values, and JSON has no infinity (packages/petri-net/src/net.ts).
		failExpecting(cursor, "a finite number", lexeme);
	}
	return { token: sign * magnitude, span: spanSince(cursor, start) };
}

/** A whole number that is a safe integer; `what` names it in the error. */
export function readInteger(cursor: LineReader, what: string): number {
	const lexeme = take(cursor, "number", what);
	const value = Number(lexeme.text);
	if (!Number.isSafeInteger(value)) {
		failExpecting(cursor, what, lexeme);
	}
	return value;
}

/** The value of the string lexeme that comes next, which it reads, or `undefined` when no string comes next. */
export function readString(cursor: LineReader): string | undefined {
	const lexeme = peek(cursor);
	if (lexeme?.kind !== "string") {
		return undefined;
	}
	cursor.index += 1;
	try {
		// The lexer takes only text in quotes, so the parse gives a string or throws.
		return String(JSON.parse(lexeme.text));
	} catch {
		return failExpecting(cursor, "a JSON string: an escape or a control character is not valid", lexeme).text;
	}
}

/** A transition: `[` name `]`. Supports qualified names such as `a.step` or `t:ok`. */
export function readTransition(reader: LineReader): Name {
	expectSymbol(reader, "[", "`[` and the name of a transition");
	const name = readQualifiedWord(reader, "the name of the transition");
	expectSymbol(reader, "]", "`]`");
	return name;
}

/** A dotted name: `word` or `a.b.c`. */
export function readDottedWord(cursor: LineReader, what: string): Name {
	const first = readWord(cursor, what);
	let text = first.text;
	while (acceptSymbol(cursor, ".") !== undefined) {
		text += `.${readWord(cursor, what).text}`;
	}
	return { text, span: spanSince(cursor, first.span) };
}

/** A dotted name with an optional `:suffix`, such as `t:busy` or `a.t:ok`. */
function readQualifiedWord(cursor: LineReader, what: string): Name {
	const base = readDottedWord(cursor, what);
	if (acceptSymbol(cursor, ":") === undefined) {
		return base;
	}
	const suffix = readWord(cursor, what);
	return { text: `${base.text}:${suffix.text}`, span: spanSince(cursor, base.span) };
}

/** A name; `what` names it in the error. */
export function readWord(cursor: LineReader, what: string): Name {
	const { text, span } = take(cursor, "word", what);
	return { text, span };
}

/** The lexeme `ahead` places after the next one, without reading it. */
export function peek(cursor: LineReader, ahead = 0): Lexeme | undefined {
	return cursor.lexemes[cursor.index + ahead];
}

/** Whether the next lexeme is the symbol or word `text`. A string lexeme has its quotes, so it never matches. */
export function isAtSymbol(cursor: LineReader, text: string): boolean {
	return peek(cursor)?.text === text;
}

/** Reads the symbol or word `text` when it comes next. */
export function acceptSymbol(cursor: LineReader, text: string): Lexeme | undefined {
	const next = peek(cursor);
	if (!isAtSymbol(cursor, text)) {
		return undefined;
	}
	cursor.index += 1;
	return next;
}

/** Reads the symbol or word `text`, or records an error that names `what`. The span of the symbol, or of the place where it is missing. */
export function expectSymbol(cursor: LineReader, text: string, what: string): Span {
	return (acceptSymbol(cursor, text) ?? failExpecting(cursor, what)).span;
}

/** Reads a lexeme of the kind, or records an error that names `what`. */
export function take(cursor: LineReader, kind: LexemeKind, what: string): Lexeme {
	const next = peek(cursor);
	if (next?.kind !== kind) {
		return failExpecting(cursor, what);
	}
	cursor.index += 1;
	return next;
}

/** Records the first error of the line, PT103 at `found`, and returns an empty lexeme in its place. */
export function failExpecting(cursor: LineReader, what: string, found: Lexeme | undefined = peek(cursor)): Lexeme {
	const span = found?.span ?? hereSpan(cursor);
	cursor.failure ??= error("PT103", `expected ${what}, found ${described(found)}`, span);
	// Stryker disable next-line StringLiteral: a line with an error gives no statement, so no one reads this text
	return { kind: "symbol", text: "", span };
}

function described(found: Lexeme | undefined): string {
	return found === undefined ? "the end of the line" : `\`${found.text}\``;
}

/** The span of the next lexeme, or an empty span after the last one. */
export function hereSpan(cursor: LineReader): Span {
	const next = cursor.lexemes[cursor.index];
	if (next !== undefined) {
		return next.span;
	}
	const last = cursor.lexemes.at(-1)?.span ?? { start: 0, end: 0, line: 1, column: 1 };
	return { start: last.end, end: last.end, line: last.line, column: last.column + last.end - last.start };
}

/** The span from `start` to the end of the last lexeme read. */
export function spanSince(cursor: LineReader, start: Span): Span {
	return join(start, cursor.lexemes[cursor.index - 1]?.span ?? start);
}
