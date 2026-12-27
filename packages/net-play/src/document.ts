import type { Literal, Name, Span, Term } from "@petrus/net-text";

/** `x = "a"` in a `fire`, `reserve`, or `complete` step: a variable of the transition and its value. */
export type BindingTerm = { readonly variable: Name; readonly value: Literal };

/** What an `expect` step claims about the marking or in-flight handlers. */
export type Condition =
	| { readonly kind: "holds"; readonly place: Name; readonly tokens: readonly Term[] }
	| { readonly kind: "empty"; readonly place: Name }
	| { readonly kind: "count"; readonly place: Name; readonly count: number }
	| { readonly kind: "in-flight-empty"; readonly handler: Name }
	| { readonly kind: "in-flight-count"; readonly handler: Name; readonly count: number }
	| { readonly kind: "enabled"; readonly transitions: readonly Name[] }
	| { readonly kind: "not enabled"; readonly transitions: readonly Name[] }
	| { readonly kind: "quiescent" };

/** One line of a play. Each step plays against the marking and in-flight handlers that the step before it left. */
export type Step =
	| { readonly kind: "fire"; readonly transition: Name; readonly binding: readonly BindingTerm[]; readonly span: Span }
	| {
			readonly kind: "reserve";
			readonly transition: Name;
			readonly binding: readonly BindingTerm[];
			readonly span: Span;
	  }
	| {
			readonly kind: "complete";
			readonly transition: Name;
			readonly variant: Name;
			readonly binding: readonly BindingTerm[];
			readonly value: Literal | undefined;
			readonly span: Span;
	  }
	| { readonly kind: "inject"; readonly place: Name; readonly tokens: readonly Term[]; readonly span: Span }
	| { readonly kind: "expect"; readonly condition: Condition; readonly span: Span };

/** One line of a play file: its header, the net it plays, or a step. */
export type PlayStatement =
	| { readonly kind: "play"; readonly name: Name; readonly title: string | undefined; readonly span: Span }
	| { readonly kind: "net"; readonly file: string; readonly span: Span }
	| Step;

/** A parsed play file: its statements in source order. */
export type PlayDocument = { readonly statements: readonly PlayStatement[] };
