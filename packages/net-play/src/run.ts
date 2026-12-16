import type { Diagnostic, LoweredNet, Span } from "@petrus/net-text";
import { tokenText } from "@petrus/net-text";
import type { BindingElement, Marking, Net, Token } from "@petrus/petri-net";
import { addTokens, enabledElements, fire, tokenKey, tokensAt } from "@petrus/petri-net";
import type { PlayDocument } from "./document.ts";
import type { ResolvedCondition, ResolvedStep } from "./resolve.ts";
import { resolvePlay } from "./resolve.ts";

/** The result of a play: it passed when it has no error. `played` counts the steps that ran and held. */
export type PlayReport = {
	readonly passed: boolean;
	readonly played: number;
	readonly diagnostics: readonly Diagnostic[];
};

/**
 * Plays the steps from the net's initial marking, in order, and stops at the first that fails: PL301 (the
 * transition is not enabled), PL302 (no enabled binding, or more than one, has the given values) or PL307 (a
 * condition does not hold). A play whose names or tokens are not in the net does not run; it gives those errors.
 */
export function runPlay(document: PlayDocument, lowered: LoweredNet): PlayReport {
	const { steps, problems } = resolvePlay(document, lowered);
	if (problems.length > 0) {
		return {
			passed: false,
			played: 0,
			diagnostics: problems.toSorted((one, other) => one.span.start - other.span.start),
		};
	}
	let marking = lowered.initial;
	for (const [index, step] of steps.entries()) {
		const next = play(lowered.analysisNet, marking, step);
		if (!next.ok) {
			return { passed: false, played: index, diagnostics: [next.error] };
		}
		marking = next.value;
	}
	return { passed: true, played: steps.length, diagnostics: [] };
}

type Played = { readonly ok: true; readonly value: Marking } | { readonly ok: false; readonly error: Diagnostic };

function play(net: Net, marking: Marking, step: ResolvedStep): Played {
	switch (step.kind) {
		case "fire":
			return fireStep(net, marking, step);
		case "inject":
			return { ok: true, value: addTokens(marking, step.place, step.tokens) };
		case "expect": {
			const failure = conditionFailure(net, marking, step.condition);
			return failure === undefined ? { ok: true, value: marking } : { ok: false, error: failed(failure, step.span) };
		}
	}
}

type Failure = { readonly code: string; readonly message: string; readonly details: readonly string[] };

function failed({ code, message, details }: Failure, span: Span): Diagnostic {
	return { code, severity: "error", message, span, details };
}

function fireStep(net: Net, marking: Marking, step: Extract<ResolvedStep, { kind: "fire" }>): Played {
	const enabled = enabledElements(net, marking);
	const own = enabled.filter(({ transition }) => transition === step.transition.id);
	const matching = own.filter(({ binding }) => matches(binding, step.binding));
	const [only] = matching;
	if (only === undefined || matching.length > 1) {
		return { ok: false, error: failed(fireFailure(step, enabled, own, matching.length), step.span) };
	}
	const fired = fire(step.transition, only.binding, marking);
	if (!fired.ok) {
		// Stryker disable next-line StringLiteral: enabledElements gave this binding element, so no test reaches this line.
		throw new Error(`enabledElements gave ${elementText(only)}, but it does not fire`);
	}
	return fired;
}

function matches(binding: Readonly<Record<string, Token>>, given: Readonly<Record<string, Token>>): boolean {
	return Object.entries(given).every(([name, token]) => {
		const value = binding[name];
		return value !== undefined && tokenKey(value) === tokenKey(token);
	});
}

function fireFailure(
	step: Extract<ResolvedStep, { kind: "fire" }>,
	enabled: readonly BindingElement[],
	own: readonly BindingElement[],
	matching: number,
): Failure {
	const name = step.transition.id;
	if (own.length === 0) {
		return { code: "PL301", message: `transition ${name} is not enabled`, details: enabledNow(enabled) };
	}
	const given = elementText({ transition: name, binding: step.binding });
	const message =
		matching === 0
			? `no enabled binding of ${given} matches`
			: `${String(matching)} enabled bindings of ${given} match; give the value of more variables`;
	return {
		code: "PL302",
		message,
		details: ["enabled bindings:", ...own.map((element) => `  ${elementText(element)}`)],
	};
}

function enabledNow(enabled: readonly BindingElement[]): readonly string[] {
	return enabled.length === 0
		? ["enabled now: nothing"]
		: ["enabled now:", ...enabled.map((element) => `  ${elementText(element)}`)];
}

/** `[t] x = "a", y = 1`, the text of a binding element in a `fire` step. */
export function elementText({ transition, binding }: BindingElement): string {
	const values = Object.entries(binding).map(([name, token]) => `${name} = ${tokenText(token)}`);
	return [`[${transition}]`, values.join(", ")].join(" ").trimEnd();
}

function conditionFailure(net: Net, marking: Marking, condition: ResolvedCondition): Failure | undefined {
	return isPlaceCondition(condition)
		? placeFailure(marking, condition)
		: enablingFailure(enabledElements(net, marking), condition);
}

function isPlaceCondition(
	condition: ResolvedCondition,
): condition is Extract<ResolvedCondition, { kind: "holds" | "empty" | "count" }> {
	return condition.kind === "holds" || condition.kind === "empty" || condition.kind === "count";
}

function placeFailure(
	marking: Marking,
	condition: Extract<ResolvedCondition, { kind: "holds" | "empty" | "count" }>,
): Failure | undefined {
	const held = tokensAt(marking, condition.place);
	const expected = condition.kind === "holds" ? condition.tokens : [];
	const holds = condition.kind === "count" ? held.length === condition.count : sameMultiset(held, expected);
	const claim = condition.kind === "count" ? `${String(condition.count)} tokens` : tokensText(expected);
	return holds
		? undefined
		: {
				code: "PL307",
				message: `expected (${condition.place}) to hold ${claim}, but it holds ${tokensText(held)}`,
				details: [],
			};
}

function sameMultiset(one: readonly Token[], other: readonly Token[]): boolean {
	const keys = (tokens: readonly Token[]): string => JSON.stringify(tokens.map(tokenKey).toSorted());
	return keys(one) === keys(other);
}

function tokensText(tokens: readonly Token[]): string {
	return tokens.length === 0 ? "nothing" : tokens.map(tokenText).join(", ");
}

function enablingFailure(
	enabled: readonly BindingElement[],
	condition: Extract<ResolvedCondition, { kind: "enabled" | "not enabled" | "quiescent" }>,
): Failure | undefined {
	const on = new Set(enabled.map(({ transition }) => transition));
	const wanted = condition.kind === "enabled";
	const listed = condition.kind === "quiescent" ? [...on] : condition.transitions.map(({ id }) => id);
	const wrong = listed.filter((id) => on.has(id) !== wanted);
	return wrong.length === 0
		? undefined
		: {
				code: "PL307",
				message: `expected ${claimText(condition)}; ${wanted ? "not enabled" : "enabled"}: ${namesText(wrong)}`,
				details: enabledNow(enabled),
			};
}

function claimText(condition: Extract<ResolvedCondition, { kind: "enabled" | "not enabled" | "quiescent" }>): string {
	return condition.kind === "quiescent"
		? "no transition to be enabled"
		: `${namesText(condition.transitions.map(({ id }) => id))} ${condition.kind === "enabled" ? "to be enabled" : "not to be enabled"}`;
}

function namesText(names: readonly string[]): string {
	return names.map((name) => `[${name}]`).join(" ");
}
