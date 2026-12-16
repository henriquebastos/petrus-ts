import type {
	Binding,
	ColourSet,
	InputArc,
	OutputArc,
	Place,
	PlaceId,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import { isObject, unit } from "./colours.ts";
import type { Span } from "./diagnostic.ts";
import type { Name, Term } from "./document.ts";
import type { Condition, VariableValues } from "./expressions.ts";

/** An output arc of a handler variant. Structurally compatible with `@petrus/runtime`'s `ResultArc`. */
export type HandlerResultArc = {
	readonly place: Place;
	readonly expression: (binding: Binding, value: Token) => readonly Token[];
};

/** One named outcome of a handler transition. Structurally compatible with `@petrus/runtime`'s `Variant`. */
export type HandlerVariant = {
	readonly value: ColourSet;
	readonly outputs: readonly HandlerResultArc[];
};

/**
 * A pure declarative handler transition lowered from `handler [t]` and `variant` statements.
 * Structurally compatible with `@petrus/runtime`'s `HandlerTransition`, without importing `@petrus/runtime`.
 */
export type HandlerSpec = Omit<Transition, "outputs"> & {
	readonly variants: Readonly<Record<string, HandlerVariant>>;
};

/** An arc draft attached to a resolved place before lowering to a `petri-net` arc. */
export type ArcDraft = { readonly place: Place; readonly inscription: readonly Term[]; readonly span: Span };

/** Prepared input variables, finite domains and guard of a transition or handler. */
export type PreparedInputs = {
	readonly variables: ReadonlyMap<string, ColourSet>;
	readonly values: VariableValues;
	readonly condition: Condition;
};

type VariantInput = {
	readonly name: Name;
	readonly span: Span;
	readonly outputs: readonly ArcDraft[];
};

/** Result of lowering one declarative `handler [t]` into its runtime spec and closed 2PL analysis projection. */
export type LoweredHandler = {
	readonly busyPlace: Place;
	readonly busySpan: Span;
	readonly spec: HandlerSpec;
	readonly analysis: readonly Transition[];
	readonly incidence: readonly (readonly [TransitionId, ReadonlyMap<PlaceId, number>])[];
	readonly spans: readonly (readonly [TransitionId, Span])[];
};

/** Parameters for lowering one declarative handler transition. */
export type HandlerLoweringInput = {
	readonly transitionName: string;
	readonly span: Span;
	readonly prepared: PreparedInputs;
	readonly inputDrafts: readonly ArcDraft[];
	readonly inputs: readonly InputArc[];
	readonly variants: readonly VariantInput[];
	readonly lowerOutputs: (arcs: readonly ArcDraft[]) => readonly OutputArc[];
};

/**
 * Lowers a declarative `handler [t]` into two pure projections:
 * - `spec` (`HandlerSpec`), structurally compatible with `@petrus/runtime`'s `HandlerTransition`;
 * - `analysis` (`[t]` -> `(t:busy)` -> `[t:v]`), a closed 2PL net with no external `t:result` place.
 */
export function lowerHandlerTransition({
	transitionName,
	span,
	prepared,
	inputDrafts,
	inputs,
	variants,
	lowerOutputs,
}: HandlerLoweringInput): LoweredHandler {
	const id = transitionId(transitionName);
	const busyPlace = createBusyPlace(transitionName, prepared);
	const start: Transition = {
		id,
		variables: Object.fromEntries(prepared.variables),
		guard: prepared.condition.holds,
		inputs,
		outputs: [{ place: busyPlace, expression: (binding) => [binding] }],
	};
	const loweredVariants = variants.map((variant) =>
		lowerVariant({ transitionName, variant, prepared, busyPlace, outputs: lowerOutputs(variant.outputs) }),
	);
	return {
		busyPlace,
		busySpan: span,
		spec: {
			id,
			variables: start.variables,
			guard: start.guard,
			inputs,
			variants: Object.fromEntries(loweredVariants.map((item) => [item.name, item.variant])),
		},
		analysis: [start, ...loweredVariants.map((item) => item.end)],
		incidence: [
			[id, startChanges(inputDrafts, busyPlace.id)],
			...loweredVariants.map((item) => [item.end.id, item.incidence] as const),
		],
		spans: [[id, span], ...loweredVariants.map((item) => [item.end.id, item.span] as const)],
	};
}

function createBusyPlace(transition: string, prepared: PreparedInputs): Place {
	return {
		id: placeId(`${transition}:busy`),
		colourSet: { name: `${transition} binding`, contains: (token) => isBindingToken(token, prepared) },
	};
}

function isBindingToken(token: Token, { variables, condition }: PreparedInputs): token is Binding {
	return isObject(token) && matchesVariables(Object.entries(token), variables) && condition.holds(token);
}

function matchesVariables(
	entries: readonly (readonly [string, Token])[],
	variables: ReadonlyMap<string, ColourSet>,
): boolean {
	return (
		entries.length === variables.size &&
		entries.every(([name, value]) => variables.get(name)?.contains(value) === true)
	);
}

function unpackBinding(token: Token, prepared: PreparedInputs, transition: string): Binding {
	if (!isBindingToken(token, prepared)) {
		throw new TypeError(`${transition}: busy token is not a binding`);
	}
	return token;
}

type VariantLoweringInput = {
	readonly transitionName: string;
	readonly variant: VariantInput;
	readonly prepared: PreparedInputs;
	readonly busyPlace: Place;
	readonly outputs: readonly OutputArc[];
};

type LoweredVariant = {
	readonly name: string;
	readonly span: Span;
	readonly variant: HandlerVariant;
	readonly end: Transition;
	readonly incidence: ReadonlyMap<PlaceId, number>;
};

function lowerVariant({ transitionName, variant, prepared, busyPlace, outputs }: VariantLoweringInput): LoweredVariant {
	const endId = transitionId(`${transitionName}:${variant.name.text}`);
	const end: Transition = {
		id: endId,
		variables: { busy: busyPlace.colourSet },
		guard: () => true,
		inputs: [{ place: busyPlace, variables: ["busy"] }],
		outputs: outputs.map((arc) => ({
			place: arc.place,
			expression: ({ busy }) => arc.expression(unpackBinding(busy ?? null, prepared, transitionName)),
		})),
	};
	return {
		name: variant.name.text,
		span: variant.span,
		variant: {
			value: unit,
			outputs: outputs.map((arc) => ({ place: arc.place, expression: (binding) => arc.expression(binding) })),
		},
		end,
		incidence: endChanges(busyPlace.id, variant.outputs),
	};
}

function startChanges(inputs: readonly ArcDraft[], busyId: PlaceId): ReadonlyMap<PlaceId, number> {
	const change = new Map(changes(inputs, []));
	change.set(busyId, (change.get(busyId) ?? 0) + 1);
	return change;
}

function endChanges(busyId: PlaceId, outputs: readonly ArcDraft[]): ReadonlyMap<PlaceId, number> {
	const change = new Map(changes([], outputs));
	change.set(busyId, (change.get(busyId) ?? 0) - 1);
	return change;
}

/**
 * The tokens that one occurrence of a transition adds to each place, less the tokens it takes. Each arc moves a
 * fixed number of tokens, whatever the binding: each term of an inscription is one token, `count` times.
 */
export function changes(inputs: readonly ArcDraft[], outputs: readonly ArcDraft[]): ReadonlyMap<PlaceId, number> {
	const change = new Map<PlaceId, number>();
	const add = ({ place, inscription }: ArcDraft, sign: number): void => {
		const count = inscription.reduce((sum, term) => sum + term.count, 0);
		change.set(place.id, (change.get(place.id) ?? 0) + sign * count);
	};
	for (const arc of inputs) {
		add(arc, -1);
	}
	for (const arc of outputs) {
		add(arc, 1);
	}
	return change;
}
