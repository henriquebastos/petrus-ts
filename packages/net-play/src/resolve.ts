import type { Diagnostic, Literal, LoweredNet, Name, Span, Term } from "@petrus/net-text";
import { tokenText } from "@petrus/net-text";
import type {
	Binding,
	ColourSet,
	Net,
	PlaceId,
	PlainTransition,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { isHandlerTransition, isSourceTransition, placeId, transitionId, variantsOf } from "@petrus/petri-net";
import type { BindingTerm, Condition, PlayDocument, PlayStatement } from "./document.ts";

/** An `expect` condition with its places, transitions, and handlers found in the net. */
export type ResolvedCondition =
	| { readonly kind: "holds"; readonly place: PlaceId; readonly tokens: readonly Token[] }
	| { readonly kind: "empty"; readonly place: PlaceId }
	| { readonly kind: "count"; readonly place: PlaceId; readonly count: number }
	| { readonly kind: "in-flight-empty"; readonly handler: TransitionId }
	| { readonly kind: "in-flight-count"; readonly handler: TransitionId; readonly count: number }
	| { readonly kind: "enabled" | "not enabled"; readonly transitions: readonly TransitionId[] }
	| { readonly kind: "quiescent" };

/** A step with its places, transitions, variants and tokens found in the net. */
export type ResolvedStep =
	| { readonly kind: "fire"; readonly transition: PlainTransition; readonly binding: Binding; readonly span: Span }
	| { readonly kind: "reserve"; readonly handler: Transition; readonly binding: Binding; readonly span: Span }
	| {
			readonly kind: "complete";
			readonly handler: Transition;
			readonly variant: string;
			readonly binding: Binding;
			readonly value: Token;
			readonly span: Span;
	  }
	| { readonly kind: "inject"; readonly place: PlaceId; readonly tokens: readonly Token[]; readonly span: Span }
	| { readonly kind: "expect"; readonly condition: ResolvedCondition; readonly span: Span };

type Resolution = {
	readonly net: Net;
	readonly placeAliases: ReadonlyMap<PlaceId, PlaceId>;
	readonly whyNotIn: LoweredNet["whyNotIn"];
	readonly problems: Diagnostic[];
};

function problem(code: string, message: string, span: Span): Diagnostic {
	return { code, severity: "error", message, span, details: [] };
}

/**
 * Finds each place, transition, handler, variant, variable and token of the steps in the net, or lists every problem:
 * PL104, PL105, PL202, PL203, PL207, PL209 and PL210.
 */
export function resolvePlay(
	document: PlayDocument,
	{ net, placeAliases, whyNotIn }: LoweredNet,
): { readonly steps: readonly ResolvedStep[]; readonly problems: readonly Diagnostic[] } {
	const resolution: Resolution = { net, placeAliases, whyNotIn, problems: [] };
	for (const kind of ["play", "net"] as const) {
		for (const { span } of document.statements.filter((statement) => statement.kind === kind).slice(1)) {
			resolution.problems.push(problem("PL104", `the file has a second ${kind} line`, span));
		}
	}
	const steps = document.statements.flatMap((statement) => resolveStep(resolution, statement) ?? []);
	return { steps, problems: resolution.problems };
}

type StatementOf<K extends PlayStatement["kind"]> = Extract<PlayStatement, { readonly kind: K }>;

type StepResolver<K extends PlayStatement["kind"]> = (
	resolution: Resolution,
	statement: StatementOf<K>,
) => ResolvedStep | undefined;

const stepResolvers: { readonly [K in PlayStatement["kind"]]: StepResolver<K> } = {
	play: () => undefined,
	net: () => undefined,
	fire: (resolution, step) => resolveFire(resolution, step.transition, step.binding, step.span),
	reserve: (resolution, step) => resolveReserve(resolution, step.transition, step.binding, step.span),
	complete: (resolution, step) => resolveComplete(resolution, step),
	inject: (resolution, step) => resolveInject(resolution, step.place, step.tokens, step.span),
	expect: (resolution, step) => withSpan(resolveCondition(resolution, step.condition), step.span),
};

function resolveStep<K extends PlayStatement["kind"]>(
	resolution: Resolution,
	statement: StatementOf<K>,
): ResolvedStep | undefined {
	const resolver: StepResolver<K> = stepResolvers[statement.kind];
	return resolver(resolution, statement);
}

function withSpan(condition: ResolvedCondition | undefined, span: Span): ResolvedStep | undefined {
	return condition === undefined ? undefined : { kind: "expect", condition, span };
}

function resolveFire(
	resolution: Resolution,
	name: Name,
	terms: readonly BindingTerm[],
	span: Span,
): ResolvedStep | undefined {
	const transition = findPlainTransition(resolution, name);
	if (transition === undefined) {
		return undefined;
	}
	return {
		kind: "fire",
		transition,
		binding: resolveBinding(resolution, transition.id, transition.variables, terms),
		span,
	};
}

function resolveReserve(
	resolution: Resolution,
	name: Name,
	terms: readonly BindingTerm[],
	span: Span,
): ResolvedStep | undefined {
	const transition = findConsumingTransition(resolution, name);
	if (transition === undefined) {
		return undefined;
	}
	return {
		kind: "reserve",
		handler: transition,
		binding: resolveBinding(resolution, transition.id, transition.variables, terms),
		span,
	};
}

function resolveComplete(resolution: Resolution, step: StatementOf<"complete">): ResolvedStep | undefined {
	const transition = findTransition(resolution, step.transition);
	if (transition === undefined) {
		return undefined;
	}
	const variants = variantsOf(transition);
	const variant = Object.hasOwn(variants, step.variant.text) ? variants[step.variant.text] : undefined;
	if (variant === undefined) {
		const known = Object.keys(variants).join(", ");
		resolution.problems.push(
			problem(
				"PL203",
				`transition ${transition.id} has no variant ${step.variant.text}; its variants: ${known}`,
				step.variant.span,
			),
		);
		return undefined;
	}
	const binding = resolveBinding(resolution, transition.id, transition.variables, step.binding);
	const literal: Literal = step.value ?? { token: null, span: step.variant.span };
	inColourSet(resolution, literal, variant.value, `variant ${step.variant.text} of ${transition.id}`);
	return {
		kind: "complete",
		handler: transition,
		variant: step.variant.text,
		binding,
		value: literal.token,
		span: step.span,
	};
}

function resolveBinding(
	resolution: Resolution,
	id: TransitionId,
	variables: Readonly<Record<string, ColourSet>>,
	terms: readonly BindingTerm[],
): Binding {
	const binding = new Map<string, Token>();
	for (const { variable, value } of terms) {
		const colourSet = variableColourSet(resolution, id, variables, variable, binding);
		if (colourSet !== undefined) {
			inColourSet(resolution, value, colourSet, `variable ${variable.text}`);
			binding.set(variable.text, value.token);
		}
	}
	return Object.fromEntries(binding);
}

function variableColourSet(
	resolution: Resolution,
	id: TransitionId,
	variables: Readonly<Record<string, ColourSet>>,
	variable: Name,
	binding: ReadonlyMap<string, Token>,
): ColourSet | undefined {
	const colourSet = Object.hasOwn(variables, variable.text) ? variables[variable.text] : undefined;
	if (colourSet === undefined) {
		const names = Object.keys(variables);
		const known = names.length === 0 ? "none" : names.join(", ");
		resolution.problems.push(
			problem("PL209", `${id} has no variable ${variable.text}; its variables: ${known}`, variable.span),
		);
	} else if (binding.has(variable.text)) {
		resolution.problems.push(problem("PL105", `variable ${variable.text} has a second value`, variable.span));
		return undefined;
	}
	return colourSet;
}

function resolveInject(
	resolution: Resolution,
	name: Name,
	terms: readonly Term[],
	span: Span,
): ResolvedStep | undefined {
	const place = findPlace(resolution, name);
	const tokens = placeTokens(resolution, place, terms);
	return place === undefined ? undefined : { kind: "inject", place, tokens, span };
}

type ConditionOf<K extends Condition["kind"]> = Extract<Condition, { readonly kind: K }>;

type Resolver<K extends Condition["kind"]> = (
	resolution: Resolution,
	condition: ConditionOf<K>,
) => ResolvedCondition | undefined;

const resolvers: { readonly [K in Condition["kind"]]: Resolver<K> } = {
	holds: (resolution, condition) => {
		const place = findPlace(resolution, condition.place);
		const tokens = placeTokens(resolution, place, condition.tokens);
		return place === undefined ? undefined : { kind: "holds", place, tokens };
	},
	empty: (resolution, condition) => withPlace(findPlace(resolution, condition.place), condition),
	count: (resolution, condition) => withPlace(findPlace(resolution, condition.place), condition),
	"in-flight-empty": (resolution, condition) => {
		const transition = findConsumingTransition(resolution, condition.handler);
		return transition === undefined ? undefined : { kind: "in-flight-empty", handler: transition.id };
	},
	"in-flight-count": (resolution, condition) => {
		const transition = findConsumingTransition(resolution, condition.handler);
		return transition === undefined
			? undefined
			: { kind: "in-flight-count", handler: transition.id, count: condition.count };
	},
	enabled: (resolution, condition) => withTransitions(resolution, condition.kind, condition.transitions),
	"not enabled": (resolution, condition) => withTransitions(resolution, condition.kind, condition.transitions),
	quiescent: (_resolution, condition) => condition,
};

function resolveCondition<K extends Condition["kind"]>(
	resolution: Resolution,
	condition: ConditionOf<K>,
): ResolvedCondition | undefined {
	const resolver: Resolver<K> = resolvers[condition.kind];
	return resolver(resolution, condition);
}

function withPlace(
	place: PlaceId | undefined,
	condition: Extract<Condition, { kind: "empty" | "count" }>,
): ResolvedCondition | undefined {
	return place === undefined ? undefined : { ...condition, place };
}

function withTransitions(
	resolution: Resolution,
	kind: "enabled" | "not enabled",
	names: readonly Name[],
): ResolvedCondition {
	const transitions = names.map((name) => findAnyTransition(resolution, name));
	return { kind, transitions: transitions.flatMap((id) => (id === undefined ? [] : [id])) };
}

function findPlace(resolution: Resolution, name: Name): PlaceId | undefined {
	const id = placeId(name.text);
	const canonical = resolution.placeAliases.get(id) ?? id;
	const place = resolution.net.places.find((candidate) => candidate.id === canonical);
	if (place === undefined) {
		resolution.problems.push(problem("PL202", `place ${name.text} is not in the net`, name.span));
	}
	return place?.id;
}

function findPlainTransition(resolution: Resolution, name: Name): PlainTransition | undefined {
	const transition = findTransition(resolution, name);
	if (transition === undefined) return undefined;
	if (isHandlerTransition(transition)) {
		const message = isSourceTransition(transition)
			? `${name.text} is a typed source; use complete [${name.text}] <variant>`
			: `${name.text} is a handler; use reserve [${name.text}] and complete [${name.text}] <variant>`;
		resolution.problems.push(problem("PL203", message, name.span));
		return undefined;
	}
	return transition;
}

function findTransition(resolution: Resolution, name: Name): Transition | undefined {
	const id = transitionId(name.text);
	const transition = resolution.net.transitions.find((candidate) => candidate.id === id);
	if (transition === undefined) {
		resolution.problems.push(problem("PL203", `transition ${name.text} is not in the net`, name.span));
	}
	return transition;
}

function findConsumingTransition(resolution: Resolution, name: Name): Transition | undefined {
	const transition = findTransition(resolution, name);
	if (transition !== undefined && isSourceTransition(transition)) {
		resolution.problems.push(
			problem("PL203", `source ${name.text} has no in-flight activations; fire or complete it directly`, name.span),
		);
		return undefined;
	}
	return transition;
}

function findAnyTransition(resolution: Resolution, name: Name): TransitionId | undefined {
	return findTransition(resolution, name)?.id;
}

/** The tokens of the terms, each as many times as its count, when each one is a token of the place's colour set. */
function placeTokens(resolution: Resolution, place: PlaceId | undefined, terms: readonly Term[]): readonly Token[] {
	const colourSet = resolution.net.places.find(({ id }) => id === place)?.colourSet;
	return terms.flatMap((term) => termTokens(resolution, term, colourSet, place));
}

function termTokens(
	resolution: Resolution,
	{ value, count, span }: Term,
	colourSet: ColourSet | undefined,
	place: PlaceId | undefined,
): readonly Token[] {
	if (value.kind !== "token") {
		const what = value.kind === "variable" ? `${value.name} is a name` : "an expression is not a token";
		resolution.problems.push(problem("PL210", `${what}; a play names tokens, such as "a", 1 or ()`, span));
		// Stryker disable next-line ArrayDeclaration: this problem stops the play before it runs, so no one reads the tokens
		return [];
	}
	if (colourSet !== undefined) {
		inColourSet(resolution, { token: value.token, span }, colourSet, `place ${String(place)}`);
	}
	return Array.from({ length: count }, () => value.token);
}

function inColourSet(resolution: Resolution, { token, span }: Literal, colourSet: ColourSet, of: string): boolean {
	const contains = colourSet.contains(token);
	if (!contains) {
		const reason = resolution.whyNotIn(colourSet, token);
		const message = `token ${tokenText(token)} is not in ${colourSet.name}, the colour set of ${of}`;
		resolution.problems.push(problem("PL207", reason === undefined ? message : `${message}: ${reason}`, span));
	}
	return contains;
}
