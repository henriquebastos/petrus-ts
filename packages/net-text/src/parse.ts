import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type {
	ChainArc,
	ChainNode,
	Name,
	NetDocument,
	RecordField,
	Statement,
	VariantArc,
	VariantParam,
	WeightedTerm,
} from "./document.ts";
import type { LineReader } from "./reader.ts";
import {
	acceptSymbol,
	expectSymbol,
	expressionOf,
	fail,
	failExpecting,
	hereSpan,
	isAtSymbol,
	peek,
	readDottedWord,
	readInteger,
	readLines,
	readLiteral,
	readMinus,
	readPlace,
	readString,
	readTerms,
	readTransition,
	readWord,
	spanSince,
	take,
} from "./reader.ts";

/** A parsed document and the errors of the lines it could not read. Such a line is not in the document. */
export type ParsedNet = { readonly document: NetDocument; readonly diagnostics: readonly Diagnostic[] };

/**
 * Reads a net file. Each line holds one statement; `//` starts a comment. A line with an error gives one error, at
 * the first lexeme the parser did not expect, and the parser goes on with the next line.
 */
export function parseNet(source: string): ParsedNet {
	const { values, diagnostics } = readLines(source, statement);
	return { document: { statements: values }, diagnostics };
}

const keywords = new Map<string, (reader: LineReader, start: Span) => Statement>([
	["net", netStatement],
	["colour", colourStatement],
	["place", placeStatement],
	["marking", markingStatement],
	["final", finalStatement],
	["invariant", invariantStatement],
	["guard", guardStatement],
	["handler", handlerStatement],
	["variant", variantStatement],
	["use", useStatement],
	["fuse", fuseStatement],
]);

function statement(reader: LineReader): Statement {
	const first = peek(reader);
	const keyword = first?.kind === "word" ? keywords.get(first.text) : undefined;
	if (first === undefined || keyword === undefined) {
		return chain(reader);
	}
	reader.index += 1;
	return keyword(reader, first.span);
}

function netStatement(reader: LineReader, start: Span): Statement {
	const name = readWord(reader, "the name of the net");
	const title = readString(reader);
	return { kind: "net", name, title, span: spanSince(reader, start) };
}

function colourStatement(reader: LineReader, start: Span): Statement {
	const name = readWord(reader, "the name of the colour set");
	expectSymbol(reader, "=", "`=` and the tokens of the colour set");
	if (isRecordAhead(reader)) {
		return recordStatement(reader, name, start);
	}
	const values = [readLiteral(reader)];
	while (acceptSymbol(reader, "|") !== undefined) {
		values.push(readLiteral(reader));
	}
	if (isAtSymbol(reader, ",")) {
		failExpecting(reader, "`|` between the values of a colour set");
	}
	return { kind: "colour", name, values, span: spanSince(reader, start) };
}

/** `{` and a name start a record colour set; `{` and a string start an object token. */
function isRecordAhead(reader: LineReader): boolean {
	return isAtSymbol(reader, "{") && peek(reader, 1)?.kind === "word";
}

/** `{ a: A, b: B }`: each field once, with the name of a colour set. */
function recordStatement(reader: LineReader, name: Name, start: Span): Statement {
	reader.index += 1;
	const fields: RecordField[] = [];
	do {
		const field = readWord(reader, "the name of a field");
		if (fields.some((known) => known.name.text === field.text)) {
			fail(reader, error("PT104", `the record has the field ${field.text} twice`, field.span));
		}
		expectSymbol(reader, ":", "`:` and the colour set of the field");
		const colour = readWord(
			reader,
			'the name of a colour set declared above, such as `Id`; an object token quotes its keys, as in `{"id": 1}`',
		);
		fields.push({ name: field, colour });
	} while (acceptSymbol(reader, ",") !== undefined);
	expectSymbol(reader, "}", "`,` or the `}` that closes the record");
	return { kind: "record", name, fields, span: spanSince(reader, start) };
}

function placeStatement(reader: LineReader, start: Span): Statement {
	expectSymbol(reader, "(", "a place: `(` name `)`");
	const place = readWord(reader, "the name of a place");
	expectSymbol(reader, ")", "`)`");
	expectSymbol(reader, ":", "`:` and the colour set of the place");
	const colour = readWord(reader, "the name of a colour set");
	return { kind: "place", place, colour, span: spanSince(reader, start) };
}

function markingStatement(reader: LineReader, start: Span): Statement {
	expectSymbol(reader, "initial", "`initial`");
	const place = readPlace(reader);
	expectSymbol(reader, "<-", "`<-` and the tokens of the place");
	const tokens = readTerms(reader);
	return { kind: "marking", place, tokens, span: spanSince(reader, start) };
}

function guardStatement(reader: LineReader, start: Span): Statement {
	const transition = readTransition(reader);
	const expression = expressionOf(take(reader, "cel", "a CEL expression in backticks"));
	return { kind: "guard", transition, expression, span: spanSince(reader, start) };
}

function handlerStatement(reader: LineReader, start: Span): Statement {
	expectSymbol(reader, "[", "`[` and the name of a transition");
	const transition = readWord(reader, "the name of the transition");
	expectSymbol(reader, "]", "`]`");
	return { kind: "handler", transition, span: spanSince(reader, start) };
}

function variantStatement(reader: LineReader, start: Span): Statement {
	const name = readWord(reader, "the name of the variant");
	const param = variantParam(reader);
	expectSymbol(reader, ":", "`:` and the output arcs of the variant");
	const outputs = peek(reader) === undefined ? [] : variantArcs(reader);
	return { kind: "variant", name, param, outputs, span: spanSince(reader, start) };
}

const reservedLiterals = new Set(["true", "false", "null"]);

function variantParam(reader: LineReader): VariantParam | undefined {
	if (acceptSymbol(reader, "(") === undefined) {
		return undefined;
	}
	const name = readWord(reader, "the name of the variant value parameter");
	if (reservedLiterals.has(name.text)) {
		fail(reader, error("PT103", `variant parameter name cannot be the literal \`${name.text}\``, name.span));
	}
	expectSymbol(reader, ":", "`:` and the colour set of the variant value");
	const colour = readWord(reader, "the colour set of the variant value");
	expectSymbol(reader, ")", "`)`");
	return { name, colour };
}

function variantArcs(reader: LineReader): readonly VariantArc[] {
	const list = [variantArc(reader)];
	while (acceptSymbol(reader, ",") !== undefined) {
		list.push(variantArc(reader));
	}
	return list;
}

function variantArc(reader: LineReader): VariantArc {
	return { arc: arc(reader), place: readPlace(reader) };
}

function useStatement(reader: LineReader, start: Span): Statement {
	const alias = readWord(reader, "the alias of the imported net");
	expectSymbol(reader, "=", "`=` and the path of the net file");
	const file = readString(reader) ?? failExpecting(reader, "the path of the net file, a string").text;
	return { kind: "use", alias, file, span: spanSince(reader, start) };
}

function fuseStatement(reader: LineReader, start: Span): Statement {
	const left = readDottedWord(reader, "the name of a place to fuse");
	expectSymbol(reader, "=", "`=` and the place to fuse with");
	const right = readDottedWord(reader, "the name of a place to fuse");
	return { kind: "fuse", left, right, span: spanSince(reader, start) };
}

function finalStatement(reader: LineReader, start: Span): Statement {
	const alternatives = [placeSum(reader)];
	while (acceptSymbol(reader, ",") !== undefined) {
		alternatives.push(placeSum(reader));
	}
	return { kind: "final", alternatives, span: spanSince(reader, start) };
}

function placeSum(reader: LineReader): readonly Name[] {
	const places = [readPlace(reader)];
	while (acceptSymbol(reader, "+") !== undefined) {
		places.push(readPlace(reader));
	}
	return places;
}

function invariantStatement(reader: LineReader, start: Span): Statement {
	const name = readString(reader) ?? failExpecting(reader, "the name of the invariant, a string").text;
	const sum = [weightedTerm(reader, readMinus(reader))];
	for (let sign = signAhead(reader); sign !== undefined; sign = signAhead(reader)) {
		sum.push(weightedTerm(reader, sign));
	}
	expectSymbol(reader, "=", "`+`, `-` or `=` and the constant");
	const constant = readMinus(reader) * readInteger(reader, "an integer constant");
	return { kind: "invariant", name, sum, constant, span: spanSince(reader, start) };
}

function signAhead(reader: LineReader): number | undefined {
	if (acceptSymbol(reader, "+") !== undefined) {
		return 1;
	}
	return acceptSymbol(reader, "-") === undefined ? undefined : -1;
}

function weightedTerm(reader: LineReader, sign: number): WeightedTerm {
	const weight = peek(reader)?.kind === "number" ? readInteger(reader, "an integer weight") : 1;
	if (isAtSymbol(reader, "[")) {
		return { kind: "handler", weight: sign * weight, name: readTransition(reader) };
	}
	return { kind: "place", weight: sign * weight, name: readPlace(reader) };
}

function chain(reader: LineReader): Statement {
	const start = peek(reader)?.span;
	const nodes = [node(reader)];
	const arcs: ChainArc[] = [];
	do {
		arcs.push(arc(reader));
		nodes.push(node(reader));
	} while (["->", "->?", "->0", "-"].some((text) => isAtSymbol(reader, text)));
	return { kind: "chain", nodes, arcs, span: spanSince(reader, start ?? hereSpan(reader)) };
}

function node(reader: LineReader): ChainNode {
	if (isAtSymbol(reader, "[")) {
		return { kind: "transition", name: readTransition(reader) };
	}
	if (!isAtSymbol(reader, "(")) {
		failExpecting(
			reader,
			"a statement (net, colour, place, marking, final, invariant, guard, handler, variant, use or fuse), a place (name) or a transition [name]",
		);
	}
	return { kind: "place", name: readPlace(reader) };
}

function arc(reader: LineReader): ChainArc {
	const start = hereSpan(reader);
	const inscription = acceptSymbol(reader, "-") === undefined ? [] : readTerms(reader);
	const mode = arrow(reader, inscription.length === 0 ? "an arc: `->` or `-` inscription `->`" : "`,` or `->`");
	return { mode, inscription, span: spanSince(reader, start) };
}

function arrow(reader: LineReader, expected: string): ChainArc["mode"] {
	const symbol = take(reader, "symbol", expected);
	if (symbol.text === "->?") return "read";
	if (symbol.text === "->0") return "inhibit";
	if (symbol.text !== "->") failExpecting(reader, expected, symbol);
	return "ordinary";
}
