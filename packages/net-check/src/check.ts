import type { Incidence, Semiflow, StateSpace } from "@petrus/net-analysis";
import {
	boundedness,
	deadlockFreedom,
	exploreStateSpace,
	minimalSemiflows,
	noDeadTransitions,
	placeInvariant,
	structuralInvariant,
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
 * How a check proved its fact: by the markings of the state space, or by the incidence matrix alone, which holds
 * for every reachable marking however many there are.
 */
export type ProofMethod = "state-space" | "structural";

/** A diagnostic, and for a proof, how the check found it. */
export type Finding = Diagnostic & { readonly proof?: ProofMethod };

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
 * The most PA305 suggestions in one file. One transition with n inputs and m outputs has n·m minimal semiflows, and
 * a list that long hides the errors; an agent adds a few lines and checks again, which shows the next ones.
 */
const maxSuggestions = 10;

/**
 * Reads a net file, builds its net and proves four facts: the net is bounded, it stops only in a final marking, no
 * transition is dead, and each declared invariant holds. The state space proves them; an invariant that each
 * transition keeps is proved by the incidence matrix instead. It also lists each minimal invariant that the file
 * does not declare. Each finding points at the text it is about, so an agent can correct the line and check again.
 */
export function checkNet(source: string, options: CheckOptions): CheckReport {
	const read = readNet(source);
	return report(read.ok ? proofs(read.value, options) : read.error);
}

/** The report as compiler lines, one finding after the other, for a file named `file`. */
export function formatReport(file: string, checked: CheckReport): string {
	return checked.diagnostics.map((diagnostic) => `${formatDiagnostic(file, diagnostic)}\n`).join("");
}

function report(diagnostics: readonly Finding[]): CheckReport {
	return { passed: diagnostics.every(({ severity }) => severity !== "error"), diagnostics };
}

function proofs(lowered: LoweredNet, options: CheckOptions): readonly Finding[] {
	const space = exploreStateSpace(lowered.net, lowered.initial, { maxStates: options.maxStates });
	const incidence: Incidence = { places: lowered.net.places.map(({ id }) => id), changes: lowered.incidence };
	const bounded = boundednessFinding(space, lowered.sources);
	const others = [
		deadlockFinding(space, lowered, options.netFile),
		...deadTransitionFindings(space, lowered.sources),
		...lowered.invariants.map((invariant) =>
			invariantFinding({ space, incidence, initial: lowered.initial }, invariant, options.netFile),
		),
		...semiflowFindings(incidence, lowered),
	];
	return [bounded, ...(bounded.severity === "error" ? others.map(noLimitCompletes) : others)];
}

/** An unbounded net has infinitely many markings, so no search of it is complete, whatever its limit. */
function noLimitCompletes(diagnostic: Finding): Finding {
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
): Finding {
	return { code, severity, message, span, details };
}

const proofTexts: Readonly<Record<ProofMethod, string>> = {
	"state-space": "proved on the state space",
	structural: "proved structurally: each transition keeps the sum",
};

/** A note of a proof, which says how it was found in its message and in its `proof` field. */
function proved(
	code: string,
	proof: ProofMethod,
	message: string,
	span: Span,
	details: readonly string[] = [],
): Finding {
	return { ...finding(code, "note", `${message} (${proofTexts[proof]})`, span, details), proof };
}

function boundednessFinding(space: StateSpace, sources: NetSources): Finding {
	const verdict = boundedness(space);
	switch (verdict.status) {
		case "proved":
			return proved("PA301", "state-space", "the net is bounded", sources.net, boundLines(verdict.bounds));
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
 * with `pnpm net-play`. It fires the path and expects the tokens of each place that holds any. A play to a dead
 * marking also expects each other place to be empty, as a final marking must leave them empty.
 */
function playLines(net: string | undefined, path: readonly BindingElement[], end: PlayEnd): readonly string[] {
	return ["play:", ...counterexamplePlay({ net, path, ...end }).map((line) => `  ${line}`)];
}

type PlayEnd = { readonly marking: Marking; readonly quiescent: boolean; readonly empty: readonly PlaceId[] };

function deadlockFinding(
	space: StateSpace,
	{ finals, sources, net: lowered }: LoweredNet,
	net: string | undefined,
): Finding {
	const span = sources.final ?? sources.net;
	const places = lowered.places.map(({ id }) => id);
	const verdict = deadlockFreedom(space, (marking) => isFinal(finals, places, marking));
	switch (verdict.status) {
		case "proved":
			return proved("PA302", "state-space", stopsOnlyWhenFinal(finals), span);
		case "refuted":
			return finding("PA302", "error", "the net stops in a marking that is not final", span, [
				...playLines(net, verdict.path, { marking: verdict.marking, quiescent: true, empty: places }),
				finalRule(finals),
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
		: "the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty";
}

function finalRule(finals: LoweredNet["finals"]): string {
	return finals === undefined
		? "the file has no final line, so each dead marking is a deadlock"
		: "a final marking holds a token on each place of one final alternative and no token on any other place";
}

/**
 * A marking is final when, for one alternative, each of its places holds a token and every other place is empty:
 * van der Aalst's proper completion of a workflow net, with a list of places for its one sink place.
 */
function isFinal(
	finals: readonly (readonly PlaceId[])[] | undefined,
	places: readonly PlaceId[],
	marking: Marking,
): boolean {
	const meets = (alternative: readonly PlaceId[]): boolean =>
		places.every((place) => alternative.includes(place) === tokensAt(marking, place).length > 0);
	return finals?.some(meets) === true;
}

function deadTransitionFindings(space: StateSpace, sources: NetSources): readonly Finding[] {
	const verdict = noDeadTransitions(space);
	switch (verdict.status) {
		case "proved":
			return [proved("PA303", "state-space", "every transition can occur", sources.net)];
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

type InvariantEvidence = { readonly space: StateSpace; readonly incidence: Incidence; readonly initial: Marking };

/**
 * An invariant is proved by the incidence matrix when each transition keeps its sum, so it holds whatever the size
 * of the state space; otherwise the state space decides, and its warning says why the matrix did not.
 */
function invariantFinding(
	{ space, incidence, initial }: InvariantEvidence,
	invariant: DeclaredInvariant,
	net: string | undefined,
): Finding {
	const name = JSON.stringify(invariant.name);
	const structural = structuralInvariant(incidence, initial, invariant);
	if (structural.status === "proved") {
		return proved("PA304", "structural", `invariant ${name} holds in every reachable marking`, invariant.span);
	}
	const verdict = placeInvariant(space, invariant);
	switch (verdict.status) {
		case "proved":
			return proved("PA304", "state-space", `invariant ${name} holds in every reachable marking`, invariant.span);
		case "refuted":
			return finding(
				"PA304",
				"error",
				`invariant ${name} does not hold: the sum is ${String(verdict.sum)}, not ${String(verdict.expected)}`,
				invariant.span,
				playLines(net, verdict.path, { marking: verdict.marking, quiescent: false, empty: [] }),
			);
		case "unknown":
			return finding(
				"PA304",
				"warning",
				`cannot decide invariant ${name}: ${verdict.reason}, and it is not structural: ${structural.reason}`,
				invariant.span,
			);
	}
}

/**
 * A note for each minimal semiflow that no invariant line declares, with the line that declares it. Every place
 * invariant with weights of 0 or more is a sum of minimal semiflows (Murata 1989), so these lines are the ones to add.
 * The notes list the semiflows on the fewest places first, then in the order of Farkas' algorithm, at most
 * `maxSuggestions` of them; one more note counts the others.
 */
function semiflowFindings(incidence: Incidence, { initial, invariants, sources }: LoweredNet): readonly Finding[] {
	const verdict = minimalSemiflows(incidence, { maxRows: maxSemiflowRows });
	if (verdict.status === "unknown") {
		return [finding("PA305", "note", `cannot list the invariants of the net: ${verdict.reason}`, sources.net)];
	}
	const missing = verdict.semiflows
		.filter((semiflow) => !invariants.some(({ weights }) => proportional(semiflow, weights)))
		.toSorted((one, other) => one.size - other.size);
	const names = new Set(invariants.map(({ name }) => name));
	const notes = missing
		.slice(0, maxSuggestions)
		.map((semiflow) =>
			proved(
				"PA305",
				"structural",
				"an invariant holds that no line declares; the line below declares it",
				sources.net,
				[invariantLine(semiflow, initial, names)],
			),
		);
	return [...notes, ...leftOut(missing.length - notes.length, sources.net)];
}

function leftOut(count: number, span: Span): readonly Finding[] {
	const more = count === 1 ? "1 more invariant holds" : `${String(count)} more invariants hold`;
	const message = `${more} that no line declares; add the lines above and check again to see them`;
	return count > 0 ? [finding("PA305", "note", message, span)] : [];
}

/**
 * The places of the semiflow, as `a + b`, with ` (2)`, ` (3)` and so on until no declared invariant has the name.
 * Two suggestions cannot take the same name, so `names` holds only the declared ones: no two minimal semiflows have
 * the same places (`packages/net-analysis/test/analysis.test.ts` "Farkas' algorithm finds exactly the minimal
 * semiflows: each keeps every transition, and no smaller one exists"), and a place name has no ` (`, so a name with
 * a suffix is never the places of another semiflow.
 */
function freshName(semiflow: Semiflow, names: ReadonlySet<string>): string {
	const base = [...semiflow.keys()].join(" + ");
	let name = base;
	for (let suffix = 2; names.has(name); suffix += 1) {
		name = `${base} (${String(suffix)})`;
	}
	return name;
}

/** Whether the declared weights are the semiflow times a number: the same places, in the same ratios. */
function proportional(semiflow: Semiflow, weights: Readonly<Record<PlaceId, number>>): boolean {
	const declared = new Map(
		Object.entries(weights)
			.filter(([, weight]) => weight !== 0)
			.map(([place, weight]) => [place, BigInt(weight)]),
	);
	const [first] = semiflow;
	const scale = first === undefined ? undefined : declared.get(first[0]);
	return (
		scale !== undefined &&
		declared.size === semiflow.size &&
		[...semiflow].every(([place, weight]) => (declared.get(place) ?? 0n) * (first?.[1] ?? 0n) === weight * scale)
	);
}

/** The `invariant` line of a semiflow, with a name that `names` does not hold and the sum of the initial marking. */
function invariantLine(semiflow: Semiflow, initial: Marking, names: ReadonlySet<string>): string {
	const terms = [...semiflow].map(([place, weight]) =>
		weight === 1n ? `(${place})` : `${String(weight)} (${place})`,
	);
	const constant = [...semiflow].reduce(
		(sum, [place, weight]) => sum + weight * BigInt(tokensAt(initial, place).length),
		0n,
	);
	return `invariant ${JSON.stringify(freshName(semiflow, names))} ${terms.join(" + ")} = ${String(constant)}`;
}
