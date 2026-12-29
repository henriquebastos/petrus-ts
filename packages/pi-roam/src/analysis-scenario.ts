import type { CheckReport } from "@petrus/net-check";
import { boundednessRule, checkLoweredNet } from "@petrus/net-check";
import type { Diagnostic, LoweredNet, Span } from "@petrus/net-text";
import { parseNet, readNet } from "@petrus/net-text";
import type { Capture } from "./analysis-capture.ts";
import { problem, remainingTerms, scenarioFile } from "./analysis-capture.ts";
import { stateLimit } from "./analysis-limits.ts";

type Scenario = { readonly lowered: LoweredNet | undefined; readonly report: CheckReport };

/** Avoid storing thousands of growing markings once the search has proved unbounded growth. */
export function check(lowered: LoweredNet, netFile: string): CheckReport {
	const maxStates = stateLimit(lowered);
	const first = checkLoweredNet(lowered, { netFile, maxStates: Math.min(64, maxStates) });
	const bound = first.diagnostics.find(({ code }) => code === boundednessRule.code);
	return maxStates > 64 && bound?.severity === "warning" ? checkLoweredNet(lowered, { netFile, maxStates }) : first;
}

function suffixErrors(suffix: string, termsLeft: number): readonly Diagnostic[] {
	const { document, diagnostics } = parseNet(suffix);
	if (diagnostics.length > 0) return diagnostics;
	const illegal = document.statements.find(({ kind }) => kind !== "marking" && kind !== "final");
	if (illegal) return [problem("Use only marking initial and final lines in a scenario.", illegal.span)];
	if (!document.statements.some(({ kind }) => kind === "marking"))
		return [problem("Add a marking initial line to the scenario.")];
	const budget = remainingTerms(document, termsLeft);
	return budget.ok ? [] : [budget.error];
}

function suffixSpans(prefix: string): (span: Span) => Span {
	const lines = prefix.split("\n").length - 1;
	return (span) => ({
		...span,
		file: scenarioFile,
		start: span.start - prefix.length,
		end: span.end - prefix.length,
		line: span.line - lines,
	});
}

function invalid(diagnostics: readonly Diagnostic[], locate: (span: Span) => Span): Scenario {
	const errors = diagnostics.map((error) => ({ ...error, span: locate(error.span) }));
	return { lowered: undefined, report: { passed: false, diagnostics: errors } };
}

/** Reuse the deployed graph and invariants. Only initial tokens and final alternatives can differ. */
export function checkScenario({ lowered: base, read, termsLeft }: Capture, source: string, suffix: string): Scenario {
	const errors = suffixErrors(suffix, termsLeft);
	if (errors.length > 0) return invalid(errors, suffixSpans(""));
	const prefix = `${source}\n`;
	const locate = suffixSpans(prefix);
	const combined = readNet(prefix + suffix, read);
	if (!combined.ok) return invalid(combined.error, locate);
	const { initial, finals, sources } = combined.value;
	const final = base.sources.final ?? (sources.final && locate(sources.final));
	const lowered = { ...base, initial, finals, sources: { ...base.sources, final } };
	return { lowered, report: check(lowered, scenarioFile) };
}
