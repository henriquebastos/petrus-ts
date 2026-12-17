import type { ReactElement } from "react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import { Controls, Handle, Position, ReactFlow, useNodesState } from "@xyflow/react";
import type { NetGraph, NetLayout, ViewArc, ViewFrame, ViewNode } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";
import type { PendingOperation, PendingOperationStatus } from "./actions.tsx";
import { pendingSummaryFor } from "./actions.tsx";
import type { PulseKind } from "./replay-edge.tsx";
import { ReplayEdge } from "./replay-edge.tsx";
import type { ViewerTheme } from "./theme.tsx";

/** Describes the transition or handler step whose arcs pulse and whose node flashes on a forward navigation move. */
export type PulseEvent =
	| { readonly kind: "occurrence"; readonly label: string }
	| { readonly kind: "reserve"; readonly label: string }
	| { readonly kind: "complete"; readonly label: string; readonly producedPlaces: readonly string[] };

type PlaceData = {
	readonly kind: "place";
	readonly name: string;
	readonly detail: string;
	/** The number of tokens of the place at the frame. */
	readonly tokenCount: number;
	/** Pending operations targeting this place. */
	readonly pendingCount: number;
	readonly pendingStatus: PendingOperationStatus | undefined;
};
type TransitionData = {
	readonly kind: "transition" | "handler";
	readonly name: string;
	readonly detail: string;
	/** The number of enabled bindings of the transition or handler at the frame. */
	readonly bindingCount: number;
	/** Number of currently reserved in-flight activations of this handler at the frame (0 for plain transitions). */
	readonly inFlightCount: number;
	/** The frame at the cursor is an occurrence, reserve, or complete of this node. */
	readonly occurring: boolean;
	/** The pulse of the forward step in which this node stepped, and 0 for every other node. */
	readonly firedPulse: number;
	/** Pending operations targeting this transition or handler. */
	readonly pendingCount: number;
	readonly pendingStatus: PendingOperationStatus | undefined;
};
type NodeData = PlaceData | TransitionData;
type DisplayNode = Node<NodeData, "petri">;

/** Node coordinates supplied by a host, independently of its layout engine. */
type NodePositions = NetLayout["positions"];

/**
 * Each node has a handle in and a handle out on each side, with the ids `in-top`, `out-right` and so on: the
 * values of React Flow's `Position` are `top`, `right`, `bottom` and `left`, and `arcHandles` writes the same
 * ids as literals. The handles decide only the ends of the Bezier curve that `ReplayEdge` draws for an arc
 * without a route; an arc with a route follows the route.
 */
const sides = [Position.Top, Position.Right, Position.Bottom, Position.Left] as const;
/** A place shows one dot per token up to this number of tokens, and the count as a number beyond it. */
const dotLimit = 4;
/** A small margin, so a wide net is not drawn smaller than it must be; a small net stops near its natural size. */
const fitOptions = { padding: 0.08, maxZoom: 1.2 } as const;
const colorModes = { system: "system", mocha: "dark", latte: "light" } as const;
/** The ids of the two arrowheads that `ArcMarkers` defines. */
const arrowheads = { plain: "petrus-arrow", selected: "petrus-arrow-selected" } as const;
/** The arrowhead of each tone of an arc. Dimmed and enabled arcs differ in the opacity of the line, not in the head. */
const arrowheadOf = { dimmed: arrowheads.plain, enabled: arrowheads.plain, selected: arrowheads.selected } as const;

function counted(count: number, noun: string): string {
	return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function PlaceShape({ tokenCount }: { readonly tokenCount: number }): ReactElement {
	return (
		<div className="shape" role="img" aria-label={counted(tokenCount, "token")}>
			{tokenCount > dotLimit ? (
				<span className="token-count">{tokenCount}</span>
			) : (
				<span className="token-dots">
					{Array.from({ length: tokenCount }, (_, index) => (
						<i key={index} className="token-dot" />
					))}
				</span>
			)}
		</div>
	);
}

/**
 * The flash of a fired transition plays once when the bar is mounted, so a new `key` replays it for each forward step.
 */
function Bar({ fired }: { readonly fired: boolean }): ReactElement {
	return <div className="shape" data-flash={fired} />;
}

function tipState(data: NodeData): string {
	if (data.kind === "place") return counted(data.tokenCount, "token");
	const enabled = data.bindingCount > 0 ? counted(data.bindingCount, "enabled binding") : "not enabled";
	if (data.kind === "handler" && data.inFlightCount > 0) {
		return `${counted(data.inFlightCount, "in-flight activation")} · ${enabled}`;
	}
	return enabled;
}

function pendingLabel(count: number, status: PendingOperationStatus | undefined): string {
	return `${counted(count, "pending operation")} (${status ?? "pending"})`;
}

function InFlightBadge({ count }: { readonly count: number }): ReactElement | null {
	if (count === 0) return null;
	const label = counted(count, "in-flight activation");
	return (
		<span className="pending-badge" data-status="running" title={label} aria-label={label}>
			{count}
		</span>
	);
}

function PendingBadge({
	count,
	status,
}: {
	readonly count: number;
	readonly status: PendingOperationStatus | undefined;
}): ReactElement | null {
	if (count === 0) return null;
	const resolved = status ?? "pending";
	const label = pendingLabel(count, resolved);
	return (
		<span className="pending-badge" data-status={resolved} title={label} aria-label={label}>
			{count}
		</span>
	);
}

function NodeBadge({ data }: { readonly data: NodeData }): ReactElement | null {
	if (data.pendingCount > 0) return <PendingBadge count={data.pendingCount} status={data.pendingStatus} />;
	if (data.kind === "handler") return <InFlightBadge count={data.inFlightCount} />;
	return null;
}

function NodeTip({ data }: { readonly data: NodeData }): ReactElement {
	return (
		<div className="node-tip" role="tooltip">
			<span className="node-tip-kind">{data.kind}</span>
			<strong>{data.name}</strong>
			<span>
				{data.kind === "place" ? "Colour set" : "Variables"}: {data.detail || "none"}
			</span>
			<span>{tipState(data)}</span>
			{data.pendingCount > 0 && <span>{pendingLabel(data.pendingCount, data.pendingStatus)}</span>}
		</div>
	);
}

/**
 * The state of a node as attributes, for `style.css` and for a host's checks. Every node has `data-active`,
 * `data-enabled` and `data-tokens`. Handler nodes also expose `data-in-flight`.
 */
function stateAttributes(data: NodeData): {
	readonly "data-active": boolean;
	readonly "data-enabled": boolean;
	readonly "data-tokens": number;
	readonly "data-in-flight"?: number | undefined;
	readonly "data-pending"?: number | undefined;
	readonly "data-pending-status"?: PendingOperationStatus | undefined;
} {
	const pending =
		data.pendingCount > 0
			? { "data-pending": data.pendingCount, "data-pending-status": data.pendingStatus ?? "pending" }
			: {};
	if (data.kind === "place") {
		return { "data-active": false, "data-enabled": false, "data-tokens": data.tokenCount, ...pending };
	}
	const inFlight = data.kind === "handler" ? { "data-in-flight": data.inFlightCount } : {};
	return {
		"data-active": data.occurring,
		"data-enabled": data.bindingCount > 0,
		"data-tokens": 0,
		...inFlight,
		...pending,
	};
}

/** Displays supplied counts and enablement. The browser never evaluates the net. */
function PetriNode({ data, selected }: NodeProps<DisplayNode>): ReactElement {
	return (
		<div className={`petri-node ${data.kind}`} data-selected={selected} {...stateAttributes(data)}>
			{sides.map((side) => (
				<Handle key={`in-${side}`} id={`in-${side}`} type="target" position={side} isConnectable={false} />
			))}
			{data.kind === "place" ? (
				<PlaceShape tokenCount={data.tokenCount} />
			) : (
				<Bar key={data.firedPulse} fired={data.firedPulse > 0} />
			)}
			<NodeBadge data={data} />
			<div className="node-name">{data.name}</div>
			<NodeTip data={data} />
			{sides.map((side) => (
				<Handle key={`out-${side}`} id={`out-${side}`} type="source" position={side} isConnectable={false} />
			))}
		</div>
	);
}

const nodeTypes = { petri: PetriNode };
const edgeTypes = { replay: ReplayEdge };

/** The layout's point for a node: the top-left corner of its shape. */
function cornerOf(positions: NodePositions, id: string): { x: number; y: number } {
	const found = positions[id];
	if (found === undefined) throw new Error(`No layout for ${id}`);
	return found;
}

function arcHandles(
	positions: NodePositions,
	source: string,
	target: string,
): { sourceHandle: string; targetHandle: string } {
	const from = cornerOf(positions, source);
	const to = cornerOf(positions, target);
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	if (Math.abs(dx) > Math.abs(dy)) {
		return dx > 0
			? { sourceHandle: "out-right", targetHandle: "in-left" }
			: { sourceHandle: "out-left", targetHandle: "in-right" };
	}
	return dy > 0
		? { sourceHandle: "out-bottom", targetHandle: "in-top" }
		: { sourceHandle: "out-top", targetHandle: "in-bottom" };
}

/** The display state of a node before any frame is read: `nodeState` fills in the counts of each frame. */
function unmarked({ kind, name, detail }: ViewNode): NodeData {
	return kind === "place"
		? { kind, name, detail, tokenCount: 0, pendingCount: 0, pendingStatus: undefined }
		: {
				kind,
				name,
				detail,
				bindingCount: 0,
				inFlightCount: 0,
				occurring: false,
				firedPulse: 0,
				pendingCount: 0,
				pendingStatus: undefined,
			};
}

function isActiveFrame(node: TransitionData, frame: ViewFrame): boolean {
	if (node.name !== frame.label) return false;
	if (node.kind === "transition") return frame.kind === "occurrence";
	return frame.kind === "reserve" || frame.kind === "complete";
}

function matchesPulse(node: TransitionData, event: PulseEvent | null): boolean {
	if (event?.label !== node.name) return false;
	return node.kind === "transition" ? event.kind === "occurrence" : event.kind !== "occurrence";
}

/**
 * The node's display state at one frame. A frame speaks of places, transitions, and handlers by name.
 */
function nodeState(
	nodeId: string,
	node: NodeData,
	frame: ViewFrame,
	pulseEvent: PulseEvent | null,
	pulse: number,
	pending: readonly PendingOperation[],
): NodeData {
	const summary = pendingSummaryFor(pending, { id: nodeId, name: node.name });
	if (node.kind === "place") {
		return {
			...node,
			tokenCount: viewTokens(frame.marking, node.name).length,
			pendingCount: summary.count,
			pendingStatus: summary.status,
		};
	}
	return {
		...node,
		bindingCount: frame.enabled.filter(({ transition }) => transition === node.name).length,
		inFlightCount:
			node.kind === "handler" ? frame.inFlight.filter(({ transition }) => transition === node.name).length : 0,
		occurring: isActiveFrame(node, frame),
		firedPulse: matchesPulse(node, pulseEvent) ? pulse : 0,
		pendingCount: summary.count,
		pendingStatus: summary.status,
	};
}

/**
 * A selected node shows its arcs. An arc into an enabled transition is solid, and every other arc is dim.
 * `selectedId` and `enabledIds` are ids of nodes, as the ends of an arc are.
 */
function arcTone(arc: ViewArc, selectedId: string, enabledIds: ReadonlySet<string>): keyof typeof arrowheadOf {
	if (arc.source === selectedId || arc.target === selectedId) return "selected";
	return enabledIds.has(arc.target) ? "enabled" : "dimmed";
}

function ArcMarkers(): ReactElement {
	return (
		<svg className="arc-markers" aria-hidden="true">
			<defs>
				{Object.values(arrowheads).map((id) => (
					<marker
						key={id}
						id={id}
						viewBox="0 0 10 10"
						refX="9"
						refY="5"
						markerWidth="7"
						markerHeight="7"
						orient="auto-start-reverse"
					>
						<path d="M 0 0 L 10 5 L 0 10 z" />
					</marker>
				))}
			</defs>
		</svg>
	);
}

const noPending: readonly PendingOperation[] = [];

function producedTargetSet(
	nodes: readonly DisplayNode[],
	pulseEvent: PulseEvent | null,
): ReadonlySet<string> | undefined {
	if (pulseEvent?.kind !== "complete") return undefined;
	const names = new Set(pulseEvent.producedPlaces);
	return new Set(nodes.filter(({ data }) => data.kind === "place" && names.has(data.name)).map(({ id }) => id));
}

function pulseKindOf(pulseEvent: PulseEvent | null): PulseKind | undefined {
	return pulseEvent?.kind;
}

/** A display-only canvas. Selection changes the node inspector, not the net. */
export function NetCanvas({
	graph,
	frame,
	layout,
	pulse,
	pulseEvent,
	selected,
	theme,
	onSelect,
	pending,
}: {
	readonly graph: NetGraph;
	readonly frame: ViewFrame;
	readonly layout: NetLayout;
	/** Rises on each forward step. 0 shows no travel. */
	readonly pulse: number;
	/** The transition or handler step whose arcs carry the travel and whose bar flashes. */
	readonly pulseEvent: PulseEvent | null;
	readonly selected: string;
	readonly theme: ViewerTheme;
	readonly onSelect: (id: string) => void;
	readonly pending?: readonly PendingOperation[] | undefined;
}): ReactElement {
	const { positions } = layout;
	const pendingOps = pending ?? noPending;
	// Keep React Flow's measured dimensions when the frame changes the display data. The state takes the nodes
	// once, at mount: a host with another topology mounts a new canvas, by `key`. The corners of the nodes, like
	// the routes and the handles of the arcs below, are read from the layout at each render, so the corner that
	// the state holds is read by nobody.
	const [measuredNodes, , onNodesChange] = useNodesState<DisplayNode>(
		graph.nodes.map((node) => ({
			id: node.id,
			type: "petri",
			position: cornerOf(positions, node.id),
			data: unmarked(node),
		})),
	);
	const nodes: DisplayNode[] = measuredNodes.map((node) => ({
		...node,
		position: cornerOf(positions, node.id),
		selected: selected === node.id,
		data: nodeState(node.id, node.data, frame, pulseEvent, pulse, pendingOps),
	}));
	const enabledIds = new Set(
		nodes.filter(({ data }) => data.kind !== "place" && data.bindingCount > 0).map(({ id }) => id),
	);
	// An arc knows its ends by id, so the stepped transition/handler goes to the arcs as its node id.
	const firedId = nodes.find(({ data }) => data.kind !== "place" && data.firedPulse > 0)?.id ?? null;
	const producedTargets = producedTargetSet(nodes, pulseEvent);
	const pulseKind = pulseKindOf(pulseEvent);
	const edges: Edge[] = graph.arcs.map((arc) => {
		const tone = arcTone(arc, selected, enabledIds);
		return {
			...arc,
			...arcHandles(positions, arc.source, arc.target),
			type: "replay",
			className: `arc-${tone}`,
			data: {
				pulse,
				firedId,
				pulseKind,
				producedTargets,
				route: layout.routes[arc.id] ?? [],
				inscriptionPoint: layout.inscriptionPoints[arc.id],
			},
			markerEnd: arrowheadOf[tone],
			label: tone === "selected" ? arc.label : undefined,
		};
	});
	return (
		<>
			<ArcMarkers />
			<ReactFlow
				colorMode={colorModes[theme]}
				nodes={nodes}
				onNodesChange={onNodesChange}
				edges={edges}
				nodeTypes={nodeTypes}
				edgeTypes={edgeTypes}
				fitView
				fitViewOptions={fitOptions}
				minZoom={0.05}
				maxZoom={2}
				nodesDraggable={false}
				nodesConnectable={false}
				deleteKeyCode={null}
				edgesFocusable={false}
				onNodeClick={(_event, node) => {
					onSelect(node.id);
				}}
				aria-label="Petri net"
			>
				<Controls showInteractive={false} />
			</ReactFlow>
		</>
	);
}
