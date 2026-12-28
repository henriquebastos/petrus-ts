import type { Token } from "@petrus/petri-net";
import type { Span } from "./diagnostic.ts";

/** A name in the source: of a net, a colour set, a place, a transition or a variable. */
export type Name = { readonly text: string; readonly span: Span };

/** A JSON value in the source. `()` is Jensen's unit value; it is the token `null`. */
export type Literal = { readonly token: Token; readonly span: Span };

/** A CEL expression: the text between the backticks, and the span of the text with its backticks. */
export type Expression = { readonly source: string; readonly span: Span };

/**
 * One part of an arc's inscription or of a marking: `count` equal tokens. The value is a variable of the transition,
 * a literal token, or a CEL expression that computes a token from the variables. `2 * x` is Jensen's ``2`x``, and a
 * list `2 * x, y` is the multiset ``2`x ++ 1`y``.
 */
export type Term = {
	readonly count: number;
	/** An explicit count, including `1 *`, which an inhibitor term must not have. */
	readonly countSpan?: Span;
	readonly value:
		| { readonly kind: "variable"; readonly name: string }
		| { readonly kind: "token"; readonly token: Token }
		| { readonly kind: "expression"; readonly expression: Expression };
	readonly span: Span;
};

/** A place `(name)` or a transition `[name]` in a chain of arcs. */
export type ChainNode = { readonly kind: "place" | "transition"; readonly name: Name };

/** An arc of a chain. An empty inscription denotes one `()` in every mode. */
export type ChainArc = {
	readonly mode: "ordinary" | "read" | "inhibit";
	readonly inscription: readonly Term[];
	readonly span: Span;
};

/** A place `(p)` or handler `[h]` and a weight in a sum: `2 (p)`, `[work]`, or `- (p)` for weight -1. */
export type WeightedTerm = { readonly kind: "place" | "handler"; readonly weight: number; readonly name: Name };

/** A field of a record colour set: its name and the colour set of its values. */
export type RecordField = { readonly name: Name; readonly colour: Name };

/** Optional typed payload parameter on a variant line: `variant ok(p: Payment): ...`. */
export type VariantParam = { readonly name: Name; readonly colour: Name };

/** One output arc of a handler variant: an arc inscription leading to an output place. */
export type VariantArc = { readonly arc: ChainArc; readonly place: Name };

/** One statement of a net file. Each one is on its own line. */
export type Statement =
	| { readonly kind: "net"; readonly name: Name; readonly title: string | undefined; readonly span: Span }
	| { readonly kind: "colour"; readonly name: Name; readonly values: readonly Literal[]; readonly span: Span }
	/** Jensen's record colour set, `colour C = { a: A, b: B }`: the objects with these fields, each in its set. */
	| { readonly kind: "record"; readonly name: Name; readonly fields: readonly RecordField[]; readonly span: Span }
	| { readonly kind: "place"; readonly place: Name; readonly colour: Name; readonly span: Span }
	| {
			readonly kind: "chain";
			/** One node more than arcs: arc `i` goes from node `i` to node `i + 1`. */
			readonly nodes: readonly ChainNode[];
			readonly arcs: readonly ChainArc[];
			readonly span: Span;
	  }
	| { readonly kind: "marking"; readonly place: Name; readonly tokens: readonly Term[]; readonly span: Span }
	| { readonly kind: "final"; readonly alternatives: readonly (readonly Name[])[]; readonly span: Span }
	| { readonly kind: "guard"; readonly transition: Name; readonly expression: Expression; readonly span: Span }
	| { readonly kind: "handler"; readonly transition: Name; readonly span: Span }
	| {
			readonly kind: "variant";
			readonly name: Name;
			readonly param: VariantParam | undefined;
			readonly outputs: readonly VariantArc[];
			readonly span: Span;
	  }
	| { readonly kind: "use"; readonly alias: Name; readonly file: string; readonly span: Span }
	| { readonly kind: "fuse"; readonly left: Name; readonly right: Name; readonly span: Span }
	| {
			readonly kind: "invariant";
			readonly name: string;
			readonly sum: readonly WeightedTerm[];
			readonly constant: number;
			readonly span: Span;
	  };

/** A parsed net file: its statements in source order. */
export type NetDocument = { readonly statements: readonly Statement[] };
