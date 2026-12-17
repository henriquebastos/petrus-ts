import type { Context } from "@earendil-works/chord/context";
import type { HandlerResult, HandlerResultArc, HandlerTransition, HandlerVariant } from "@petrus/petri-net";

export type { HandlerResult, HandlerTransition };

/** An output arc of a variant. Its expression reads the binding that started the work and the result's value. */
export type ResultArc<V extends string = string> = HandlerResultArc<V>;

/** One way the work can end: the colour set of the result's value, and the arcs that produce the outputs. */
export type Variant<V extends string = string> = HandlerVariant<V>;

/**
 * The standard `AbortSignal`. It is named through Chord's `Context`, because api-extractor cannot follow the global
 * type that `@types/node` declares.
 */
export type Signal = NonNullable<Context["abortSignal"]>;
