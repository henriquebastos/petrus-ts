import { bindingProblems, valueOf } from "./binding.ts";
import type { PlaceId, TransitionId } from "./ids.ts";
import type { KeyedMarking, Marking } from "./marking.ts";
import { addTokens, keyedMarking, takeExactTokens } from "./marking.ts";
import type { ArcMovement, Binding, Place, InputArc, OutputArc, PlainTransition, Transition } from "./net.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";
import type { Token, TokenCounts } from "./token.ts";
import { difference, distinctTokens, keyedTokens, materializeTokenList, tokenKey } from "./token.ts";

/** One input place that lacks tokens the binding takes. */
export type Shortfall = { readonly place: PlaceId; readonly missing: readonly Token[] };

/** The values are not a binding of the transition. Each problem is one sentence. */
export type NotABinding = {
	readonly kind: "not-a-binding";
	readonly transition: TransitionId;
	readonly problems: readonly string[];
};

/** The binding is right, but input places lack the tokens it takes. */
export type NotEnabled = {
	readonly kind: "not-enabled";
	readonly transition: TransitionId;
	readonly shortfalls: readonly Shortfall[];
};

/** True when `transition` has no consuming input arcs and can fire only from outside the net. */
export function isSourceTransition(transition: Transition): boolean {
	return transition.inputs.length === 0;
}

/** Escapes `:` and `%` so colon-joined identifiers are total and injective for every JS string. */
export function escapeArcPart(part: string): string {
	return part.replaceAll("%", "%25").replaceAll(":", "%3A");
}

/** Stable unambiguous identifier of the `index`-th consuming input arc of `transition`. */
export function inputArcId(transition: TransitionId, index: number): string {
	return `input:${escapeArcPart(transition)}:${String(index)}`;
}

/**
 * Every enabled binding of `transition` in `marking`, each once. A variable takes its candidate values from the
 * places of the variable input arcs that list it. The order is fixed: variables in declaration order, then values in
 * the order of those arcs and, within a place, in arrival order. An expression input arc's token outside its place's
 * colour set is a bug in the net, so it throws a TypeError. The transition must come from a net with no problems
 * (see `netProblems`).
 */
export function enabledBindings(transition: Transition, marking: Marking): readonly Binding[] {
	return enabledBindingsIn(transition, keyedMarking(marking));
}

/** `enabledBindings` on a keyed marking, so that callers who check many transitions compute each key once. */
export function enabledBindingsIn(transition: Transition, marking: KeyedMarking): readonly Binding[] {
	return enabledBindingsWithArcs(transition, marking).map(({ binding }) => binding);
}

/** Enabled bindings together with their already-evaluated per-arc demands, avoiding duplicate input evaluation. */
export function enabledBindingsWithArcs(
	transition: Transition,
	marking: KeyedMarking,
): readonly { readonly binding: Binding; readonly arcs: readonly ArcMovement[] }[] {
	const partials = Object.keys(transition.variables).reduce<readonly Binding[]>(
		(acc, variable) => {
			const values = candidates(transition, marking, variable);
			return acc.flatMap((partial) => values.map((token) => ({ ...partial, [variable]: token })));
		},
		[{}],
	);
	const enabled: { readonly binding: Binding; readonly arcs: readonly ArcMovement[] }[] = [];
	for (const binding of partials) {
		const checked = checkEnablement(transition, binding, marking.counts);
		if (checked.ok) {
			enabled.push({ binding, arcs: checked.value });
		}
	}
	return enabled;
}

/**
 * Fires the binding element (transition, binding): removes the tokens the input arcs take and adds the tokens the
 * output arcs give. It returns `not-a-binding` or `not-enabled` instead when the binding cannot fire.
 * An arc expression's token outside its place's colour set is a bug in the net, so it throws a TypeError. The
 * transition must come from a net with no problems (see `netProblems`).
 */
export function fire(
	transition: PlainTransition,
	binding: Binding,
	marking: Marking,
): Result<Marking, NotABinding | NotEnabled> {
	const checked = checkEnablement(transition, binding, keyedMarking(marking).counts);
	if (!checked.ok) {
		return checked;
	}
	return ok(produce(transition, binding, consumeArcs(checked.value, marking).marking));
}

/** Evaluate each plain output arc once in both engines. */
export function outputArcTokens(transition: Transition, arc: OutputArc, binding: Binding): readonly Token[] {
	return expressionTokens(arc.place, arc.expression(binding), `${transition.id}: output`);
}

/** Append the output tokens after the tokens already on each place. */
export function produce(transition: PlainTransition, binding: Binding, marking: Marking): Marking {
	return transition.outputs.reduce(
		(next, arc) => addTokens(next, arc.place.id, outputArcTokens(transition, arc, binding)),
		marking,
	);
}

/**
 * Evaluates a binding's input arcs once and checks enablement against `counts`. Returns the per-arc demands on success
 * or the reason the binding cannot fire.
 */
export function checkEnablement(
	transition: Transition,
	binding: Binding,
	counts: (place: PlaceId) => TokenCounts,
): Result<readonly ArcMovement[], NotABinding | NotEnabled> {
	const problems = bindingProblems(transition, binding);
	if (problems.length > 0) {
		return err({ kind: "not-a-binding", transition: transition.id, problems });
	}
	const arcs = inputMovements(transition, binding);
	if (!isSourceTransition(transition) && arcs.length === 0) {
		return err({
			kind: "not-a-binding",
			transition: transition.id,
			problems: [`${transition.id}: consuming transition binding takes no tokens`],
		});
	}
	const failure = shortfallError(transition, demandFromArcs(arcs), counts);
	return failure === undefined ? ok(arcs) : err(failure);
}

/** Consumes `arcs` in order from `marking`, recording the actual FIFO-removed tokens for each arc. */
export function consumeArcs(
	arcs: readonly ArcMovement[],
	marking: Marking,
): { readonly marking: Marking; readonly inputs: readonly ArcMovement[] } {
	let current = marking;
	const inputs: ArcMovement[] = [];
	for (const arc of arcs) {
		const step = takeExactTokens(current, arc.place, arc.tokens);
		current = step.marking;
		inputs.push({ arcId: arc.arcId, place: arc.place, tokens: step.taken });
	}
	return { marking: current, inputs };
}

/** Aggregates per-arc input demands by place in arc order. */
export function demandFromArcs(arcs: readonly ArcMovement[]): ReadonlyMap<PlaceId, readonly Token[]> {
	const demand = new Map<PlaceId, readonly Token[]>();
	for (const arc of arcs) {
		demand.set(arc.place, [...(demand.get(arc.place) ?? []), ...arc.tokens]);
	}
	return demand;
}

function shortfallError(
	transition: Transition,
	demand: ReadonlyMap<PlaceId, readonly Token[]>,
	counts: (place: PlaceId) => TokenCounts,
): NotEnabled | undefined {
	const shortfalls = [...demand]
		.map(([place, wanted]) => ({ place, missing: difference(keyedTokens(wanted), counts(place)) }))
		.filter((shortfall) => shortfall.missing.length > 0);
	return shortfalls.length > 0 ? { kind: "not-enabled", transition: transition.id, shortfalls } : undefined;
}

function candidates(transition: Transition, marking: KeyedMarking, variable: string): readonly Token[] {
	return distinctTokens(
		transition.inputs
			.filter((arc) => arc.variables?.includes(variable) === true)
			.flatMap((arc) => marking.tokens(arc.place.id)),
	);
}

/** Per-arc consumed token movements in arc order, omitting arcs that take no tokens. */
export function inputMovements(transition: Transition, binding: Binding): readonly ArcMovement[] {
	const movements: ArcMovement[] = [];
	for (const [index, arc] of transition.inputs.entries()) {
		const tokens = taken(transition, arc, binding);
		if (tokens.length > 0) {
			movements.push({ arcId: inputArcId(transition.id, index), place: arc.place.id, tokens });
		}
	}
	return movements;
}

function taken(transition: Transition, arc: InputArc, binding: Binding): readonly Token[] {
	return arc.variables !== undefined
		? arc.variables.map((variable) => valueOf(binding, variable))
		: expressionTokens(arc.place, arc.expression(binding), `${transition.id}: input`);
}

/** The tokens of an input or output arc expression. A token outside the place's colour set is a bug in the net. */
export function expressionTokens(place: Place, values: readonly Token[], label: string): readonly Token[] {
	const tokens = materializeTokenList(values, `${label} on ${place.id}`);
	const outside = tokens.filter((token) => !place.colourSet.contains(token));
	if (outside.length > 0)
		throw new TypeError(
			`${label} ${outside.map(tokenKey).join(", ")} on ${place.id} is not in ${place.colourSet.name}`,
		);
	return tokens;
}
