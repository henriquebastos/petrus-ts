import type { PlayDocument, PlayStatement } from "@petrus/net-play";
import type { Diagnostic, LoweredNet, NetDocument, ReadNetOptions, Span, Statement, Term } from "@petrus/net-text";
import { parseNet, readNet, resolveNetPath } from "@petrus/net-text";
import type { Result } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import { collectDomains, maxBindings, maxResults, oversizedProduct } from "./analysis-limits.ts";

/** Captured text only. A scenario appends initial tokens and an optional final line for analysis. */
export type Sources = {
	readonly source: string;
	readonly modules?: Readonly<Record<string, string>> | undefined;
	readonly plays?: readonly string[] | undefined;
	readonly scenario?: string | undefined;
};

export const entry = "workflow.pnet";
export const scenarioFile = "scenario.pnet";
const reserved = new Set([entry, scenarioFile]);
const start = { line: 1, column: 1, start: 0, end: 0 };

/** A capture or admission error at the offending statement, or at the start of the input. */
export function problem(message: string, span: Span = start, code = "capture"): Diagnostic {
	return { code, message, span, severity: "error", details: [] };
}

function validPath(path: string): boolean {
	return (
		path.length <= 256 &&
		!reserved.has(path) &&
		path.endsWith(".pnet") &&
		path.split("/").every((part) => part !== "." && part !== ".." && /^[\w.-]+$/u.test(part))
	);
}

function limits(
	{ source, scenario = "", plays = [] }: Sources,
	modules: ReadonlyMap<string, string>,
): Diagnostic | undefined {
	if (Math.max(modules.size, plays.length) > 64) return problem("The limit is 64 modules and 64 plays.");
	if ([source, scenario, ...plays, ...modules.values()].some((text) => text.length > 65_536)) {
		return problem("The limit per file is 65536 UTF-16 code units.");
	}
	return invalidPath(modules);
}

function invalidPath(modules: ReadonlyMap<string, string>): Diagnostic | undefined {
	for (const path of modules.keys()) {
		if (!validPath(path))
			return problem("Use a relative .pnet module path other than workflow.pnet or scenario.pnet.", {
				...start,
				file: path,
			});
	}
	return undefined;
}

const maxTerms = 1024;

function count(terms: readonly Term[]): number {
	// A bare arc carries one UNIT token.
	return Math.max(
		1,
		terms.reduce((total, term) => total + term.count, 0),
	);
}

function multiplicity(line: Statement | PlayStatement): number {
	if (line.kind === "chain") return line.arcs.reduce((sum, arc) => sum + count(arc.inscription), 0);
	if (line.kind === "variant") return line.outputs.reduce((sum, { arc }) => sum + count(arc.inscription), 0);
	const value = line.kind === "expect" ? line.condition : line;
	return "tokens" in value ? count(value.tokens) : 0;
}

/** Count repeated terms before lowering or play resolution can expand them into arrays. */
export function remainingTerms(document: NetDocument | PlayDocument, available = maxTerms): Result<number, Diagnostic> {
	for (const line of document.statements) {
		available -= multiplicity(line);
		if (available < 0)
			return err(problem(`The expanded multiset terms exceed the limit of ${String(maxTerms)}.`, line.span));
	}
	return ok(available);
}

// A cached module still contributes a copy of its graph for each use, including nested aliases.
function expansion(
	source: string,
	modules: ReadonlyMap<string, string>,
	domains: Map<string, number>,
): Result<number, Diagnostic> {
	let remaining = 128;
	let units = 262_144 - source.length;
	let terms = maxTerms;
	let results = maxResults;
	const active = new Set<string>();
	function visit(file: string, text: string, prefix: string): Diagnostic | undefined {
		const { document } = parseNet(text);
		const budget = collectDomains(domains, prefix, document, results);
		if (!budget.ok)
			return problem(`The expanded results exceed the limit of ${String(maxResults)}.`, { ...budget.error, file });
		results = budget.value;
		const checked = remainingTerms(document, terms);
		if (!checked.ok) return { ...checked.error, span: { ...checked.error.span, file } };
		terms = checked.value;
		return imports(file, document, prefix);
	}
	function imports(file: string, document: NetDocument, prefix: string): Diagnostic | undefined {
		active.add(file);
		const uses = document.statements.filter((statement) => statement.kind === "use");
		for (const statement of uses) {
			const path = resolveNetPath(file, statement.file);
			const child = modules.get(path);
			if (child === undefined || active.has(path)) continue; // readNet reports missing modules and cycles.
			const failure = include(path, child, { ...statement.span, file }, `${prefix}${statement.alias.text}.`);
			if (failure) return failure;
		}
		active.delete(file);
		return undefined;
	}
	function include(file: string, text: string, span: Span, prefix: string): Diagnostic | undefined {
		remaining -= 1;
		units -= text.length;
		if (remaining < 0 || units < 0)
			return problem("The expanded net exceeds the limit of 128 imports or 262144 UTF-16 code units.", span);
		return visit(file, text, prefix);
	}
	const failure = visit(entry, source, "");
	return failure ? err(failure) : ok(terms);
}

export type Capture = { readonly lowered: LoweredNet; readonly read: ReadNetOptions; readonly termsLeft: number };

/** Check capture limits before readNet expands the imported graphs. */
export function capture(input: Sources): Result<Capture, readonly Diagnostic[]> {
	const modules = new Map(Object.entries(input.modules ?? {}));
	const failure = limits(input, modules);
	if (failure) return err([failure]);
	const domains = new Map<string, number>();
	const budget = expansion(input.source, modules, domains);
	if (!budget.ok) return err([budget.error]);
	const read = { file: entry, readFile: (file: string) => modules.get(file) };
	const net = readNet(input.source, read);
	return net.ok ? validate({ lowered: net.value, read, termsLeft: budget.value }, domains) : net;
}

function validate(result: Capture, domains: ReadonlyMap<string, number>): Result<Capture, readonly Diagnostic[]> {
	const transition = oversizedProduct(result.lowered, domains);
	if (!transition) return ok(result);
	const span = result.lowered.sources.transitions.get(transition.id);
	return err([
		problem(
			`The input domains of ${transition.id} exceed the limit of ${String(maxBindings)} candidate bindings.`,
			span,
		),
	]);
}
