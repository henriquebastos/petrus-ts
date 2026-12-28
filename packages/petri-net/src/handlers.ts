import { normalizedBindingProblems } from "./binding.ts";
import type { NotABinding, NotEnabled } from "./fire.ts";
import {
	applyOutputs,
	checkEnablement,
	consumeArcs,
	escapeArcPart,
	expressionTokens,
	isSourceTransition,
} from "./fire.ts";
import type { TransitionId } from "./ids.ts";
import type { Marking } from "./marking.ts";
import { keyedMarking } from "./marking.ts";
import type {
	ArcMovement,
	Binding,
	ColourSet,
	HandlerResult,
	HandlerResultArc,
	HandlerTransition,
	HandlerVariant,
	TestEvidence,
	PlainTransition,
	Transition,
} from "./net.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";
import type { Token } from "./token.ts";
import { materializeBinding, tokenKey } from "./token.ts";

/** Default variant name for transitions written with concise `outputs`. */
export const DEFAULT_VARIANT = "done";

/** Default completion result for transitions written with concise `outputs`. */
export const DEFAULT_RESULT: HandlerResult = { variant: DEFAULT_VARIANT, value: null };

// Stryker disable next-line StringLiteral: Unit colour label is internal to concise transition normalization.
const unitColour: ColourSet = { name: "Unit", contains: (token) => token === null };

/** The result does not match any declared variant of the transition. Each problem is one sentence. */
export type NotAResult = {
	readonly kind: "not-a-result";
	readonly transition: TransitionId;
	readonly problems: readonly string[];
};

/** Marking and per-arc consumed tokens produced by reserving one consuming transition. */
export type ReservedTransition = {
	readonly marking: Marking;
	readonly inputs: readonly ArcMovement[];
	readonly tests: readonly TestEvidence[];
};

/** Marking and per-arc produced tokens returned by completing a transition or firing a source. */
export type CompletedTransition = {
	readonly marking: Marking;
	readonly outputs: readonly ArcMovement[];
};

/** True when `transition` declares explicit typed result `variants` rather than concise `outputs`. */
export function isHandlerTransition<V extends string = string>(
	transition: Transition<V>,
): transition is HandlerTransition<V> {
	return transition.variants !== undefined;
}

/** Stable unambiguous identifier of the `index`-th output arc of `variant` on `transition`. */
export function outputArcId(transition: TransitionId, variant: string, index: number): string {
	return `output:${escapeArcPart(transition)}:${escapeArcPart(variant)}:${String(index)}`;
}

/** Normalized variants map: explicit `variants`, or one unit-valued `done` variant wrapping concise `outputs`. */
export function variantsOf<V extends string = string>(
	transition: Transition<V>,
): Readonly<Record<string, HandlerVariant<V>>> {
	if (transition.variants !== undefined) {
		return transition.variants;
	}
	return {
		[DEFAULT_VARIANT]: {
			value: unitColour,
			domain: [null],
			outputs: Array.from(transition.outputs.values(), (arc) => ({
				place: arc.place,
				expression: (binding) => arc.expression(binding),
			})),
		},
	};
}

/** Projects any transition's input side as a zero-output plain transition for reservation and conflict checks. */
export function asInputTransition<V extends string = string>(transition: Transition<V>): PlainTransition<V> {
	const base = {
		id: transition.id,
		variables: transition.variables,
		guard: (binding: Binding<V>) => transition.guard(binding),
		inputs: transition.inputs,
		...(transition.reads === undefined ? {} : { reads: transition.reads }),
		...(transition.inhibitors === undefined ? {} : { inhibitors: transition.inhibitors }),
		outputs: [] as const,
	};
	return transition.joinKeys === undefined ? base : { ...base, joinKeys: transition.joinKeys };
}

/**
 * Reserves one consuming transition's input tokens without producing outputs. Rejects source transitions, which must
 * fire atomically through `fireSource`.
 */
export function reserveTransition(
	transition: Transition,
	binding: Binding,
	marking: Marking,
): Result<ReservedTransition, NotABinding | NotEnabled> {
	if (isSourceTransition(transition)) {
		throw new Error(`${transition.id}: source transition cannot be reserved`);
	}
	const checked = checkEnablement(
		transition,
		materializeBinding(binding, transition.id),
		keyedMarking(marking).counts,
	);
	if (!checked.ok) {
		return checked;
	}
	return ok({ ...consumeArcs(checked.value.arcs, marking), tests: checked.value.tests });
}

/** Lists why `result` cannot complete `transition`. An empty list means the variant and value are valid. */
export function resultProblems(transition: Transition, result: HandlerResult): readonly string[] {
	const resolved = resolveVariant(transition, result);
	return resolved.ok ? [] : resolved.error;
}

/**
 * Completes a reserved consuming transition: validates binding and result, evaluates the chosen variant's output arcs
 * in arc order, and adds their tokens to `marking`. Throws a TypeError if an output token is outside its colour set.
 */
export function completeTransition(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	marking: Marking,
): Result<CompletedTransition, NotABinding | NotAResult> {
	if (isSourceTransition(transition)) {
		throw new Error(`${transition.id}: source transition must fire through fireSource`);
	}
	return complete(transition, binding, result, marking);
}

/** A source validates its binding and result without inspecting any place. */
export function fireSource(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	marking: Marking,
): Result<CompletedTransition, NotABinding | NotAResult> {
	if (!isSourceTransition(transition)) throw new Error(transition.id + ": not a source transition");
	return complete(transition, binding, result, marking);
}

function complete(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	marking: Marking,
): Result<CompletedTransition, NotABinding | NotAResult> {
	const evaluated = evaluateCompletion(transition, binding, result);
	if (!evaluated.ok) return evaluated;
	return ok({ marking: applyOutputs(marking, evaluated.value), outputs: evaluated.value });
}

/** Validates binding and result, then evaluates per-arc output movements preserving order and multiplicity. */
export function evaluateCompletion(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
): Result<readonly ArcMovement[], NotABinding | NotAResult> {
	const normalized = materializeBinding(binding, transition.id);
	const bindingIssues = normalizedBindingProblems(transition, normalized);
	if (bindingIssues.length > 0) {
		return err({ kind: "not-a-binding", transition: transition.id, problems: bindingIssues });
	}
	const resolved = resolveVariant(transition, result);
	if (!resolved.ok) {
		return err({ kind: "not-a-result", transition: transition.id, problems: resolved.error });
	}
	return ok(outputMovements(transition, result.variant, resolved.value.outputs, normalized, result.value));
}

function outputMovements(
	transition: Transition,
	variantName: string,
	arcs: readonly HandlerResultArc[],
	binding: Binding,
	value: Token,
): readonly ArcMovement[] {
	const movements: ArcMovement[] = [];
	for (const [index, arc] of arcs.entries()) {
		const tokens = expressionTokens(
			arc.place,
			arc.expression(binding, value),
			`${transition.id}:${variantName}: output`,
		);
		if (tokens.length > 0) {
			movements.push({ arcId: outputArcId(transition.id, variantName, index), place: arc.place.id, tokens });
		}
	}
	return movements;
}

function lookupDeclaredVariant(transition: Transition, name: unknown): HandlerVariant | undefined {
	if (typeof name !== "string" || name.length === 0) {
		return undefined;
	}
	const variants = variantsOf(transition);
	return Object.hasOwn(variants, name) ? variants[name] : undefined;
}

function resolveVariant(transition: Transition, result: HandlerResult): Result<HandlerVariant, readonly string[]> {
	const variant = lookupDeclaredVariant(transition, result.variant);
	if (variant === undefined) {
		return err([`${transition.id}: unknown variant ${result.variant}`]);
	}
	if (!variant.value.contains(result.value)) {
		return err([
			`${transition.id}:${result.variant}: value ${tokenKey(result.value)} is not in ${variant.value.name}`,
		]);
	}
	// Reject sparse arrays or non-JSON result values even when output arcs ignore the result payload.
	tokenKey(result.value);
	return ok(variant);
}
