import type { Diagnostic, LineReader, Name, Span } from "@petrus/net-text";
import {
	acceptSymbol,
	expectSymbol,
	failExpecting,
	hereSpan,
	isAtSymbol,
	peek,
	readInteger,
	readLines,
	readLiteral,
	readPlace,
	readString,
	readTerms,
	readTransition,
	readWord,
	spanSince,
} from "@petrus/net-text";
import type { BindingTerm, Condition, PlayDocument, PlayStatement } from "./document.ts";

/** A parsed play and the errors of the lines it could not read. Such a line is not in the document. */
export type ParsedPlay = { readonly document: PlayDocument; readonly diagnostics: readonly Diagnostic[] };

/**
 * Reads a play file. It has the lexemes, the comments and the syntax errors (PT101 to PT103) of a `.pnet` file:
 * each line holds one statement, and a line with an error gives one error and is left out.
 */
export function parsePlay(source: string): ParsedPlay {
	const { values, diagnostics } = readLines(source, statement);
	return { document: { statements: values }, diagnostics };
}

const keywords = new Map<string, (reader: LineReader, start: Span) => PlayStatement>([
	["play", playStatement],
	["net", netStatement],
	["fire", fireStep],
	["reserve", reserveStep],
	["complete", completeStep],
	["inject", injectStep],
	["expect", expectStep],
]);

function statement(reader: LineReader): PlayStatement {
	const start = hereSpan(reader);
	const keyword = keywords.get(String(peek(reader)?.text));
	if (keyword === undefined) {
		// The line has an error now, so it gives no statement; the stand-in is never read.
		const failed = failExpecting(reader, "a statement: play, net, fire, reserve, complete, inject or expect");
		return { kind: "net", file: failed.text, span: failed.span };
	}
	reader.index += 1;
	return keyword(reader, start);
}

function playStatement(reader: LineReader, start: Span): PlayStatement {
	const name = readWord(reader, "the name of the play");
	const title = readString(reader);
	return { kind: "play", name, title, span: spanSince(reader, start) };
}

function netStatement(reader: LineReader, start: Span): PlayStatement {
	const file = readString(reader) ?? failExpecting(reader, "the file of the net, a string").text;
	return { kind: "net", file, span: spanSince(reader, start) };
}

function fireStep(reader: LineReader, start: Span): PlayStatement {
	const transition = readTransition(reader);
	const binding = peek(reader) === undefined ? [] : bindingTerms(reader);
	return { kind: "fire", transition, binding, span: spanSince(reader, start) };
}

function reserveStep(reader: LineReader, start: Span): PlayStatement {
	const transition = readTransition(reader);
	const binding = peek(reader) === undefined ? [] : bindingTerms(reader);
	return { kind: "reserve", transition, binding, span: spanSince(reader, start) };
}

function completeStep(reader: LineReader, start: Span): PlayStatement {
	const transition = readTransition(reader);
	const variant = readWord(reader, "the name of the variant");
	const binding = peek(reader) === undefined || isAtSymbol(reader, "<-") ? [] : bindingTerms(reader);
	const value = acceptSymbol(reader, "<-") === undefined ? undefined : readLiteral(reader);
	return { kind: "complete", transition, variant, binding, value, span: spanSince(reader, start) };
}

function bindingTerms(reader: LineReader): readonly BindingTerm[] {
	const terms = [bindingTerm(reader)];
	while (acceptSymbol(reader, ",") !== undefined) {
		terms.push(bindingTerm(reader));
	}
	return terms;
}

function bindingTerm(reader: LineReader): BindingTerm {
	const variable = readWord(reader, "a variable of the transition");
	expectSymbol(reader, "=", "`=` and the value of the variable");
	return { variable, value: readLiteral(reader) };
}

function injectStep(reader: LineReader, start: Span): PlayStatement {
	const place = readPlace(reader);
	expectSymbol(reader, "<-", "`<-` and the tokens to add");
	const tokens = readTerms(reader);
	return { kind: "inject", place, tokens, span: spanSince(reader, start) };
}

function expectStep(reader: LineReader, start: Span): PlayStatement {
	const condition = isAtSymbol(reader, "(")
		? placeCondition(reader)
		: isAtSymbol(reader, "[")
			? handlerCondition(reader)
			: netCondition(reader);
	return { kind: "expect", condition, span: spanSince(reader, start) };
}

function placeCondition(reader: LineReader): Condition {
	const place = readPlace(reader);
	if (acceptSymbol(reader, "==") !== undefined) {
		return { kind: "holds", place, tokens: readTerms(reader) };
	}
	if (acceptSymbol(reader, "count") !== undefined) {
		return { kind: "count", place, count: readInteger(reader, "a count of tokens") };
	}
	expectSymbol(reader, "empty", "`==` and tokens, `empty`, or `count` and a number");
	return { kind: "empty", place };
}

function handlerCondition(reader: LineReader): Condition {
	const handler = readTransition(reader);
	if (acceptSymbol(reader, "count") !== undefined) {
		return { kind: "in-flight-count", handler, count: readInteger(reader, "a count of in-flight activations") };
	}
	expectSymbol(reader, "empty", "`empty` or `count` and a number");
	return { kind: "in-flight-empty", handler };
}

function netCondition(reader: LineReader): Condition {
	if (acceptSymbol(reader, "quiescent") !== undefined) {
		return { kind: "quiescent" };
	}
	const negated = acceptSymbol(reader, "not") !== undefined;
	expectSymbol(
		reader,
		"enabled",
		negated ? "`enabled`" : "`(place)`, `[handler]`, `enabled`, `not enabled` or `quiescent`",
	);
	return { kind: negated ? "not enabled" : "enabled", transitions: transitions(reader) };
}

function transitions(reader: LineReader): readonly Name[] {
	const list = [readTransition(reader)];
	while (isAtSymbol(reader, "[")) {
		list.push(readTransition(reader));
	}
	return list;
}
