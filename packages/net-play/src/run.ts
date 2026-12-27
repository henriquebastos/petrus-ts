import type { Diagnostic, LoweredNet, Span } from "@petrus/net-text";
import { tokenText } from "@petrus/net-text";
import type { Binding, BindingElement, Marking, Net, Token, TransitionId } from "@petrus/petri-net";
import {
	addTokens,
	completeTransition,
	enabledAutomaticElements,
	enabledElements,
	fire,
	fireSource,
	isSourceTransition,
	reserveTransition,
	tokenKey,
	tokensAt,
} from "@petrus/petri-net";
import type { PlayDocument } from "./document.ts";
import type { ResolvedCondition, ResolvedStep } from "./resolve.ts";
import { resolvePlay } from "./resolve.ts";

/** The result of a play: it passed when it has no error. `played` counts the steps that ran and held. */
export type PlayReport = {
	readonly passed: boolean;
	readonly played: number;
	readonly diagnostics: readonly Diagnostic[];
};

type PlayActivation = { readonly transition: TransitionId; readonly binding: Binding };
type PlayState = { readonly marking: Marking; readonly inFlight: readonly PlayActivation[] };

/**
 * Plays the steps from the net's initial marking, in order, and stops at the first that fails: PL301 (the
 * transition is not enabled or handler has no in-flight activation), PL302 (no matching or ambiguous binding)
 * or PL307 (a condition does not hold).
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
	let state: PlayState = { marking: lowered.initial, inFlight: [] };
	for (const [index, step] of steps.entries()) {
		const next = play(lowered.net, state, step);
		if (!next.ok) {
			return { passed: false, played: index, diagnostics: [next.error] };
		}
		state = next.value;
	}
	return { passed: true, played: steps.length, diagnostics: [] };
}

type Played = { readonly ok: true; readonly value: PlayState } | { readonly ok: false; readonly error: Diagnostic };

function play(net: Net, state: PlayState, step: ResolvedStep): Played {
	if (step.kind === "inject") {
		return { ok: true, value: { ...state, marking: addTokens(state.marking, step.place, step.tokens) } };
	}
	if (step.kind === "expect") {
		return expectStep(net, state, step);
	}
	return playTransitionStep(net, state, step);
}

function playTransitionStep(
	net: Net,
	state: PlayState,
	step: Extract<ResolvedStep, { kind: "fire" | "reserve" | "complete" }>,
): Played {
	switch (step.kind) {
		case "fire":
			return fireStep(net, state, step);
		case "reserve":
			return reserveStep(net, state, step);
		case "complete":
			return completeStep(net, state, step);
	}
}

function expectStep(net: Net, state: PlayState, step: Extract<ResolvedStep, { kind: "expect" }>): Played {
	const failure = conditionFailure(net, state, step.condition);
	return failure === undefined ? { ok: true, value: state } : { ok: false, error: failed(failure, step.span) };
}

type Failure = { readonly code: string; readonly message: string; readonly details: readonly string[] };

function failed({ code, message, details }: Failure, span: Span): Diagnostic {
	return { code, severity: "error", message, span, details };
}

function fireStep(net: Net, state: PlayState, step: Extract<ResolvedStep, { kind: "fire" }>): Played {
	const selected = selectEnabled(net, state.marking, step.transition.id, step.binding, step.span);
	if (!selected.ok) return selected;
	const fired = fire(step.transition, selected.value.binding, state.marking);
	if (!fired.ok) {
		// Stryker disable next-line StringLiteral: enabledElements gave this binding element, so no test reaches this line.
		throw new Error(`enabledElements gave ${elementText(selected.value)}, but it does not fire`);
	}
	return { ok: true, value: { ...state, marking: fired.value } };
}

function reserveStep(net: Net, state: PlayState, step: Extract<ResolvedStep, { kind: "reserve" }>): Played {
	const selected = selectEnabled(net, state.marking, step.handler.id, step.binding, step.span);
	if (!selected.ok) return selected;
	const reserved = reserveTransition(step.handler, selected.value.binding, state.marking);
	if (!reserved.ok) {
		// Stryker disable next-line StringLiteral: enabledElements gave this binding, so no test reaches this line.
		throw new Error(`enabledElements gave ${elementText(selected.value)}, but it does not reserve`);
	}
	return {
		ok: true,
		value: {
			marking: reserved.value.marking,
			inFlight: [...state.inFlight, { transition: step.handler.id, binding: selected.value.binding }],
		},
	};
}

function selectEnabled(
	net: Net,
	marking: Marking,
	transitionId: TransitionId,
	binding: Binding,
	span: Span,
): { readonly ok: true; readonly value: BindingElement } | { readonly ok: false; readonly error: Diagnostic } {
	const enabled = enabledElements(net, marking);
	const own = enabled.filter(({ transition }) => transition === transitionId);
	const matching = own.filter((element) => matches(element.binding, binding));
	const [only] = matching;
	if (only === undefined || matching.length > 1) {
		return { ok: false, error: failed(fireFailure(transitionId, binding, enabled, own, matching.length), span) };
	}
	return { ok: true, value: only };
}

function completeStep(net: Net, state: PlayState, step: Extract<ResolvedStep, { kind: "complete" }>): Played {
	if (isSourceTransition(step.handler)) {
		return fireSourceStep(net, state, step);
	}
	const own = state.inFlight
		.map((activation, index) => ({ activation, index }))
		.filter(({ activation }) => activation.transition === step.handler.id);
	const matching = own.filter(({ activation }) => matches(activation.binding, step.binding));
	const distinctCount = new Set(matching.map(({ activation }) => tokenKey(activation.binding))).size;
	const [only] = matching;
	if (only === undefined || distinctCount > 1) {
		return { ok: false, error: failed(completeFailure(step, own, distinctCount), step.span) };
	}
	const completed = completeTransition(
		step.handler,
		only.activation.binding,
		{ variant: step.variant, value: step.value },
		state.marking,
	);
	if (!completed.ok) {
		// Stryker disable next-line StringLiteral: resolvePlay checked variant and value, and reserve checked binding.
		throw new Error(`in-flight activation of ${step.handler.id} did not complete`);
	}
	const inFlight = state.inFlight.filter((_, index) => index !== only.index);
	return { ok: true, value: { marking: completed.value.marking, inFlight } };
}

function fireSourceStep(net: Net, state: PlayState, step: Extract<ResolvedStep, { kind: "complete" }>): Played {
	const selected = selectEnabled(net, state.marking, step.handler.id, step.binding, step.span);
	if (!selected.ok) return selected;
	const fired = fireSource(
		step.handler,
		selected.value.binding,
		{ variant: step.variant, value: step.value },
		state.marking,
	);
	if (!fired.ok) {
		// Stryker disable next-line StringLiteral: enabledElements and resolvePlay already checked source and result.
		throw new Error(`enabled source ${elementText(selected.value)} did not fire`);
	}
	return { ok: true, value: { ...state, marking: fired.value.marking } };
}

function completeFailure(
	step: Extract<ResolvedStep, { kind: "complete" }>,
	own: readonly { readonly activation: PlayActivation }[],
	matching: number,
): Failure {
	const name = step.handler.id;
	if (own.length === 0) {
		return { code: "PL301", message: `handler ${name} has no in-flight activation to complete`, details: [] };
	}
	const given = elementText({ transition: name, binding: step.binding });
	const message =
		matching === 0
			? `no in-flight activation of ${given} matches`
			: `${String(matching)} in-flight activations of ${given} match; give the value of more variables`;
	return {
		code: "PL302",
		message,
		details: ["in-flight activations:", ...own.map(({ activation }) => `  ${elementText(activation)}`)],
	};
}

function matches(binding: Readonly<Record<string, Token>>, given: Readonly<Record<string, Token>>): boolean {
	return Object.entries(given).every(([name, token]) => {
		const value = binding[name];
		return value !== undefined && tokenKey(value) === tokenKey(token);
	});
}

function fireFailure(
	name: TransitionId,
	binding: Binding,
	enabled: readonly BindingElement[],
	own: readonly BindingElement[],
	matching: number,
): Failure {
	if (own.length === 0) {
		return { code: "PL301", message: `transition ${name} is not enabled`, details: enabledNow(enabled) };
	}
	const given = elementText({ transition: name, binding });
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

/** `[t] x = "a", y = 1`, the text of a binding element in a `fire` or `reserve` step. */
export function elementText({ transition, binding }: BindingElement): string {
	const values = Object.entries(binding).map(([name, token]) => `${name} = ${tokenText(token)}`);
	return [`[${transition}]`, values.join(", ")].join(" ").trimEnd();
}

function conditionFailure(net: Net, state: PlayState, condition: ResolvedCondition): Failure | undefined {
	if (isPlaceCondition(condition)) {
		return placeFailure(state.marking, condition);
	}
	if (isHandlerCondition(condition)) {
		return handlerFailure(state.inFlight, condition);
	}
	const enabled =
		condition.kind === "quiescent"
			? enabledAutomaticElements(net, state.marking)
			: enabledElements(net, state.marking);
	return enablingFailure(enabled, state.inFlight, condition);
}

function isPlaceCondition(
	condition: ResolvedCondition,
): condition is Extract<ResolvedCondition, { kind: "holds" | "empty" | "count" }> {
	return condition.kind === "holds" || condition.kind === "empty" || condition.kind === "count";
}

function isHandlerCondition(
	condition: ResolvedCondition,
): condition is Extract<ResolvedCondition, { kind: "in-flight-empty" | "in-flight-count" }> {
	return condition.kind === "in-flight-empty" || condition.kind === "in-flight-count";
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

function handlerFailure(
	inFlight: readonly PlayActivation[],
	condition: Extract<ResolvedCondition, { kind: "in-flight-empty" | "in-flight-count" }>,
): Failure | undefined {
	const actual = inFlight.filter(({ transition }) => transition === condition.handler).length;
	const expected = condition.kind === "in-flight-count" ? condition.count : 0;
	if (actual === expected) {
		return undefined;
	}
	const claim = condition.kind === "in-flight-count" ? `${String(expected)} in-flight` : "no in-flight";
	return {
		code: "PL307",
		message: `expected [${condition.handler}] to have ${claim}, but it has ${String(actual)}`,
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
	inFlight: readonly PlayActivation[],
	condition: Extract<ResolvedCondition, { kind: "enabled" | "not enabled" | "quiescent" }>,
): Failure | undefined {
	const on = new Set(enabled.map(({ transition }) => transition));
	const wanted = condition.kind === "enabled";
	const listed = condition.kind === "quiescent" ? [...on] : condition.transitions;
	const wrong = listed.filter((id) => on.has(id) !== wanted);
	if (wrong.length > 0) {
		return {
			code: "PL307",
			message: `expected ${claimText(condition)}; ${wanted ? "not enabled" : "enabled"}: ${namesText(wrong)}`,
			details: enabledNow(enabled),
		};
	}
	return condition.kind === "quiescent" ? quiescentInFlightFailure(inFlight) : undefined;
}

function quiescentInFlightFailure(inFlight: readonly PlayActivation[]): Failure | undefined {
	if (inFlight.length === 0) {
		return undefined;
	}
	const names = namesText([...new Set(inFlight.map(({ transition }) => transition))]);
	return {
		code: "PL307",
		message: `expected no transition to be enabled and no handler in flight; in flight: ${names}`,
		details: [],
	};
}

function claimText(condition: Extract<ResolvedCondition, { kind: "enabled" | "not enabled" | "quiescent" }>): string {
	return condition.kind === "quiescent"
		? "no transition to be enabled"
		: `${namesText(condition.transitions)} ${condition.kind === "enabled" ? "to be enabled" : "not to be enabled"}`;
}

function namesText(names: readonly string[]): string {
	return names.map((name) => `[${name}]`).join(" ");
}
