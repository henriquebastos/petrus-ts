import type { StateSpace } from "@petrus/net-analysis";
import {
	boundedness,
	deadlockFreedom,
	exploreStateSpace,
	noDeadTransitions,
	placeInvariant,
} from "@petrus/net-analysis";
import type { DeclaredInvariant, Diagnostic, LoweredNet, NetSources, Severity, Span } from "@petrus/net-text";
import { formatDiagnostic, readNet } from "@petrus/net-text";
import { counterexamplePlay } from "@petrus/net-play";
import type { BindingElement, Marking, PlaceId } from "@petrus/petri-net";
import { tokensAt } from "@petrus/petri-net";
import { pathLines } from "./counterexample.ts";

/**
 * How far the state space search may go, and the file of the net, which the play of a counterexample names in its
 * `net` line. Without it the play has no `net` line.
 */
export type CheckOptions = { readonly maxStates: number; readonly netFile?: string };

/**
 * What a check found: the errors of the text, or else one finding for each proof. `passed` is true when no
 * finding is an error; a warning (a proof that could not decide) does not fail the check.
 */
export type CheckReport = { readonly passed: boolean; readonly diagnostics: readonly Diagnostic[] };

/**
 * Reads a net file, builds its net and proves four facts on its state space: the net is bounded, it stops only in
 * a final marking, no transition is dead, and each declared invariant holds. Each finding points at the text it is
 * about, so an agent can correct the line and check again.
 */
export function checkNet(source: string, options: CheckOptions): CheckReport {
	const read = readNet(source);
	return report(read.ok ? proofs(read.value, options) : read.error);
}

/** The report as compiler lines, one finding after the other, for a file named `file`. */
export function formatReport(file: string, checked: CheckReport): string {
	return checked.diagnostics.map((diagnostic) => `${formatDiagnostic(file, diagnostic)}\n`).join("");
}

function report(diagnostics: readonly Diagnostic[]): CheckReport {
	return { passed: diagnostics.every(({ severity }) => severity !== "error"), diagnostics };
}

function proofs(lowered: LoweredNet, options: CheckOptions): readonly Diagnostic[] {
	const space = exploreStateSpace(lowered.net, lowered.initial, { maxStates: options.maxStates });
	const bounded = boundednessFinding(space, lowered.sources);
	const others = [
		deadlockFinding(space, lowered, options.netFile),
		...deadTransitionFindings(space, lowered.sources),
		...lowered.invariants.map((invariant) => invariantFinding(space, invariant, options.netFile)),
	];
	return [bounded, ...(bounded.severity === "error" ? others.map(noLimitCompletes) : others)];
}

/** An unbounded net has infinitely many markings, so no search of it is complete, whatever its limit. */
function noLimitCompletes(diagnostic: Diagnostic): Diagnostic {
	return diagnostic.severity === "warning"
		? { ...diagnostic, message: `${diagnostic.message}; the net is unbounded, so a larger limit cannot complete it` }
		: diagnostic;
}

function finding(
	code: string,
	severity: Severity,
	message: string,
	span: Span,
	details: readonly string[] = [],
): Diagnostic {
	return { code, severity, message, span, details };
}

function boundednessFinding(space: StateSpace, sources: NetSources): Diagnostic {
	const verdict = boundedness(space);
	switch (verdict.status) {
		case "proved":
			return finding("PA301", "note", "the net is bounded", sources.net, boundLines(verdict.bounds));
		case "refuted":
			return finding(
				"PA301",
				"error",
				`place ${verdict.place} is unbounded: a sequence of firings adds tokens to it and can repeat forever`,
				sources.places.get(verdict.place) ?? sources.net,
				[...pathLines("path", verdict.prefix), ...pathLines("repeat", verdict.pump)],
			);
		case "unknown":
			return finding("PA301", "warning", `cannot decide whether the net is bounded: ${verdict.reason}`, sources.net);
	}
}

function boundLines(bounds: Readonly<Record<PlaceId, number>>): readonly string[] {
	return Object.entries(bounds).map(([place, bound]) => `(${place}) holds at most ${String(bound)}`);
}

/**
 * A counterexample as a play: indented lines that an agent can paste into a `.play` file next to the net, and run
 * with `pnpm net-play`. It fires the path and expects the tokens of each place that holds any.
 */
function playLines(
	net: string | undefined,
	path: readonly BindingElement[],
	marking: Marking,
	quiescent: boolean,
): readonly string[] {
	return ["play:", ...counterexamplePlay({ net, path, marking, quiescent }).map((line) => `  ${line}`)];
}

function deadlockFinding(space: StateSpace, { finals, sources }: LoweredNet, net: string | undefined): Diagnostic {
	const span = sources.final ?? sources.net;
	const verdict = deadlockFreedom(space, (marking) => isFinal(finals, marking));
	switch (verdict.status) {
		case "proved":
			return finding("PA302", "note", stopsOnlyWhenFinal(finals), span);
		case "refuted":
			return finding("PA302", "error", "the net stops in a marking that is not final", span, [
				...playLines(net, verdict.path, verdict.marking, true),
				...noFinalLine(finals),
			]);
		case "unknown":
			return finding(
				"PA302",
				"warning",
				`cannot decide whether the net stops only in a final marking: ${verdict.reason}`,
				span,
			);
	}
}

function stopsOnlyWhenFinal(finals: LoweredNet["finals"]): string {
	return finals === undefined
		? "the net never stops: every reachable marking enables a transition"
		: "the net stops only in a final marking: one where each place of a final alternative holds a token, whatever the other places hold";
}

function noFinalLine(finals: LoweredNet["finals"]): readonly string[] {
	return finals === undefined ? ["the file has no final line, so each dead marking is a deadlock"] : [];
}

/** A marking is final when, for one alternative, each of its places holds a token. */
function isFinal(finals: readonly (readonly PlaceId[])[] | undefined, marking: Marking): boolean {
	return (finals ?? []).some((places) => places.every((place) => tokensAt(marking, place).length > 0));
}

function deadTransitionFindings(space: StateSpace, sources: NetSources): readonly Diagnostic[] {
	const verdict = noDeadTransitions(space);
	switch (verdict.status) {
		case "proved":
			return [finding("PA303", "note", "every transition can occur", sources.net)];
		case "refuted":
			return verdict.transitions.map((transition) =>
				finding(
					"PA303",
					"error",
					`transition ${transition} is dead: no reachable marking enables it`,
					sources.transitions.get(transition) ?? sources.net,
				),
			);
		case "unknown":
			return [
				finding("PA303", "warning", `cannot decide whether a transition is dead: ${verdict.reason}`, sources.net),
			];
	}
}

function invariantFinding(space: StateSpace, invariant: DeclaredInvariant, net: string | undefined): Diagnostic {
	const verdict = placeInvariant(space, invariant);
	const name = JSON.stringify(invariant.name);
	switch (verdict.status) {
		case "proved":
			return finding("PA304", "note", `invariant ${name} holds in every reachable marking`, invariant.span);
		case "refuted":
			return finding(
				"PA304",
				"error",
				`invariant ${name} does not hold: the sum is ${String(verdict.sum)}, not ${String(verdict.expected)}`,
				invariant.span,
				playLines(net, verdict.path, verdict.marking, false),
			);
		case "unknown":
			return finding("PA304", "warning", `cannot decide invariant ${name}: ${verdict.reason}`, invariant.span);
	}
}
