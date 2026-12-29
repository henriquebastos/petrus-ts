import type { CheckReport } from "@petrus/net-check";
import { deadlockFreedomRule, noDeadTransitionsRule } from "@petrus/net-check";
import type { PlayDocument, PlayReport } from "@petrus/net-play";
import { parsePlay, runPlay } from "@petrus/net-play";
import type { Diagnostic, LoweredNet } from "@petrus/net-text";
import { formatDiagnostic } from "@petrus/net-text";
import { isSourceTransition } from "@petrus/petri-net";
import type { Sources } from "./analysis-capture.ts";
import { capture, entry, problem, remainingTerms, scenarioFile } from "./analysis-capture.ts";
import { check, checkScenario } from "./analysis-scenario.ts";

export type { Sources } from "./analysis-capture.ts";

type Play = PlayReport & { readonly arrival: boolean };
type Report = {
	readonly passed: boolean;
	readonly inconclusive: boolean;
	readonly diagnostics: readonly Diagnostic[];
	readonly noArrivals: CheckReport | null;
	readonly scenario: CheckReport | null;
	readonly plays: readonly Play[];
};
type Analysis = { readonly lowered: LoweredNet | undefined; readonly report: Report };

/** Restore an admitted graph without repeating proofs, adding scenario tokens or running plays. */
export function readCaptured(input: Sources): LoweredNet {
	const captured = capture(input);
	if (captured.ok) return captured.value.lowered;
	const first = captured.error[0];
	throw new Error(first ? formatDiagnostic(entry, first).slice(0, 240) : "Invalid captured net.");
}

function failed(diagnostics: readonly Diagnostic[]): Play {
	return { passed: false, arrival: false, played: 0, diagnostics };
}

function play(text: string, base: LoweredNet, scenario: LoweredNet | undefined, sources: ReadonlySet<string>): Play {
	const { document, diagnostics } = parsePlay(text);
	if (diagnostics.length > 0) return failed(diagnostics);
	const budget = remainingTerms(document);
	if (!budget.ok) return failed([budget.error]);
	return playTarget(document, base, scenario, sources);
}

function playTarget(
	document: PlayDocument,
	base: LoweredNet,
	scenario: LoweredNet | undefined,
	sources: ReadonlySet<string>,
): Play {
	const target = document.statements.find((step) => step.kind === "net");
	if (!target) return simulate(document, base, sources);
	const file = target.file.replace(/^\.\//u, "");
	if (file === entry) return simulate(document, base, sources);
	if (file === scenarioFile && scenario) return { ...runPlay(document, scenario), arrival: false };
	return failed([problem(`No captured net named ${file}.`, target.span, "PL201")]);
}

function simulate(document: PlayDocument, lowered: LoweredNet, sources: ReadonlySet<string>): Play {
	const report = runPlay(document, lowered);
	const arrival =
		report.passed &&
		document.statements.some(
			(step) => (step.kind === "fire" || step.kind === "complete") && sources.has(step.transition.text),
		);
	return { ...report, arrival };
}

function requirements(open: boolean, scenario: CheckReport | null, plays: readonly Play[]): readonly Diagnostic[] {
	if (!open) return scenario === null ? [] : [problem("A scenario requires a source transition.")];
	const errors: Diagnostic[] = [];
	if (scenario === null) errors.push(problem("Add a finite scenario for the open workflow."));
	if (!plays.some(({ arrival }) => arrival))
		errors.push(problem("Add a passing play that fires or completes a source transition."));
	return errors;
}

// With no arrivals, waiting for an external token can cause both findings.
const arrivalSensitive = new Set([deadlockFreedomRule.code, noDeadTransitionsRule.code]);

function verdict(noArrivals: CheckReport, scenario: CheckReport | null, plays: readonly Play[], open: boolean): Report {
	const diagnostics = requirements(open, scenario, plays);
	const base = noArrivals.diagnostics.filter(({ code }) => !open || !arrivalSensitive.has(code));
	const required = [...diagnostics, ...base, ...(scenario?.diagnostics ?? [])];
	const passed = required.every(({ severity }) => severity !== "error") && plays.every((report) => report.passed);
	const inconclusive = required.some(({ severity }) => severity === "warning");
	return { passed, inconclusive, diagnostics, noArrivals, scenario, plays };
}

/** The finite scenario and explicit arrival plays are independent checks, not a proof about all arrivals. */
export function analyze(input: Sources): Analysis {
	const captured = capture(input);
	if (!captured.ok) {
		return {
			lowered: undefined,
			report: {
				passed: false,
				inconclusive: false,
				diagnostics: captured.error,
				noArrivals: null,
				scenario: null,
				plays: [],
			},
		};
	}
	const { lowered } = captured.value;
	const sources = new Set(lowered.net.transitions.filter(isSourceTransition).map(({ id }) => id));
	const scenario =
		input.scenario === undefined
			? { lowered: undefined, report: null }
			: checkScenario(captured.value, input.source, input.scenario);
	const plays = (input.plays ?? []).map((text) => play(text, lowered, scenario.lowered, sources));
	return { lowered, report: verdict(check(lowered, entry), scenario.report, plays, sources.size > 0) };
}
