import type { Net } from "@petrus/petri-net";

/**
 * A place or a transition. Two keys name it, and each field of this file says which it uses:
 * - `id` is unique in the graph (`projectNet` writes `place:<name>` and `transition:<name>`). Arcs, a layout and
 *   a display's selection use it.
 * - `name` is the id that the net gives the place or the transition. Markings, enabled bindings and the `label`
 *   of an occurrence use it, as the runtime's log does.
 *
 * `detail` is the name of a place's colour set, or the variables of a transition.
 */
export type ViewNode = {
	readonly id: string;
	readonly kind: "place" | "transition";
	readonly name: string;
	readonly detail: string;
	/** Declared variant names in `.pnet` order when this transition is a handler. */
	readonly variants?: readonly string[];
};

/**
 * One directed arc. `source` and `target` are ids of nodes, and `label` is the inscription. Parallel arcs have
 * different ids.
 */
export type ViewArc = {
	readonly id: string;
	readonly source: string;
	readonly target: string;
	readonly label: string;
	/** Handler variant names routed along this outgoing arc when grouped by target place. */
	readonly variants?: readonly string[];
};

/** One named outcome of a handler transition. Structurally compatible with `HandlerVariant` and `Variant`. */
export type ViewHandlerVariant = {
	readonly outputs: readonly { readonly place: { readonly id: string } }[];
};

/** A handler transition whose variants project onto grouped outgoing arcs. */
export type ViewHandler = {
	readonly id: string;
	readonly variables: Readonly<Record<string, unknown>>;
	readonly inputs: readonly {
		readonly place: { readonly id: string };
		readonly variables?: readonly string[];
	}[];
	readonly variants: Readonly<Record<string, ViewHandlerVariant>>;
};

/** Authored net topology: plain transitions in `net` plus declared handler transitions. */
export type AuthoredNet = {
	readonly net: Net;
	readonly handlers: readonly ViewHandler[];
};

/** Topology without a renderer, layout, or executable expressions. */
export type NetGraph = { readonly nodes: readonly ViewNode[]; readonly arcs: readonly ViewArc[] };

/** A canvas coordinate. */
export type Point = { readonly x: number; readonly y: number };

/**
 * Layout data is independent of topology and execution. `positions` is keyed by the id of a node and holds the
 * top-left corner of its shape. `routes` and `inscriptionPoints` are keyed by the id of an arc: a route holds the
 * points of the arc from its source to its target, and an inscription point is the centre of the arc's
 * inscription, which is its `label`. The routes of the `@petrus/net-layout` package start and end on the
 * outlines of the two shapes.
 */
export type NetLayout = {
	readonly positions: Readonly<Record<string, Point>>;
	readonly routes: Readonly<Record<string, readonly Point[]>>;
	readonly inscriptionPoints: Readonly<Record<string, Point>>;
};

/**
 * The tokens of each place, keyed by the name of the place. A display does not interpret a token, but each one
 * must be a JSON value: `markingChange` compares tokens by `tokenKey` and throws for another value.
 * Multiplicity and order remain intact.
 */
export type ViewMarking = Readonly<Record<string, readonly unknown[]>>;

/** Tokens currently executing inside each transition, keyed by transition name. */
export type ViewBusy = Readonly<Record<string, readonly unknown[]>>;

/** Execution phase of a folded two-phase transition occurrence in an authored projection. */
export type ViewOccurrencePhase = "start" | "complete";

/**
 * One frame: the marking after one entry of the log, or the initial marking. "The log" in this file is the
 * runtime's log of a net instance, whose entries are of two kinds: an `ingress`, the tokens that one request
 * put on places from outside the net, and an `occurrence` of a transition. Enablement is supplied by Petrus,
 * not inferred by a renderer; `enabled[].transition` is the name of a transition.
 *
 * `kind` says which fields hold something: only an entry of the log has a time, and only an occurrence has a
 * binding that may hold values. The three kinds have the same field names, so the JSON of a frame names its kind
 * and nothing else differs in shape.
 */
export type ViewFrame = (
	| {
			readonly kind: "initial";
			/** A caption for the marking. */
			readonly label: string;
			/** No entry of the log made the initial marking, so it has no time. */
			readonly at: null;
			/** Empty: no transition occurred. */
			readonly binding: Readonly<Record<string, never>>;
	  }
	| {
			readonly kind: "ingress";
			/** The request id of the ingress. */
			readonly label: string;
			/** The time of the entry on the host's clock. */
			readonly at: number;
			/** Empty: no transition occurred. */
			readonly binding: Readonly<Record<string, never>>;
	  }
	| {
			readonly kind: "occurrence";
			/** The name of the transition that occurred. */
			readonly label: string;
			/** The time of the entry on the host's clock. */
			readonly at: number;
			/** The binding with which the transition occurred. */
			readonly binding: Readonly<Record<string, unknown>>;
			/** Phase of a folded two-phase transition occurrence in an authored projection. */
			readonly phase?: ViewOccurrencePhase;
			/** Handler variant chosen when completing a handler transition. */
			readonly variant?: string;
			/** Handler outcome payload unwrapped from the completion binding when non-null. */
			readonly result?: unknown;
	  }
) & {
	readonly marking: ViewMarking;
	/** Tokens currently in flight per transition, derived from runtime `:busy` places. */
	readonly busy?: ViewBusy;
	readonly enabled: readonly {
		readonly transition: string;
		readonly binding: Readonly<Record<string, unknown>>;
	}[];
};

/** A portable display document. A static net has one initial frame. */
export type Recording = NetGraph & {
	readonly format: "petrus-recording-1";
	readonly title: string;
	/** Where the frames come from, in the host's words. */
	readonly source: string;
	readonly frames: readonly ViewFrame[];
	/**
	 * The marking that the host read from its store, while the marking of each frame is replayed from the log.
	 * A host that checks its replay sends frames only when the last frame's marking is this one as a multiset;
	 * the order of the tokens of a place may still differ.
	 */
	readonly committedMarking: ViewMarking;
};

/**
 * One line of the host's log: free text that the host prints as it works, which is not the runtime's log that
 * the frames replay. `position` is the number of frames that existed when the host wrote the line, a count and
 * not an index: the line was written after the frame at index `position - 1`, or before any frame when it is 0.
 */
export type ViewNote = {
	readonly position: number;
	readonly at: number;
	/** Who wrote the line: the host, or the name of a part of it. */
	readonly source: string;
	readonly text: string;
};

/** The tokens of the place with this name. Empty places have no entry. Prototype names are valid place names. */
export function viewTokens(marking: ViewMarking, place: string): readonly unknown[] {
	return Object.hasOwn(marking, place) ? (marking[place] ?? []) : [];
}
