/**
 * A place, a plain transition, or a handler transition. Two keys name it, and each field of this file says which it uses:
 * - `id` is unique in the graph (`projectNet` writes `place:<name>`, `transition:<name>`, and `handler:<name>`).
 *   Arcs, a layout and a display's selection use it.
 * - `name` is the id that the net gives the place, transition, or handler. Markings, enabled bindings, in-flight
 *   operations, and the `label` of a transition/handler frame use it, as the runtime's log does.
 *
 * `detail` is the name of a place's colour set, or the variables of a transition or handler.
 */
export type ViewNode = {
	readonly id: string;
	readonly kind: "place" | "transition" | "handler";
	readonly name: string;
	readonly detail: string;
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

/** One reserved handler activation that has not yet completed at a frame. */
export type ViewInFlight = {
	readonly opId: string;
	readonly transition: string;
	readonly binding: Readonly<Record<string, unknown>>;
};

/**
 * One frame: the marking and in-flight handler activations after one entry of the log, or the initial marking.
 * "The log" in this file is the runtime's log of a net instance, whose entries are of four kinds:
 * - `ingress`: tokens that one request put on places from outside the net.
 * - `occurrence`: an atomic firing of a plain transition.
 * - `reserve`: consumption of a handler transition's inputs, starting an in-flight operation `opId`.
 * - `complete`: settlement of an in-flight operation `opId` with a chosen `variant` and `value`.
 * Enablement is supplied by Petrus, not inferred by a renderer; `enabled[].transition` is the name of a transition
 * or handler.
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
			/** The name of the plain transition that occurred. */
			readonly label: string;
			/** The time of the entry on the host's clock. */
			readonly at: number;
			/** The binding with which the transition occurred. */
			readonly binding: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "reserve";
			/** The name of the handler transition that reserved inputs. */
			readonly label: string;
			/** Deterministic operation id (`<handler>/<logIndex>`). */
			readonly opId: string;
			/** The time of the entry on the host's clock. */
			readonly at: number;
			/** The binding with which the handler was reserved. */
			readonly binding: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "complete";
			/** The name of the handler transition that completed. */
			readonly label: string;
			/** Deterministic operation id (`<handler>/<logIndex>`) that completed. */
			readonly opId: string;
			/** Chosen outcome variant name. */
			readonly variant: string;
			/** Result token value produced by the handler. */
			readonly value: unknown;
			/** The time of the entry on the host's clock. */
			readonly at: number;
			/** The original reserved binding of the operation. */
			readonly binding: Readonly<Record<string, unknown>>;
	  }
) & {
	readonly marking: ViewMarking;
	readonly enabled: readonly {
		readonly transition: string;
		readonly binding: Readonly<Record<string, unknown>>;
	}[];
	readonly inFlight: readonly ViewInFlight[];
};

/** A portable display document. A static net has one initial frame. */
export type Recording = NetGraph & {
	readonly format: "petrus-recording-2";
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
	/** The handler activations still in flight at the committed state. */
	readonly committedInFlight: readonly ViewInFlight[];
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
