import type {
	AnalysisContext,
	BoundarySemiflow,
	BoundaryStep,
	BoundaryUnbounded,
	HandlerActivation,
} from "@petrus/net-analysis";
import {
	boundednessAnalyzer,
	checkPlaceInvariant,
	deadlockFreedomAnalyzer,
	minimalSemiflowsAnalyzer,
	noDeadTransitionsAnalyzer,
} from "@petrus/net-analysis";
import { counterexamplePlay } from "@petrus/net-play";
import type { DeclaredInvariant, Diagnostic, LoweredNet, NetSources, Severity, Span } from "@petrus/net-text";
import type { Marking, PlaceId, TransitionId } from "@petrus/petri-net";
import { isSourceTransition, tokensAt } from "@petrus/petri-net";
import { pathLines } from "./counterexample.ts";

/**
 * How a check proved its fact: by the markings of the state space, or by the incidence matrix alone, which holds
 * for every reachable marking however many there are.
 */
export type ProofMethod = "state-space" | "structural";

/** A diagnostic, and for a proof, how the check found it. */
export type Finding = Diagnostic & { readonly proof?: ProofMethod };

/**
 * Shared pure context passed to every `CheckRule`. Carries the lowered `.pnet` data together with a shared
 * `AnalysisContext` so rules reuse one lazy state-space exploration and one incidence matrix.
 */
export type CheckContext = {
	readonly lowered: LoweredNet;
	readonly analysis: AnalysisContext;
	readonly netFile: string | undefined;
};

/** A decoupled, composable verification rule that inspects a `CheckContext` and emits findings at source spans. */
export type CheckRule = {
	readonly id: string;
	readonly code: string;
	readonly check: (context: CheckContext) => readonly Finding[];
};

const maxSuggestions = 10;

const proofTexts: Readonly<Record<ProofMethod, string>> = {
	"state-space": "proved on the state space",
	structural: "proved structurally: each transition keeps the sum",
};

const sourceProofTexts: Readonly<Record<ProofMethod, string>> = {
	"state-space": "proved on the state space (sources excluded)",
	structural: "proved structurally: each internal transition keeps the sum (sources excluded)",
};

function hasSources(context: CheckContext): boolean {
	return context.analysis.net.transitions.some(isSourceTransition);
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

function proved(
	code: string,
	proof: ProofMethod,
	message: string,
	span: Span,
	details: readonly string[] = [],
	excludeSources = false,
): Finding {
	const suffix = excludeSources ? sourceProofTexts[proof] : proofTexts[proof];
	return { ...finding(code, "note", `${message} (${suffix})`, span, details), proof };
}

function boundLines(
	bounds: Readonly<Record<PlaceId, number>>,
	handlerBounds: Readonly<Record<TransitionId, number>>,
): readonly string[] {
	return [
		...Object.entries(bounds).map(([place, bound]) => `(${place}) holds at most ${String(bound)}`),
		...Object.entries(handlerBounds).map(([handler, bound]) => `[${handler}] holds at most ${String(bound)}`),
	];
}

type PlayEnd = {
	readonly marking: Marking;
	readonly inFlight: readonly HandlerActivation[];
	readonly quiescent: boolean;
	readonly empty: readonly PlaceId[];
};

function playLines(net: string | undefined, path: readonly BoundaryStep[], end: PlayEnd): readonly string[] {
	return ["play:", ...counterexamplePlay({ net, path, ...end }).map((line) => `  ${line}`)];
}

function boundednessFinding(context: CheckContext): Finding {
	const { sources } = context.lowered;
	const verdict = boundednessAnalyzer.analyze(context.analysis);
	switch (verdict.status) {
		case "proved":
			return proved(
				"PA301",
				"state-space",
				"the net is bounded",
				sources.net,
				boundLines(verdict.bounds, verdict.handlerBounds),
			);
		case "refuted":
			return unboundedFinding(verdict, sources);
		case "unknown":
			return finding("PA301", "warning", `cannot decide whether the net is bounded: ${verdict.reason}`, sources.net);
	}
}

/** Points a repeatable increase at the authored place or handler that grows. */
export function unboundedFinding(verdict: BoundaryUnbounded, sources: NetSources): Finding {
	const details = [...pathLines("path", verdict.prefix), ...pathLines("repeat", verdict.pump)];
	if (verdict.target.kind === "place") {
		const message = `place ${verdict.target.place} is unbounded: a sequence of firings adds tokens to it and can repeat forever`;
		return finding("PA301", "error", message, sources.places.get(verdict.target.place) ?? sources.net, details);
	}
	const message = `handler ${verdict.target.handler} is unbounded: a sequence of firings adds in-flight activations to it and can repeat forever`;
	return finding("PA301", "error", message, sources.transitions.get(verdict.target.handler) ?? sources.net, details);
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

function deadlockFinding(context: CheckContext): Finding {
	const { finals, sources } = context.lowered;
	const span = sources.final ?? sources.net;
	const places = context.analysis.net.places.map(({ id }) => id);
	const verdict = deadlockFreedomAnalyzer.analyze(context.analysis);
	switch (verdict.status) {
		case "proved":
			return proved("PA302", "state-space", stopsOnlyWhenFinal(finals), span);
		case "refuted":
			return finding("PA302", "error", "the net stops in a marking that is not final", span, [
				...playLines(context.netFile, verdict.path, {
					marking: verdict.marking,
					inFlight: verdict.inFlight,
					quiescent: verdict.inFlight.length === 0,
					empty: places,
				}),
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

function deadTransitionFindings(context: CheckContext): readonly Finding[] {
	const { sources } = context.lowered;
	const verdict = noDeadTransitionsAnalyzer.analyze(context.analysis);
	switch (verdict.status) {
		case "proved":
			return [
				proved(
					"PA303",
					"state-space",
					hasSources(context)
						? "every internal transition can occur (sources excluded)"
						: "every transition can occur",
					sources.net,
				),
			];
		case "refuted":
			return [
				...verdict.transitions.map((transition) =>
					finding(
						"PA303",
						"error",
						`transition ${transition} is dead: no reachable marking enables it`,
						sources.transitions.get(transition) ?? sources.net,
					),
				),
				...verdict.variants.map(({ handler, variant }) =>
					finding(
						"PA303",
						"error",
						`variant ${variant} of handler ${handler} is dead: no reachable marking completes it`,
						sources.variants.get(handler)?.get(variant) ?? sources.transitions.get(handler) ?? sources.net,
					),
				),
			];
		case "unknown":
			return [
				finding("PA303", "warning", `cannot decide whether a transition is dead: ${verdict.reason}`, sources.net),
			];
	}
}

function invariantFinding(context: CheckContext, invariant: DeclaredInvariant): Finding {
	const name = JSON.stringify(invariant.name);
	const verdict = checkPlaceInvariant(context.analysis, invariant);
	switch (verdict.status) {
		case "proved":
			return proved(
				"PA304",
				verdict.method,
				`invariant ${name} holds in every reachable marking`,
				invariant.span,
				[],
				hasSources(context),
			);
		case "refuted":
			return finding(
				"PA304",
				"error",
				`invariant ${name} does not hold: the sum is ${String(verdict.sum)}, not ${String(verdict.expected)}`,
				invariant.span,
				playLines(context.netFile, verdict.path, {
					marking: verdict.marking,
					inFlight: verdict.inFlight,
					quiescent: false,
					empty: [],
				}),
			);
		case "unknown":
			return finding("PA304", "warning", unknownInvariantMessage(name, verdict), invariant.span);
	}
}

function unknownInvariantMessage(
	name: string,
	verdict: { readonly reason: string; readonly structuralReason: string | undefined },
): string {
	return verdict.structuralReason === undefined
		? `cannot decide invariant ${name}: ${verdict.reason}`
		: `cannot decide invariant ${name}: ${verdict.reason}, and it is not structural: ${verdict.structuralReason}`;
}

function semiflowFindings(context: CheckContext): readonly Finding[] {
	const { initial, invariants, sources } = context.lowered;
	const verdict = minimalSemiflowsAnalyzer.analyze(context.analysis);
	if (verdict.status === "unknown") {
		return [finding("PA305", "note", `cannot list the invariants of the net: ${verdict.reason}`, sources.net)];
	}
	return missingSemiflowNotes(verdict.semiflows, initial, invariants, sources, hasSources(context));
}

const maxSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);

function missingSemiflowNotes(
	semiflows: readonly BoundarySemiflow[],
	initial: Marking,
	invariants: readonly DeclaredInvariant[],
	sources: NetSources,
	excludeSources: boolean,
): readonly Finding[] {
	const missing = semiflows
		.filter((semiflow) => isPasteableSemiflow(semiflow, initial))
		.filter((semiflow) => !invariants.some((inv) => proportional(semiflow, inv)))
		.toSorted((one, other) => semiflowSize(one) - semiflowSize(other));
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
				excludeSources,
			),
		);
	return [...notes, ...leftOut(missing.length - notes.length, sources.net)];
}

function semiflowSize(semiflow: BoundarySemiflow): number {
	return semiflow.places.size + semiflow.handlers.size;
}

function isPasteableSemiflow(semiflow: BoundarySemiflow, initial: Marking): boolean {
	return (
		[...semiflow.places.values(), ...semiflow.handlers.values()].every((weight) => weight <= maxSafeInteger) &&
		semiflowConstant(semiflow, initial) <= maxSafeInteger
	);
}

function semiflowConstant(semiflow: BoundarySemiflow, initial: Marking): bigint {
	return [...semiflow.places].reduce(
		(sum, [place, weight]) => sum + weight * BigInt(tokensAt(initial, place).length),
		0n,
	);
}

function leftOut(count: number, span: Span): readonly Finding[] {
	const more = count === 1 ? "1 more invariant holds" : `${String(count)} more invariants hold`;
	const message = `${more} that no line declares; add the lines above and check again to see them`;
	return count > 0 ? [finding("PA305", "note", message, span)] : [];
}

function freshName(semiflow: BoundarySemiflow, names: ReadonlySet<string>): string {
	const parts = [...[...semiflow.places.keys()], ...[...semiflow.handlers.keys()].map((handler) => `[${handler}]`)];
	const base = parts.join(" + ");
	let name = base;
	for (let suffix = 2; names.has(name); suffix += 1) {
		name = `${base} (${String(suffix)})`;
	}
	return name;
}

function proportional(semiflow: BoundarySemiflow, invariant: DeclaredInvariant): boolean {
	const flow = taggedSemiflow(semiflow);
	const declared = taggedDeclared(invariant);
	const [first] = flow;
	const scale = first === undefined ? undefined : declared.get(first[0]);
	return (
		scale !== undefined &&
		declared.size === flow.size &&
		[...flow].every(([key, weight]) => (declared.get(key) ?? 0n) * (first?.[1] ?? 0n) === weight * scale)
	);
}

function taggedSemiflow(semiflow: BoundarySemiflow): ReadonlyMap<string, bigint> {
	return new Map([
		...[...semiflow.places].map(([place, weight]) => [`p:${place}`, weight] as const),
		...[...semiflow.handlers].map(([handler, weight]) => [`h:${handler}`, weight] as const),
	]);
}

function taggedDeclared(invariant: DeclaredInvariant): ReadonlyMap<string, bigint> {
	return new Map([
		...Object.entries(invariant.weights)
			.filter(([, weight]) => weight !== 0)
			.map(([place, weight]) => [`p:${place}`, BigInt(weight)] as const),
		...Object.entries(invariant.handlerWeights)
			.filter(([, weight]) => weight !== 0)
			.map(([handler, weight]) => [`h:${handler}`, BigInt(weight)] as const),
	]);
}

function invariantLine(semiflow: BoundarySemiflow, initial: Marking, names: Set<string>): string {
	const terms = [
		...[...semiflow.places].map(([place, weight]) => (weight === 1n ? `(${place})` : `${String(weight)} (${place})`)),
		...[...semiflow.handlers].map(([handler, weight]) =>
			weight === 1n ? `[${handler}]` : `${String(weight)} [${handler}]`,
		),
	];
	const constant = semiflowConstant(semiflow, initial);
	return `invariant ${JSON.stringify(freshName(semiflow, names))} ${terms.join(" + ")} = ${String(constant)}`;
}

/** PA301: checks whether every place and handler counter has a finite token bound. */
export const boundednessRule: CheckRule = {
	id: "boundedness",
	code: "PA301",
	check: (context) => [boundednessFinding(context)],
};

/** PA302: checks whether the net stops only in a final marking (proper completion). */
export const deadlockFreedomRule: CheckRule = {
	id: "deadlock-freedom",
	code: "PA302",
	check: (context) => [deadlockFinding(context)],
};

/** PA303: checks whether every transition, handler, and variant can occur from the initial marking. */
export const noDeadTransitionsRule: CheckRule = {
	id: "no-dead-transitions",
	code: "PA303",
	check: deadTransitionFindings,
};

/** PA304: checks each declared place/handler invariant structurally first, falling back to the state space. */
export const placeInvariantsRule: CheckRule = {
	id: "place-invariants",
	code: "PA304",
	check: (context) => context.lowered.invariants.map((invariant) => invariantFinding(context, invariant)),
};

/** PA305: lists minimal P-semiflows that no declared invariant covers. */
export const minimalSemiflowsRule: CheckRule = {
	id: "minimal-semiflows",
	code: "PA305",
	check: semiflowFindings,
};

/** Default PA301–PA305 rule pipeline run by `checkNet` when `options.rules` is omitted. */
export const defaultCheckRules: readonly CheckRule[] = [
	boundednessRule,
	deadlockFreedomRule,
	noDeadTransitionsRule,
	placeInvariantsRule,
	minimalSemiflowsRule,
];
