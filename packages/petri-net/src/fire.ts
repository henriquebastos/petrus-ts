import { bindingArcs, normalizedBindingProblems, valueOf } from "./binding.ts";
import type { PlaceId, TransitionId } from "./ids.ts";
import type { KeyedMarking, Marking } from "./marking.ts";
import { addTokens, keyedMarking, takeExactTokens } from "./marking.ts";
import type { ArcMovement, TestEvidence, Binding, Place, InputArc, PlainTransition, Transition } from "./net.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";
import type { Token, TokenCounts } from "./token.ts";
import {
	difference,
	distinctTokens,
	keyedTokens,
	materializeBinding,
	materializeTokenList,
	tokenKey,
} from "./token.ts";

/** One input place that lacks tokens the binding takes. */
export type Shortfall = { readonly place: PlaceId; readonly missing: readonly Token[] };

/** The values are not a binding of the transition. Each problem is one sentence. */
export type NotABinding = {
	readonly kind: "not-a-binding";
	readonly transition: TransitionId;
	readonly problems: readonly string[];
};

/** The marking lacks required tokens or holds tokens that block the binding. */
export type NotEnabled = {
	readonly kind: "not-enabled";
	readonly transition: TransitionId;
	readonly shortfalls: readonly Shortfall[];
	/** Present only when at least one token blocks the binding. */
	readonly inhibited?: readonly { readonly place: PlaceId; readonly token: Token }[];
};

/** True when `transition` has no incoming arcs and can fire only from outside the net. */
export function isSourceTransition(transition: Transition): boolean {
	const { inputs, reads = [], inhibitors = [] } = transition;
	return inputs.length === 0 && reads.length === 0 && inhibitors.length === 0;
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
 * places of the variable input and read arcs that list it. The order is fixed: variables in declaration order, then values in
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

export type EvaluatedInputs = { readonly arcs: readonly ArcMovement[]; readonly tests: readonly TestEvidence[] };

/** Enabled bindings together with their already-evaluated per-arc demands, avoiding duplicate input evaluation. */
export function enabledBindingsWithArcs(
	transition: Transition,
	marking: KeyedMarking,
): readonly (EvaluatedInputs & { readonly binding: Binding })[] {
	const partials = Object.keys(transition.variables).reduce<readonly Binding[]>(
		(acc, variable) => {
			const values = candidates(transition, marking, variable);
			return acc.flatMap((partial) => values.map((token) => ({ ...partial, [variable]: token })));
		},
		[{}],
	);
	const enabled: (EvaluatedInputs & { readonly binding: Binding })[] = [];
	for (const binding of partials) {
		const checked = checkEnablement(transition, binding, marking.counts);
		if (checked.ok) {
			enabled.push({ binding, ...checked.value });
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
	const normalized = materializeBinding(binding, transition.id);
	const checked = checkEnablement(transition, normalized, keyedMarking(marking).counts);
	if (!checked.ok) {
		return checked;
	}
	const consumed = consumeArcs(checked.value.arcs, marking);
	return ok(applyOutputs(consumed.marking, plainOutputs(transition, normalized)));
}

export type Output = Pick<ArcMovement, "place" | "tokens">;

/** In a synchronous step only plain transitions can produce tokens. */
export function plainOutputs(transition: Transition, binding: Binding): readonly Output[] {
	return Array.from((transition.outputs ?? []).values(), (arc) => ({
		place: arc.place.id,
		tokens: expressionTokens(arc.place, arc.expression(binding), transition.id + ": output"),
	}));
}

export function applyOutputs(marking: Marking, outputs: readonly Output[]): Marking {
	return outputs.reduce((next, { place, tokens }) => addTokens(next, place, tokens), marking);
}

/**
 * Evaluates a binding's input arcs once and checks enablement against `counts`. Returns the per-arc demands on success
 * or the reason the binding cannot fire.
 */
export function checkEnablement(
	transition: Transition,
	binding: Binding,
	counts: (place: PlaceId) => TokenCounts,
): Result<EvaluatedInputs, NotABinding | NotEnabled> {
	const problems = normalizedBindingProblems(transition, binding);
	if (problems.length > 0) {
		return err({ kind: "not-a-binding", transition: transition.id, problems });
	}
	const arcs = normalizedInputMovements(transition, binding);
	if (!isSourceTransition(transition) && arcs.length === 0) {
		return err({
			kind: "not-a-binding",
			transition: transition.id,
			problems: [`${transition.id}: consuming transition binding takes no tokens`],
		});
	}
	const tests = testEvidence(transition, binding);
	const failure = shortfallError(transition, { arcs, tests }, counts);
	return failure === undefined ? ok({ arcs, tests }) : err(failure);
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
	{ arcs, tests }: EvaluatedInputs,
	counts: (place: PlaceId) => TokenCounts,
): NotEnabled | undefined {
	const reads = tests.filter((test) => test.kind === "read");
	const shortfalls = [...demandFromArcs([...arcs, ...reads])]
		.map(([place, wanted]) => ({ place, missing: difference(keyedTokens(wanted), counts(place)) }))
		.filter((shortfall) => shortfall.missing.length > 0);
	const inhibited = tests
		.filter((test) => test.kind === "inhibitor")
		.flatMap(({ place, tokens }) =>
			tokens.filter((token) => counts(place).has(tokenKey(token))).map((token) => ({ place, token })),
		);
	if (inhibited.length > 0) {
		return { kind: "not-enabled", transition: transition.id, shortfalls, inhibited };
	}
	return shortfalls.length > 0 ? { kind: "not-enabled", transition: transition.id, shortfalls } : undefined;
}

function candidates(transition: Transition, marking: KeyedMarking, variable: string): readonly Token[] {
	return distinctTokens(
		bindingArcs(transition)
			.filter((arc) => arc.variables?.includes(variable) === true)
			.flatMap((arc) => marking.tokens(arc.place.id)),
	);
}

/** Per-arc consumed token movements in arc order, omitting arcs that take no tokens. */
export function inputMovements(transition: Transition, binding: Binding): readonly ArcMovement[] {
	return normalizedInputMovements(transition, materializeBinding(binding, transition.id));
}

export function normalizedInputMovements(transition: Transition, binding: Binding): readonly ArcMovement[] {
	const movements: ArcMovement[] = [];
	for (const [index, arc] of transition.inputs.entries()) {
		const tokens = taken(transition, arc, binding, "input");
		if (tokens.length > 0) {
			movements.push({ arcId: inputArcId(transition.id, index), place: arc.place.id, tokens });
		}
	}
	return movements;
}

/** The stable identifier of a read or inhibitor arc in declaration order. */
export function testArcId(transition: TransitionId, kind: TestEvidence["kind"], index: number): string {
	return kind + ":" + escapeArcPart(transition) + ":" + String(index);
}

export function testEvidence(transition: Transition, binding: Binding): readonly TestEvidence[] {
	function evaluate(kind: TestEvidence["kind"], arcs: readonly InputArc[]): TestEvidence[] {
		return Array.from(arcs.values(), (arc, index) => ({
			arcId: testArcId(transition.id, kind, index),
			kind,
			place: arc.place.id,
			tokens: taken(transition, arc, binding, kind),
		}));
	}
	return [...evaluate("read", transition.reads ?? []), ...evaluate("inhibitor", transition.inhibitors ?? [])];
}
function taken(
	transition: Transition,
	arc: InputArc,
	binding: Binding,
	side: "input" | "read" | "inhibitor",
): readonly Token[] {
	return arc.variables !== undefined
		? Array.from(arc.variables.values(), (variable) => valueOf(binding, variable))
		: expressionTokens(arc.place, arc.expression(binding), `${transition.id}: ${side}`);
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
