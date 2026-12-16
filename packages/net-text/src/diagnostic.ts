/**
 * A range of the source text. `start` and `end` are offsets in UTF-16 code units, as JavaScript strings count them;
 * `end` is not part of the range. `line` and `column` give `start`, from 1; the column counts UTF-16 code units, as
 * the Language Server Protocol does by default.
 */
export type Span = {
	readonly start: number;
	readonly end: number;
	readonly line: number;
	readonly column: number;
	/** The file path when this span comes from a `use`d module of a composed net. */
	readonly file?: string;
};

/** An error stops a net from being used; a warning says that a check could not decide; a note gives a proof. */
export type Severity = "error" | "warning" | "note";

/**
 * One finding about a source text, at a span. `code` names the rule, so a tool can act on it without reading the
 * message. Each detail is one more line, such as a step of a counterexample.
 */
export type Diagnostic = {
	readonly code: string;
	readonly severity: Severity;
	readonly message: string;
	readonly span: Span;
	readonly details: readonly string[];
};

/** An error with no details. */
export function error(code: string, message: string, span: Span): Diagnostic {
	return { code, severity: "error", message, span, details: [] };
}

/** The span from the start of `first` to the end of `last`. */
export function join(first: Span, last: Span): Span {
	return { ...first, end: last.end };
}

/** Attaches `file` to `span` when it does not already carry a deeper module file origin. */
export function withFile(span: Span, file: string): Span {
	return span.file === undefined ? { ...span, file } : span;
}

/**
 * The line that compilers print: `file:line:column: severity[code]: message`, then each detail on its own line,
 * indented by two spaces. Editors and agents jump to the position.
 */
export function formatDiagnostic(file: string, diagnostic: Diagnostic): string {
	const { span, severity, code, message } = diagnostic;
	const location = span.file ?? file;
	const head = `${location}:${String(span.line)}:${String(span.column)}: ${severity}[${code}]: ${message}`;
	return [head, ...diagnostic.details.map((detail) => `  ${detail}`)].join("\n");
}
