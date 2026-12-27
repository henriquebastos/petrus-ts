import { isHandlerTransition } from "@petrus/petri-net";
import type { BoundaryIncidence } from "@petrus/net-analysis";
import { createAnalysisContext } from "@petrus/net-analysis";
import type { DeclaredInvariant, LoweredNet, ReadNetOptions } from "@petrus/net-text";
import { formatDiagnostic, readNet } from "@petrus/net-text";
import type { CheckContext, CheckRule, Finding } from "./rules.ts";
import {
	boundednessRule,
	deadlockFreedomRule,
	defaultCheckRules,
	noDeadTransitionsRule,
	placeInvariantsRule,
} from "./rules.ts";

/**
 * How far the state space search may go, the file of the net (which the play of a counterexample names in its
 * `net` line; without it the play has no `net` line), an optional list of `CheckRule` plugins (defaulting to
 * `defaultCheckRules`), and optional pure file-resolution options (`read`) for composed `.pnet` files using `use`.
 */
export type CheckOptions = {
	readonly maxStates: number;
	readonly netFile?: string | undefined;
	readonly rules?: readonly CheckRule[] | undefined;
	readonly read?: ReadNetOptions | undefined;
};

/**
 * What a check found: the errors of the text, or else one finding for each proof. `passed` is true when no
 * finding is an error; a warning (a proof that could not decide) does not fail the check.
 */
export type CheckReport = { readonly passed: boolean; readonly diagnostics: readonly Finding[] };

/**
 * The most rows that Farkas' algorithm may keep at one transition. Its rows can grow exponentially with the
 * places; nets that an agent writes have far fewer.
 */
const maxSemiflowRows = 1000;

/**
 * Builds the shared `CheckContext` for a lowered net so multiple `CheckRule` plugins share one lazy state-space
 * exploration and one incidence matrix over `lowered.net`, with `initial`, `finals`, `invariants` and `net`
 * snapshotted consistently across `lowered` and `analysis`.
 */
export function createCheckContext(lowered: LoweredNet, options: CheckOptions): CheckContext {
	const incidence: BoundaryIncidence = {
		places: lowered.net.places.map(({ id }) => id),
		changes: lowered.incidence,
		handlerChanges: lowered.handlerIncidence,
	};
	const invariants = lowered.invariants.map(snapshotDeclaredInvariant);
	const analysis = createAnalysisContext({
		net: lowered.net,
		initial: lowered.initial,
		incidence,
		finals: lowered.finals,
		invariants,
		maxStates: options.maxStates,
		maxSemiflowRows,
	});
	const snappedIncidence = analysis.incidence;
	const snappedLowered: LoweredNet = {
		...lowered,
		net: analysis.net,
		handlers: analysis.net.transitions.filter(isHandlerTransition),
		initial: analysis.initial,
		finals: analysis.finals,
		invariants,
		incidence: snappedIncidence === undefined ? lowered.incidence : snappedIncidence.changes,
		handlerIncidence: snappedIncidence?.handlerChanges ?? lowered.handlerIncidence,
	};
	return { lowered: snappedLowered, analysis, netFile: options.netFile };
}

function snapshotDeclaredInvariant(invariant: DeclaredInvariant): DeclaredInvariant {
	return {
		name: invariant.name,
		weights: { ...invariant.weights },
		handlerWeights: { ...invariant.handlerWeights },
		constant: invariant.constant,
		span: { ...invariant.span },
	};
}

const stateSpaceWarningRules: ReadonlySet<CheckRule> = new Set([
	deadlockFreedomRule,
	noDeadTransitionsRule,
	placeInvariantsRule,
]);

/**
 * Runs a composable pipeline of `CheckRule` plugins (defaulting to `defaultCheckRules`) against an already-lowered
 * net. When `boundednessRule` refutes boundedness, warnings from `deadlockFreedomRule`, `noDeadTransitionsRule` and
 * `placeInvariantsRule` note that a larger state limit cannot complete the search.
 */
export function checkLoweredNet(lowered: LoweredNet, options: CheckOptions): CheckReport {
	const context = createCheckContext(lowered, options);
	const rules = options.rules ?? defaultCheckRules;
	const outputs = rules.map((rule) => ({ rule, findings: rule.check(context) }));
	const unbounded = outputs.some(
		({ rule, findings }) => rule === boundednessRule && findings[0]?.severity === "error",
	);
	const all = outputs.flatMap(({ rule, findings }) =>
		unbounded && stateSpaceWarningRules.has(rule) ? findings.map(noLimitCompletes) : findings,
	);
	return report(all);
}

/**
 * Reads a net file, builds its net and runs `options.rules` (defaulting to `defaultCheckRules`: PA301–PA305).
 * Pass `options.read` (`{ file, readFile }`) to resolve composed `.pnet` modules with `use`/`fuse`.
 */
export function checkNet(source: string, options: CheckOptions): CheckReport {
	const read = readNet(source, options.read);
	return read.ok ? checkLoweredNet(read.value, options) : report(read.error);
}

/** The report as compiler lines, one finding after the other, for a file named `file`. */
export function formatReport(file: string, checked: CheckReport): string {
	return checked.diagnostics.map((diagnostic) => `${formatDiagnostic(file, diagnostic)}\n`).join("");
}

function report(diagnostics: readonly Finding[]): CheckReport {
	return { passed: diagnostics.every(({ severity }) => severity !== "error"), diagnostics };
}

/** An unbounded net has infinitely many markings, so no search of it is complete, whatever its limit. */
function noLimitCompletes(diagnostic: Finding): Finding {
	return diagnostic.severity === "warning"
		? { ...diagnostic, message: `${diagnostic.message}; the net is unbounded, so a larger limit cannot complete it` }
		: diagnostic;
}
