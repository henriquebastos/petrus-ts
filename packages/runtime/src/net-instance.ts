import type { BindingElement, Marking, Token, TransitionId } from "@petrus/petri-net";

/**
 * One plain transition occurrence that the runtime committed, and when. The occurrences of one step share `at` and
 * are in firing order, so replaying them one by one with `fire` gives the step's tokens.
 */
export type Occurrence = BindingElement & { readonly kind: "occurrence"; readonly at: number };

/**
 * One handler reservation that the runtime committed, and when. It consumes the handler's input tokens and begins an
 * in-flight operation identified by `opId` (`<transition>/<logIndex>`).
 */
export type Reserve = BindingElement & { readonly kind: "reserve"; readonly opId: string; readonly at: number };

/**
 * One terminal handler completion that the runtime committed, and when. It ends the in-flight operation `opId` and
 * produces the chosen `variant`'s output tokens from the original reserved binding and `value`.
 */
export type Complete = {
	readonly kind: "complete";
	readonly opId: string;
	readonly transition: TransitionId;
	readonly variant: string;
	readonly value: Token;
	readonly at: number;
};

/**
 * Tokens that a host adds from outside, under the host's own id for them. A retry of the same input, or a second
 * delivery of it, must use the same id.
 */
export type Batch = { readonly requestId: string; readonly tokens: Marking };

/** A batch that the runtime applied, and when. */
export type Ingress = Batch & { readonly kind: "ingress"; readonly at: number };

/**
 * The log records, in commit order, every change to the marking and in-flight handler activations. Replaying it from
 * the empty marking reproduces both the committed marking and the in-flight operations.
 */
export type LogEntry = Occurrence | Reserve | Complete | Ingress;

/** The state of one net instance. The marking and the log change in the same commit. */
export type NetInstanceState = { readonly marking: Marking; readonly log: readonly LogEntry[] };

/** Durable handler-start usage. A refused whole step pauses allocation until the host raises the ceiling. */
export type StartBudget = { readonly ceiling: number; readonly used: number; readonly paused: boolean };

/**
 * A bug that the runtime finds in a net instance or its net, such as a stored marking that does not fit the net or a
 * net that does not become quiet. A commit with the same input throws it again, so a handler task that meets it ends
 * faulted.
 */
export class BrokenNetInstance extends Error {
	override readonly name = "BrokenNetInstance";
}
