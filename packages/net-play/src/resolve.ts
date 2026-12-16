import type { Diagnostic, Literal, LoweredNet, Name, Span, Term } from "@petrus/net-text";
import { tokenText } from "@petrus/net-text";
import type { Binding, ColourSet, Net, PlaceId, Token, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { BindingTerm, Condition, PlayDocument, PlayStatement } from "./document.ts";

/** An `expect` condition with its places and transitions found in the net. */
export type ResolvedCondition =
	| { readonly kind: "holds"; readonly place: PlaceId; readonly tokens: readonly Token[] }
	| { readonly kind: "empty"; readonly place: PlaceId }
	| { readonly kind: "count"; readonly place: PlaceId; readonly count: number }
	| { readonly kind: "enabled" | "not enabled"; readonly transitions: readonly Transition[] }
	| { readonly kind: "quiescent" };

/** A step with its places, transitions and tokens found in the net. */
export type ResolvedStep =
	| { readonly kind: "fire"; readonly transition: Transition; readonly binding: Binding; readonly span: Span }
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
 * Finds each place, transition, variable and token of the steps in the net, or lists every problem: PL104 (a second
 * `play` or `net` line), PL105 (a variable with two values), PL202 (an unknown place), PL203 (an unknown
 * transition), PL207 (a token outside its colour set), PL209 (an unknown variable) and PL210 (a term that is not a
 * token).
 */
export function resolvePlay(
	document: PlayDocument,
	{ analysisNet, placeAliases, whyNotIn }: LoweredNet,
): { readonly steps: readonly ResolvedStep[]; readonly problems: readonly Diagnostic[] } {
	const resolution: Resolution = { net: analysisNet, placeAliases, whyNotIn, problems: [] };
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

/**
 * The step in the net, or `undefined` for a header line or a step with a name that is not in the net. A step with
 * a wrong token is still resolved, as its problem stops the play before it runs.
 */
const stepResolvers: { readonly [K in PlayStatement["kind"]]: StepResolver<K> } = {
	play: () => undefined,
	net: () => undefined,
	fire: (resolution, step) => resolveFire(resolution, step.transition, step.binding, step.span),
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
	const transition = findTransition(resolution, name);
	if (transition === undefined) {
		return undefined;
	}
	const binding = new Map<string, Token>();
	for (const { variable, value } of terms) {
		const colourSet = variableColourSet(resolution, transition, variable, binding);
		if (colourSet !== undefined) {
			// A value outside the colour set is kept too, so a second value of the variable is found.
			inColourSet(resolution, value, colourSet, `variable ${variable.text}`);
			binding.set(variable.text, value.token);
		}
	}
	return { kind: "fire", transition, binding: Object.fromEntries(binding), span };
}

function variableColourSet(
	resolution: Resolution,
	transition: Transition,
	variable: Name,
	binding: ReadonlyMap<string, Token>,
): ColourSet | undefined {
	const colourSet = Object.hasOwn(transition.variables, variable.text)
		? transition.variables[variable.text]
		: undefined;
	if (colourSet === undefined) {
		const names = Object.keys(transition.variables);
		const known = names.length === 0 ? "none" : names.join(", ");
		resolution.problems.push(
			problem("PL209", `${transition.id} has no variable ${variable.text}; its variables: ${known}`, variable.span),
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
): ResolvedCondition | undefined {
	const transitions = names.map((name) => findTransition(resolution, name));
	return { kind, transitions: transitions.flatMap((transition) => transition ?? []) };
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

function findTransition(resolution: Resolution, name: Name): Transition | undefined {
	const transition = resolution.net.transitions.find(({ id }) => id === transitionId(name.text));
	if (transition === undefined) {
		resolution.problems.push(problem("PL203", `transition ${name.text} is not in the net`, name.span));
	}
	return transition;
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
