import { bindingProblems } from "./binding.ts";
import type { NotABinding, NotEnabled } from "./fire.ts";
import { fire } from "./fire.ts";
import type { PlaceId, TransitionId } from "./ids.ts";
import type { Marking } from "./marking.ts";
import { addTokens } from "./marking.ts";
import type {
	Binding,
	HandlerResult,
	HandlerResultArc,
	HandlerTransition,
	HandlerVariant,
	Net,
	Transition,
} from "./net.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";
import type { Token } from "./token.ts";
import { tokenKey } from "./token.ts";

/** The result does not match any declared variant of the handler. Each problem is one sentence. */
export type NotAResult = {
	readonly kind: "not-a-result";
	readonly transition: TransitionId;
	readonly problems: readonly string[];
};

/** Projects a handler transition's input side as a zero-output transition for reservation and conflict checks. */
export function asInputTransition<V extends string = string>(handler: HandlerTransition<V>): Transition<V> {
	const { variants: _variants, ...input } = handler;
	return { ...input, guard: (binding) => handler.guard(binding), outputs: [] };
}

/** Every plain transition and projected handler input side in definition order. */
export function allInputTransitions(net: Net): readonly Transition[] {
	return [...net.transitions, ...(net.handlers ?? []).map(asInputTransition)];
}

/**
 * Reserves a handler transition's input tokens without producing outputs. It is equivalent to firing
 * `asInputTransition(handler)` on `marking`.
 */
export function reserveHandler(
	handler: HandlerTransition,
	binding: Binding,
	marking: Marking,
): Result<Marking, NotABinding | NotEnabled> {
	return fire(asInputTransition(handler), binding, marking);
}

/** Lists why `result` cannot complete `handler`. An empty list means the variant and value are valid. */
export function resultProblems(handler: HandlerTransition, result: HandlerResult): readonly string[] {
	const resolved = resolveVariant(handler, result);
	return resolved.ok ? [] : resolved.error;
}

/**
 * Completes a reserved handler transition: checks the binding and result, evaluates the chosen variant's output
 * arcs, and adds their tokens to `marking`. A token outside a place's colour set throws a TypeError.
 */
export function completeHandler(
	handler: HandlerTransition,
	binding: Binding,
	result: HandlerResult,
	marking: Marking,
): Result<Marking, NotABinding | NotAResult> {
	const evaluated = evaluateCompletion(handler, binding, result);
	if (!evaluated.ok) {
		return evaluated;
	}
	return ok(evaluated.value.reduce((next, [place, tokens]) => addTokens(next, place, tokens), marking));
}

export type EvaluatedOutputs = readonly (readonly [PlaceId, readonly Token[]])[];

export function evaluateCompletion(
	handler: HandlerTransition,
	binding: Binding,
	result: HandlerResult,
): Result<EvaluatedOutputs, NotABinding | NotAResult> {
	const bindingIssues = bindingProblems(asInputTransition(handler), binding);
	if (bindingIssues.length > 0) {
		return err({ kind: "not-a-binding", transition: handler.id, problems: bindingIssues });
	}
	const resolved = resolveVariant(handler, result);
	if (!resolved.ok) {
		return err({ kind: "not-a-result", transition: handler.id, problems: resolved.error });
	}
	return ok(
		resolved.value.outputs.map((arc) => [
			arc.place.id,
			resultArcTokens(handler, result.variant, arc, binding, result.value),
		]),
	);
}

function resolveVariant(handler: HandlerTransition, result: HandlerResult): Result<HandlerVariant, readonly string[]> {
	const variant = Object.hasOwn(handler.variants, result.variant) ? handler.variants[result.variant] : undefined;
	if (variant === undefined) {
		return err([`${handler.id}: unknown variant ${result.variant}`]);
	}
	if (!variant.value.contains(result.value)) {
		return err([`${handler.id}:${result.variant}: value ${tokenKey(result.value)} is not in ${variant.value.name}`]);
	}
	return ok(variant);
}

function resultArcTokens(
	handler: HandlerTransition,
	variantName: string,
	arc: HandlerResultArc,
	binding: Binding,
	value: Token,
): readonly Token[] {
	const tokens = arc.expression(binding, value);
	const outside = tokens.filter((token) => !arc.place.colourSet.contains(token));
	if (outside.length > 0) {
		throw new TypeError(
			`${handler.id}:${variantName}: output ${outside.map(tokenKey).join(", ")} on ${arc.place.id} is not in ${arc.place.colourSet.name}`,
		);
	}
	return tokens;
}
