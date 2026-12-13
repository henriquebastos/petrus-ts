import type {
	Binding,
	ColourSet,
	InputArc,
	Marking,
	Net,
	OutputArc,
	Place,
	PlaceId,
	Result,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { err, ok, placeId, transitionId } from "@petrus/petri-net";
import type { ColourSets } from "./colours.ts";
import { declareColourSets, unit, unknownColour, withReason } from "./colours.ts";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type { ChainArc, ChainNode, Expression, Name, NetDocument, Statement, Term, WeightedPlace } from "./document.ts";
import type { Condition, Lowered, LoweredExpression, ResultCheck, VariableValues } from "./expressions.ts";
import { always, lowerExpression } from "./expressions.ts";
import { tokenText } from "./token-text.ts";

/** A place invariant of the file: the sum of each weight times the tokens on its place is `constant`. */
export type DeclaredInvariant = {
	readonly name: string;
	readonly weights: Readonly<Record<PlaceId, number>>;
	readonly constant: number;
	readonly span: Span;
};

/** Where each part of the net is in the source, so a finding about the net can point at the text. */
export type NetSources = {
	/** The `net` line, or the start of the file when it has none. */
	readonly net: Span;
	/** The declaration of each place, or its first use. */
	readonly places: ReadonlyMap<PlaceId, Span>;
	/** The first use of each transition. */
	readonly transitions: ReadonlyMap<TransitionId, Span>;
	/** The `final` line, when the file has one. */
	readonly final: Span | undefined;
};

/** A net file as a `Net` of `petri-net`, with its initial marking, its facts and their places in the source. */
export type LoweredNet = {
	readonly name: string;
	readonly net: Net;
	readonly initial: Marking;
	/**
	 * The final markings: a marking meets an alternative when each of its places holds a token and every other place
	 * is empty. `undefined` when the file has none.
	 */
	readonly finals: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants: readonly DeclaredInvariant[];
	/**
	 * The incidence matrix, with each token counted as 1: for each transition, how many tokens one occurrence adds to
	 * each place it has an arc with, negative for the tokens it takes. `@petrus/net-analysis` proves invariants with it.
	 */
	readonly incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly sources: NetSources;
	/**
	 * Why a token is not in a colour set of the net, beyond "it is not in C": for a record colour set, the field that
	 * is wrong. `undefined` when there is no more to say.
	 */
	readonly whyNotIn: (colourSet: ColourSet, token: Token) => string | undefined;
};

/** Whether a variable or token of colour set `one` fits a place of colour set `other`. */
function agrees(one: ColourSet, other: ColourSet): boolean {
	return one === other || one === unknownColour || other === unknownColour;
}

const startOfFile: Span = { start: 0, end: 0, line: 1, column: 1 };

type PlaceEntry = { readonly place: Place; readonly span: Span };

type ArcDraft = ChainArc & { readonly place: Place };

type GuardStatement = Extract<Statement, { kind: "guard" }>;

type TransitionDraft = {
	readonly name: Name;
	readonly incoming: ArcDraft[];
	readonly outputs: ArcDraft[];
	guard: GuardStatement | undefined;
};

type Lowering = {
	readonly problems: Diagnostic[];
	/** The colour sets and their values, so lowering can evaluate each expression for each binding. */
	readonly colours: ColourSets;
	readonly places: Map<string, PlaceEntry>;
	readonly transitions: Map<string, TransitionDraft>;
};

/**
 * Builds the net of a parsed file, or lists every error in it. One colour set object stands for each declaration,
 * because `netProblems` compares colour sets by identity. Each variable gets the colour set of the places that bind it.
 * Lowering checks guards, output expressions and inhibitor expressions for each binding.
 */
export function lowerNet(document: NetDocument): Result<LoweredNet, readonly Diagnostic[]> {
	const problems: Diagnostic[] = [];
	const colourStatements = document.statements.filter(
		(statement): statement is Extract<Statement, { kind: "colour" | "record" }> =>
			statement.kind === "colour" || statement.kind === "record",
	);
	const lowering: Lowering = {
		problems,
		colours: declareColourSets(colourStatements, problems),
		places: new Map(),
		transitions: new Map(),
	};
	const header = statementsOf(document, "net");
	declarePlaces(lowering, statementsOf(document, "place"));
	const chains = statementsOf(document, "chain");
	for (const { nodes } of chains) {
		declareNodes(lowering, nodes);
	}
	for (const { nodes, arcs } of chains) {
		connectChain(lowering, nodes, arcs);
	}
	declareGuards(lowering, statementsOf(document, "guard"));
	const transitions = [...lowering.transitions.values()].map((draft) => lowerTransition(lowering, draft));
	const lowered: LoweredNet = {
		name: nameOf(header),
		net: { places: [...lowering.places.values()].map(({ place }) => place), transitions },
		initial: lowerMarking(lowering, statementsOf(document, "marking")),
		finals: lowerFinals(lowering, statementsOf(document, "final")),
		invariants: lowerInvariants(lowering, statementsOf(document, "invariant")),
		incidence: new Map(
			[...lowering.transitions.values()].map((draft) => [transitionId(draft.name.text), changes(draft)]),
		),
		sources: sourcesOf(lowering, header, statementsOf(document, "final")),
		whyNotIn: (colourSet, token) => lowering.colours.reasons.get(colourSet)?.(token),
	};
	duplicates(
		lowering,
		"net line",
		header.slice(1).map(({ name }) => name.span),
	);
	return lowering.problems.length === 0
		? ok(lowered)
		: err(lowering.problems.toSorted((one, other) => one.span.start - other.span.start));
}

function statementsOf<K extends Statement["kind"]>(document: NetDocument, kind: K): Extract<Statement, { kind: K }>[] {
	return document.statements.filter(
		(statement): statement is Extract<Statement, { kind: K }> => statement.kind === kind,
	);
}

function nameOf(header: readonly Extract<Statement, { kind: "net" }>[]): string {
	return header[0]?.name.text ?? "net";
}

function sourcesOf(
	lowering: Lowering,
	header: readonly Extract<Statement, { kind: "net" }>[],
	finals: readonly Extract<Statement, { kind: "final" }>[],
): NetSources {
	return {
		net: header[0]?.span ?? startOfFile,
		places: new Map([...lowering.places.values()].map(({ place, span }) => [place.id, span])),
		transitions: new Map([...lowering.transitions.values()].map(({ name }) => [transitionId(name.text), name.span])),
		final: finals[0]?.span,
	};
}

function declarePlaces(lowering: Lowering, statements: readonly Extract<Statement, { kind: "place" }>[]): void {
	for (const { place, colour, span } of statements) {
		const colourSet = lowering.colours.byName.get(colour.text);
		if (colourSet === undefined) {
			lowering.problems.push(error("PT202", `colour set ${colour.text} is not declared`, colour.span));
		}
		if (lowering.places.has(place.text)) {
			lowering.problems.push(error("PT201", `place ${place.text} is declared twice`, place.span));
		}
		lowering.places.set(place.text, {
			place: { id: placeId(place.text), colourSet: colourSet ?? unknownColour },
			span,
		});
	}
}

/** Adds the places that no `place` line declares, with colour set UNIT, and the transitions, in order of first use. */
function declareNodes(lowering: Lowering, nodes: readonly ChainNode[]): void {
	for (const { kind, name } of nodes) {
		if (kind === "place") {
			declareUnitPlace(lowering, name);
		} else {
			declareTransition(lowering, name);
		}
	}
}

function declareUnitPlace(lowering: Lowering, name: Name): void {
	if (!lowering.places.has(name.text)) {
		lowering.places.set(name.text, { place: { id: placeId(name.text), colourSet: unit }, span: name.span });
	}
}

function declareTransition(lowering: Lowering, name: Name): void {
	if (!lowering.transitions.has(name.text)) {
		lowering.transitions.set(name.text, { name, incoming: [], outputs: [], guard: undefined });
	}
}

function connectChain(lowering: Lowering, nodes: readonly ChainNode[], arcs: readonly ChainArc[]): void {
	arcs.forEach((arc, index) => {
		const from = nodes[index];
		const to = nodes[index + 1];
		if (from !== undefined && to !== undefined) {
			connect(lowering, from, to, arc);
		}
	});
}

function connect(lowering: Lowering, from: ChainNode, to: ChainNode, arc: ChainArc): void {
	const problem = directionProblem(from, to, arc);
	if (problem !== undefined) {
		lowering.problems.push(problem);
		return;
	}
	if (from.kind === "place") {
		addArc(lowering.places.get(from.name.text), lowering.transitions.get(to.name.text)?.incoming, arc);
	} else {
		addArc(lowering.places.get(to.name.text), lowering.transitions.get(from.name.text)?.outputs, arc);
	}
}

function directionProblem(from: ChainNode, to: ChainNode, arc: ChainArc): Diagnostic | undefined {
	if (arc.mode !== "ordinary" && (from.kind !== "place" || to.kind !== "transition")) {
		return error("PT216", "a read or inhibitor arc goes from a place to a transition", arc.span);
	}
	if (from.kind === to.kind) {
		return error("PT203", `an arc must join a place and a transition, not two ${from.kind}s`, arc.span);
	}
	return undefined;
}

/** Each node of a chain is declared before this runs. */
function addArc(entry: PlaceEntry | undefined, arcs: ArcDraft[] | undefined, arc: ChainArc): void {
	const inscription = arc.inscription.length === 0 ? [unitTerm(arc.span)] : arc.inscription;
	if (entry !== undefined) {
		arcs?.push({ ...arc, place: entry.place, inscription });
	}
}

function unitTerm(span: Span): Term {
	return { count: 1, value: { kind: "token", token: null }, span };
}

function declareGuards(lowering: Lowering, statements: readonly GuardStatement[]): void {
	for (const statement of statements) {
		const { text, span } = statement.transition;
		const draft = lowering.transitions.get(text);
		if (draft === undefined) {
			lowering.problems.push(error("PT208", `transition ${text} is not in the net`, span));
		} else if (draft.guard === undefined) {
			draft.guard = statement;
		} else {
			lowering.problems.push(error("PT201", `transition ${text} has a second guard`, statement.span));
		}
	}
}

function lowerTransition(lowering: Lowering, draft: TransitionDraft): Transition {
	const bindingArcs = draft.incoming.filter(({ mode }) => mode !== "inhibit");
	const variables = inputVariables(lowering, bindingArcs);
	for (const arc of [...draft.incoming, ...draft.outputs]) {
		checkTokens(lowering, arc.place, arc.inscription);
	}
	for (const arc of bindingArcs) {
		const where =
			arc.mode === "read"
				? "a read arc tests tokens or binds variables"
				: "an input arc takes tokens or binds variables";
		refuseExpressions(lowering, arc.inscription, where);
	}
	const inhibitors = draft.incoming.filter(({ mode }) => mode === "inhibit");
	for (const arc of [...draft.outputs, ...inhibitors]) {
		checkExpressionArc(lowering, draft.name.text, variables, arc);
	}
	const values: VariableValues = new Map(
		[...variables].map(([name, colourSet]) => [name, lowering.colours.values.get(colourSet) ?? []]),
	);
	const condition = lowerGuard(lowering, draft.guard, values);
	return {
		id: transitionId(draft.name.text),
		variables: Object.fromEntries(variables),
		guard: condition.holds,
		inputs: draft.incoming.filter(({ mode }) => mode === "ordinary").flatMap(inputArcs),
		reads: draft.incoming.filter(({ mode }) => mode === "read").flatMap(inputArcs),
		inhibitors: inhibitors.map((arc) => outputArc(lowering, arc, { values, condition })),
		outputs: draft.outputs.map((arc) => outputArc(lowering, arc, { values, condition })),
	};
}

function refuseCounts(lowering: Lowering, terms: readonly Term[]): void {
	for (const term of terms) {
		if (term.countSpan !== undefined || term.count !== 1) {
			lowering.problems.push(
				error("PT217", "an inhibitor arc tests whether a token is there, so a count has no meaning", term.span),
			);
		}
	}
}

/** Each ordinary term moves `count` tokens. Read and inhibitor arcs move none. */
function changes({ incoming, outputs }: TransitionDraft): ReadonlyMap<PlaceId, number> {
	const change = new Map<PlaceId, number>();
	const add = ({ place, inscription }: ArcDraft, sign: number): void => {
		const count = inscription.reduce((sum, term) => sum + term.count, 0);
		change.set(place.id, (change.get(place.id) ?? 0) + sign * count);
	};
	for (const arc of incoming) {
		add(arc, arc.mode === "ordinary" ? -1 : 0);
	}
	for (const arc of outputs) {
		add(arc, 1);
	}
	return change;
}

/**
 * A guard is true or false for each binding; a transition without one has `() => true`. Output and inhibitor expressions
 * run only for the bindings of a true guard, and not at all when the guard has an error.
 */
function lowerGuard(lowering: Lowering, statement: GuardStatement | undefined, values: VariableValues): Condition {
	if (statement === undefined) {
		return always;
	}
	const guard = lowered(lowering, statement.expression, {
		values,
		condition: always,
		check: (token) => (typeof token === "boolean" ? undefined : "a guard gives true or false"),
	});
	return { variables: guard.variables, holds: (binding) => guard.evaluate(binding) === true };
}

type ExpressionContext = {
	readonly values: VariableValues;
	readonly condition: Condition;
	readonly check: ResultCheck;
};

/** Records the problem of an expression and returns a stand-in that holds for no binding: the net has an error. */
function lowered(lowering: Lowering, expression: Expression, context: ExpressionContext): Lowered {
	const result = lowerExpression(expression, context.values, context.check, context.condition);
	if (result.ok) {
		return result.value;
	}
	lowering.problems.push(result.error);
	// Stryker disable next-line ArrayDeclaration: a stand-in guard holds for no binding, so its variables do not matter
	return { variables: [], evaluate: () => null };
}

function refuseExpressions(lowering: Lowering, terms: readonly Term[], where: string): void {
	for (const { value, span } of terms) {
		if (value.kind === "expression") {
			lowering.problems.push(
				error("PT213", `${where}; use CEL only in a guard or on an output or inhibitor arc`, span),
			);
		}
	}
}

/** Input and read arcs bind variables in source order. */
function inputVariables(lowering: Lowering, inputs: readonly ArcDraft[]): ReadonlyMap<string, ColourSet> {
	const variables = new Map<string, ColourSet>();
	for (const { place, inscription } of inputs) {
		for (const { name, span } of variableTerms(inscription)) {
			const known = variables.get(name) ?? place.colourSet;
			variables.set(name, known);
			if (!agrees(known, place.colourSet)) {
				lowering.problems.push(
					error(
						"PT204",
						`variable ${name} takes ${known.name} elsewhere, but place ${place.id} holds ${place.colourSet.name}`,
						span,
					),
				);
			}
		}
	}
	return variables;
}

function checkExpressionArc(
	lowering: Lowering,
	transition: string,
	variables: ReadonlyMap<string, ColourSet>,
	{ mode, place, inscription }: ArcDraft,
): void {
	if (mode === "inhibit") {
		refuseCounts(lowering, inscription);
	}
	for (const { name, span } of variableTerms(inscription)) {
		const colourSet = variables.get(name);
		if (colourSet === undefined) {
			lowering.problems.push(
				error(
					"PT205",
					`variable ${name} is on no input or read arc of ${transition}, so no binding gives it a value`,
					span,
				),
			);
		} else if (!agrees(colourSet, place.colourSet)) {
			lowering.problems.push(
				error(
					"PT206",
					`variable ${name} holds ${colourSet.name}, but place ${place.id} holds ${place.colourSet.name}`,
					span,
				),
			);
		}
	}
}

function checkTokens(lowering: Lowering, place: Place, terms: readonly Term[]): void {
	for (const term of terms) {
		if (term.value.kind === "token" && !place.colourSet.contains(term.value.token)) {
			const text = term.value.token === null ? "() (a bare arc carries one)" : tokenText(term.value.token);
			const message = `token ${text} is not in ${place.colourSet.name}, the colour set of place ${place.id}`;
			lowering.problems.push(
				error("PT207", because(lowering, message, place.colourSet, term.value.token), term.span),
			);
		}
	}
}

/** The message, and after a colon the field that is wrong, when the colour set is a record. */
function because(lowering: Lowering, message: string, colourSet: ColourSet, token: Token): string {
	return withReason(message, lowering.colours.reasons.get(colourSet)?.(token));
}

function variableTerms(terms: readonly Term[]): readonly { readonly name: string; readonly span: Span }[] {
	return terms.flatMap(({ value, span }) => (value.kind === "variable" ? [{ name: value.name, span }] : []));
}

function repeat<T>(value: T, count: number): readonly T[] {
	return Array.from({ length: count }, () => value);
}

/** One arc for the variables, which bind, and one for the literal tokens. */
function inputArcs({ place, inscription }: ArcDraft): readonly InputArc[] {
	const variables = inscription.flatMap(({ value, count }) =>
		value.kind === "variable" ? repeat(value.name, count) : [],
	);
	const tokens = literalTokens(inscription);
	return [
		...(variables.length > 0 ? [{ place, variables }] : []),
		...(tokens.length > 0 ? [{ place, expression: () => tokens }] : []),
	];
}

function outputArc(
	lowering: Lowering,
	{ place, inscription }: ArcDraft,
	context: Omit<ExpressionContext, "check">,
): OutputArc {
	const check: ResultCheck = (token) =>
		place.colourSet.contains(token)
			? undefined
			: because(
					lowering,
					`it is not in ${place.colourSet.name}, the colour set of place ${place.id}`,
					place.colourSet,
					token,
				);
	const producers = inscription.map((term) => ({
		count: term.count,
		produce: producer(lowering, term, { ...context, check }),
	}));
	return {
		place,
		expression: (binding) => producers.flatMap(({ count, produce }) => repeat(produce(binding), count)),
	};
}

function producer(lowering: Lowering, { value }: Term, context: ExpressionContext): LoweredExpression {
	switch (value.kind) {
		case "token":
			return () => value.token;
		case "variable":
			return (binding) => boundValue(value.name, binding);
		case "expression":
			return lowered(lowering, value.expression, context).evaluate;
	}
}

function boundValue(name: string, binding: Binding): Token {
	const bound = binding[name];
	if (bound === undefined) {
		throw new Error(`variable ${name} has no value, though lowering checked that an input or read arc binds it`);
	}
	return bound;
}

function knownPlace(lowering: Lowering, name: Name): Place | undefined {
	const entry = lowering.places.get(name.text);
	if (entry === undefined) {
		lowering.problems.push(error("PT208", `place ${name.text} is not in the net`, name.span));
	}
	return entry?.place;
}

function lowerMarking(lowering: Lowering, statements: readonly Extract<Statement, { kind: "marking" }>[]): Marking {
	const marking = new Map<PlaceId, Token[]>();
	for (const { place: name, tokens } of statements) {
		const place = knownPlace(lowering, name);
		markingVariables(lowering, tokens);
		refuseExpressions(lowering, tokens, "a marking holds tokens");
		if (place !== undefined) {
			checkTokens(lowering, place, tokens);
			marking.set(place.id, [...(marking.get(place.id) ?? []), ...literalTokens(tokens)]);
		}
	}
	return Object.fromEntries(marking);
}

function markingVariables(lowering: Lowering, terms: readonly Term[]): void {
	for (const { name, span } of variableTerms(terms)) {
		lowering.problems.push(
			error("PT209", `${name} is a name, but a marking holds tokens; write a string as "${name}"`, span),
		);
	}
}

/** The tokens of the terms that are not variables, each as many times as its count. */
function literalTokens(terms: readonly Term[]): readonly Token[] {
	return terms.flatMap(({ value, count }) => (value.kind === "token" ? repeat(value.token, count) : []));
}

function lowerFinals(
	lowering: Lowering,
	statements: readonly Extract<Statement, { kind: "final" }>[],
): readonly (readonly PlaceId[])[] | undefined {
	duplicates(
		lowering,
		"final line",
		statements.slice(1).map(({ span }) => span),
	);
	const alternatives = statements.flatMap(({ alternatives: list }) => list);
	const lowered = alternatives.map((names) => names.flatMap((name) => knownPlace(lowering, name)?.id ?? []));
	return statements.length === 0 ? undefined : lowered;
}

function lowerInvariants(
	lowering: Lowering,
	statements: readonly Extract<Statement, { kind: "invariant" }>[],
): readonly DeclaredInvariant[] {
	const names = new Set<string>();
	return statements.map(({ name, sum, constant, span }) => {
		if (names.has(name)) {
			lowering.problems.push(error("PT201", `invariant ${JSON.stringify(name)} is declared twice`, span));
		}
		names.add(name);
		return { name, weights: weightsOf(lowering, sum), constant, span };
	});
}

/**
 * The weight of each place; a place named twice gets the sum of its weights. A sum that is not a safe integer is an
 * error, because net-analysis needs exact weights.
 */
function weightsOf(lowering: Lowering, sum: readonly WeightedPlace[]): Readonly<Record<PlaceId, number>> {
	const weights = new Map<PlaceId, number>();
	for (const { weight, place } of sum) {
		const id = knownPlace(lowering, place)?.id;
		if (id !== undefined) {
			weights.set(id, addWeight(lowering, (weights.get(id) ?? 0) + weight, place));
		}
	}
	return Object.fromEntries(weights);
}

function addWeight(lowering: Lowering, weight: number, place: Name): number {
	if (!Number.isSafeInteger(weight)) {
		const message = `the weights of place ${place.text} add up to a number beyond ±${String(Number.MAX_SAFE_INTEGER)}; write smaller weights`;
		lowering.problems.push(error("PT214", message, place.span));
	}
	return weight;
}

function duplicates(lowering: Lowering, what: string, spans: readonly Span[]): void {
	for (const span of spans) {
		lowering.problems.push(error("PT201", `the file has a second ${what}`, span));
	}
}
