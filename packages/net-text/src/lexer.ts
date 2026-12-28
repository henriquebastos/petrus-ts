import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";

/**
 * The kinds of lexemes that a statement holds. Spaces, comments and line ends separate them. A `cel` lexeme is a
 * CEL expression in backticks, on one line.
 */
export type LexemeKind = "word" | "string" | "number" | "symbol" | "cel";

/** One word, literal or symbol of the source, at its span. */
export type Lexeme = { readonly kind: LexemeKind; readonly text: string; readonly span: Span };

/** The lexemes of the source, one list for each line that holds any, and the errors of characters it cannot read. */
export type Lines = { readonly lines: readonly (readonly Lexeme[])[]; readonly diagnostics: readonly Diagnostic[] };

// The alternatives are tried in this order at each offset; `bad` takes one code point that nothing else takes, even
// a line separator, so the sticky search never stops early. A byte order mark is a space.
const lexemePattern =
	/(?<space>[ \t\r\uFEFF])|(?<comment>\/\/[^\n]*)|(?<newline>\n)|(?<string>"(?:[^"\\\n]|\\.)*")|(?<open>"[^\n]*)|(?<number>\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?<word>[A-Za-z_][A-Za-z0-9_]*)|(?<symbol>->[?0]?|<-|==|[()[\]{},*+=|:.-])|(?<cel>`[^`\n]*`)|(?<openCel>`[^\n]*)|(?<bad>[^])/guy;

type Kind = LexemeKind | "space" | "comment" | "newline" | "open" | "openCel" | "bad";

const kinds: readonly Kind[] = [
	"space",
	"comment",
	"newline",
	"string",
	"open",
	"number",
	"word",
	"symbol",
	"cel",
	"openCel",
	"bad",
];

type Reading = {
	readonly lines: Lexeme[][];
	readonly diagnostics: Diagnostic[];
	/** The lines with an error. The parser does not read them, so one mistake gives one error. */
	readonly spoiled: Set<Lexeme[]>;
	line: number;
	lineStart: number;
};

/**
 * Splits the source into lines of lexemes. A string is a JSON string on one line. A number has no sign: the parser
 * reads `-` before it, because `-` also starts an arc.
 */
export function lex(source: string): Lines {
	const reading: Reading = { lines: [[]], diagnostics: [], spoiled: new Set(), line: 1, lineStart: 0 };
	for (const match of source.matchAll(lexemePattern)) {
		read(reading, kindOf(match.groups ?? {}), match[0], match.index);
	}
	const lines = reading.lines.filter((line) => line.length > 0 && !reading.spoiled.has(line));
	return { lines, diagnostics: reading.diagnostics };
}

function kindOf(groups: Readonly<Record<string, string | undefined>>): Kind {
	return kinds.find((kind) => groups[kind] !== undefined) ?? "bad";
}

function read(reading: Reading, kind: Kind, text: string, start: number): void {
	const span = { start, end: start + text.length, line: reading.line, column: start - reading.lineStart + 1 };
	if (kind === "newline") {
		reading.lines.push([]);
		reading.line += 1;
		reading.lineStart = start + 1;
		return;
	}
	const line = reading.lines.at(-1) ?? [];
	spoil(reading, line, { kind, text, span });
	if (isLexeme(kind)) {
		line.push({ kind, text, span });
	}
}

/** Records the first lexing error of a line, when the kind of the text is an error. */
function spoil(
	reading: Reading,
	line: Lexeme[],
	found: { readonly kind: Kind; readonly text: string; readonly span: Span },
): void {
	const problem = problems[found.kind];
	if (problem !== undefined && !reading.spoiled.has(line)) {
		reading.diagnostics.push(error(problem.code, problem.message(found.text), found.span));
		reading.spoiled.add(line);
	}
}

const problems: Partial<Record<Kind, { readonly code: string; readonly message: (text: string) => string }>> = {
	open: { code: "PT101", message: () => "a string has no closing quote on its line" },
	openCel: { code: "PT101", message: () => "an expression has no closing backtick on its line" },
	bad: { code: "PT102", message: (text) => `the character ${JSON.stringify(text)} has no meaning here` },
};

const lexemeKinds: ReadonlySet<Kind> = new Set<LexemeKind>(["word", "string", "number", "symbol", "cel"]);

function isLexeme(kind: Kind): kind is LexemeKind {
	return lexemeKinds.has(kind);
}
