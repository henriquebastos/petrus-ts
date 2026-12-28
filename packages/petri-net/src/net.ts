import type { PlaceId, TransitionId } from "./ids.ts";
import type { Token } from "./token.ts";

/**
 * A colour set is a type of tokens: the tokens a place may hold, or the values a variable may take.
 * `contains` is its membership test. A pi-schema schema becomes a colour set with `compile(schema).check`.
 * It holds only JSON values: `contains` is false for a non-finite number.
 */
export type ColourSet = { readonly name: string; readonly contains: (token: Token) => boolean };

/** A place holds a multiset of tokens of its colour set. */
export type Place = { readonly id: PlaceId; readonly colourSet: ColourSet };

/** A binding gives each variable of one transition a value. `V` names the variables. */
export type Binding<V extends string = string> = Readonly<Record<V, Token>>;

/**
 * An input arc whose expression is a list of the transition's variables. The arc takes one token for each entry:
 * the value the binding gives that variable. `["x", "x"]` takes two equal tokens. Variables take their values only
 * from the places of these arcs.
 */
export type VariableInputArc<V extends string = string> = {
	readonly place: Place;
	readonly variables: readonly V[];
	/** Not on this arc: an arc with both lists and an expression does not compile. */
	readonly expression?: never;
};

/**
 * An input arc whose expression returns, for a binding, the tokens that the arc takes from its place. It runs only
 * for a binding whose values are right and whose guard is true, so a guard can protect it. It must be pure and
 * deterministic, as an output arc's expression.
 */
export type ExpressionInputArc<V extends string = string> = {
	readonly place: Place;
	readonly expression: (binding: Binding<V>) => readonly Token[];
	/** Not on this arc: an arc with both lists and an expression does not compile. */
	readonly variables?: never;
};

/** An input arc lists variables or computes its tokens from the binding. */
export type InputArc<V extends string = string> = VariableInputArc<V> | ExpressionInputArc<V>;

/** An output arc's expression returns, for a binding, the tokens that the arc puts on its place. */
export type OutputArc<V extends string = string> = {
	readonly place: Place;
	readonly expression: (binding: Binding<V>) => readonly Token[];
	/** Not on this arc: an arc with both lists and an expression does not compile. */
	readonly variables?: never;
};

/** What a transition completion returns: the variant it chose and a value of that variant's colour set. */
export type HandlerResult = { readonly variant: string; readonly value: Token };

/** An output arc of a transition variant. Its expression reads the starting binding and the result's value. */
export type HandlerResultArc<V extends string = string> = {
	readonly place: Place;
	readonly expression: (binding: Binding<V>, value: Token) => readonly Token[];
};

/**
 * One way a transition can end: the colour set of the result's value, an optional finite domain of values
 * for state-space analysis, and the arcs that produce outputs.
 */
export type HandlerVariant<V extends string = string> = {
	readonly value: ColourSet;
	readonly domain?: readonly Token[];
	readonly outputs: readonly HandlerResultArc<V>[];
};

/** An inhibitor blocks a binding if any of its tokens are present. */
export type InhibitorArc<V extends string = string> = OutputArc<V>;

type TransitionBase<V extends string = string> = {
	readonly id: TransitionId;
	/** Each variable with its colour set. A variable's colour set is the colour set of each place it takes from. */
	readonly variables: Readonly<Record<V, ColourSet>>;
	/**
	 * The condition a binding must meet. A transition with no condition has `() => true`.
	 * It must be pure and deterministic. The indexed engine caches its result until a representative changes.
	 * It may inspect property order. For JSON-value equality regardless of property order, use `tokenKey`.
	 */
	readonly guard: (binding: Binding<V>) => boolean;
	/**
	 * Pure, deterministic join keys. A true guard must imply equal keys for all listed variables.
	 * An incorrect declaration silently omits bindings in the indexed engine. The net author must prove this contract.
	 */
	readonly joinKeys?: Partial<Record<V, (value: Token) => string>>;
	readonly inputs: readonly InputArc<V>[];
	/** Read arcs bind like inputs but leave their tokens in place. */
	readonly reads?: readonly InputArc<V>[];
	readonly inhibitors?: readonly InhibitorArc<V>[];
};

/** A transition with concise default outputs (short for one unit-valued `done` variant). */
export type PlainTransition<V extends string = string> = TransitionBase<V> & {
	readonly outputs: readonly OutputArc<V>[];
	readonly variants?: never;
};

/** A transition whose outputs are grouped by declared typed result variants. */
export type HandlerTransition<V extends string = string> = TransitionBase<V> & {
	readonly variants: Readonly<Record<string, HandlerVariant<V>>>;
	readonly outputs?: never;
};

/**
 * One transition of a coloured net: either concise default `outputs` or explicit typed `variants`.
 * A transition with no incoming arcs is a source (environment transition).
 */
export type Transition<V extends string = string> = PlainTransition<V> | HandlerTransition<V>;

/** Tokens moved along one input or output arc, preserving stable arc identity, order, and multiplicity. */
export type ArcMovement = {
	readonly arcId: string;
	readonly place: PlaceId;
	readonly tokens: readonly Token[];
};

/** The tokens tested for presence or absence when the binding started. */
export type TestEvidence = ArcMovement & { readonly kind: "read" | "inhibitor" };

/** A coloured net: its places and its transitions. Each arc names a place of the net. */
export type Net = {
	readonly places: readonly Place[];
	readonly transitions: readonly Transition[];
};
