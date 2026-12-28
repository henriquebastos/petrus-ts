/**
 * A place, a plain transition, or a handler transition in the single authored graph.
 * - `id` is unique in the graph (`place:<name>`, `transition:<name>`, `handler:<name>`).
 * - `name` is the net id of the place or transition.
 * - `detail` is the place colour set name, or the transition's variable names.
 * - `source` is true when the transition has no incoming arcs.
 * - `variants` lists declared variant names in `.pnet` order when the transition has explicit variants (including
 *   outputless variants).
 */
export type ViewNode = {
	readonly id: string;
	readonly kind: "place" | "transition" | "handler";
	readonly name: string;
	readonly detail: string;
	readonly source?: boolean;
	readonly variants?: readonly string[];
};

/**
 * One directed arc in the authored graph. Parallel arcs have distinct `id`s even when labels share a destination.
 * `arcIds` lists the underlying runtime `ArcMovement.arcId` values mapped to this visual edge (for grouped variant
 * edges, all grouped variant arc IDs; for ungrouped arcs, `[id]`).
 */
export type ViewArc = {
	readonly id: string;
	readonly source: string;
	readonly target: string;
	readonly label: string;
	/** Only arcs that test tokens have a kind. Input and output arcs omit it. */
	readonly kind?: "read" | "inhibitor";
	/** Variable reads preserve each name in order. Expression reads omit this field. */
	readonly readVariables?: readonly string[];
	readonly variants?: readonly string[];
	readonly arcIds?: readonly string[];
};

/** Topology without a renderer, layout, or executable expressions. */
export type NetGraph = { readonly nodes: readonly ViewNode[]; readonly arcs: readonly ViewArc[] };

/** A canvas coordinate. */
export type Point = { readonly x: number; readonly y: number };

/** Layout data independent of topology and execution. */
export type NetLayout = {
	readonly positions: Readonly<Record<string, Point>>;
	readonly routes: Readonly<Record<string, readonly Point[]>>;
	readonly inscriptionPoints: Readonly<Record<string, Point>>;
};

/** Tokens on each place, keyed by place name. Multiplicity and order remain intact. */
export type ViewMarking = Readonly<Record<string, readonly unknown[]>>;

/** Tokens moved along one arc, preserving stable arc identity, order, and multiplicity. */
export type ViewArcMovement = {
	readonly arcId: string;
	readonly place: string;
	readonly tokens: readonly unknown[];
};

/** Non-consuming read or inhibitor arc evidence recorded when a firing started. */
export type ViewTestEvidence = {
	readonly arcId: string;
	readonly kind: "read" | "inhibitor";
	readonly place: string;
	readonly tokens: readonly unknown[];
};

/** One reserved internal firing currently in flight at this revision. */
export type ViewInFlight = {
	readonly opId: string;
	readonly transition: string;
	readonly binding: Readonly<Record<string, unknown>>;
	readonly startedAt?: number;
	readonly inputs?: readonly ViewArcMovement[];
	readonly tests?: readonly ViewTestEvidence[];
};

/** One firing completed in this revision, carrying full copied reservation evidence for cold inspection. */
export type ViewCompletedFiring = {
	readonly id: string;
	readonly transition: string;
	readonly binding: Readonly<Record<string, unknown>>;
	readonly startedAt: number;
	readonly completedAt: number;
	readonly inputs: readonly ViewArcMovement[];
	readonly tests: readonly ViewTestEvidence[];
	readonly variant: string;
	readonly value: unknown;
	readonly outputs: readonly ViewArcMovement[];
};

/** One enabled binding element captured at write time. */
export type ViewEnabled = {
	readonly transition: string;
	readonly binding: Readonly<Record<string, unknown>>;
};

type FrameCommon = {
	readonly marking: ViewMarking;
	readonly enabled: readonly ViewEnabled[];
	readonly enabledError?: string;
	readonly inFlight: readonly ViewInFlight[];
	/** Explicit ordered firing IDs started in this revision; resolved within `inFlight` or `completed`. */
	readonly started?: readonly string[];
	/** Completed firings in this revision with full reservation inputs/tests and actual per-arc outputs. */
	readonly completed?: readonly ViewCompletedFiring[];
	/** Exact Chord revision sequence when materialized from rewindable storage. */
	readonly seq?: number;
	/** Local order for a live feed without a revision pager. Never a revision lookup key. */
	readonly livePosition?: number;
	/** Immutable workflow/graph version pinned to this revision. */
	readonly graphVersion?: string;
};

/**
 * One self-contained revision frame. A viewer animates and inspects any frame from that frame alone without
 * reading earlier revisions or evaluating guards/expressions.
 */
export type ViewFrame = (
	| {
			readonly kind: "initial";
			readonly label: string;
			readonly at: number | null;
			readonly binding: Readonly<Record<string, never>>;
	  }
	| {
			readonly kind: "external";
			readonly label: string;
			readonly at: number;
			readonly binding: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "reserve";
			readonly label: string;
			readonly opId: string;
			readonly at: number;
			readonly binding: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "complete";
			readonly label: string;
			readonly opId: string;
			readonly variant: string;
			readonly value: unknown;
			readonly at: number;
			readonly binding: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "budget";
			readonly label: string;
			readonly at: number;
			readonly binding: Readonly<Record<string, never>>;
	  }
) &
	FrameCommon;

/**
 * One portable recording bundle of a net's authored graph and self-contained revision frames.
 * `committedMarking` and `committedInFlight` hold the latest live committed state (distinct from any historical frame).
 */
export type Recording = NetGraph & {
	readonly format: "petrus-recording-2";
	readonly title: string;
	readonly source: string;
	readonly graphVersion?: string;
	readonly frames: readonly ViewFrame[];
	readonly committedMarking: ViewMarking;
	readonly committedInFlight: readonly ViewInFlight[];
};

/** One note a host prints as it runs, tied to the frame position at which it occurred. */
export type ViewNote = {
	readonly position: number;
	/** Exact revision for a sliding window. Without it, position counts frames from the start. */
	readonly revisionSeq?: number;
	readonly at: number;
	readonly source: string;
	readonly text: string;
};

/** Tokens on `place` in `marking`, reading only own keys. */
export function viewTokens(marking: ViewMarking, place: string): readonly unknown[] {
	return (Object.hasOwn(marking, place) ? marking[place] : undefined) ?? [];
}
