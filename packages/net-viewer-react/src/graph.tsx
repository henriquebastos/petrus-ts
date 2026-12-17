import type { ReactElement } from "react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import { Controls, Handle, Position, ReactFlow, useNodesState } from "@xyflow/react";
import type { NetGraph, NetLayout, ViewArc, ViewFrame, ViewNode, ViewOccurrencePhase } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";
import type { PendingOperation, PendingOperationStatus } from "./actions.tsx";
import { pendingSummaryFor } from "./actions.tsx";
import { ReplayEdge } from "./replay-edge.tsx";
import type { ViewerTheme } from "./theme.tsx";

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
	readonly kind: "transition";
	readonly name: string;
	readonly detail: string;
	/** The number of enabled bindings of the transition at the frame. */
	readonly bindingCount: number;
	/** The number of tokens currently executing inside this transition at the frame. */
	readonly busyCount: number;
	/** The frame at the cursor is an occurrence of this transition. */
	readonly occurring: boolean;
	/** The pulse of the forward step in which this transition fired, and 0 for every other transition. */
	readonly firedPulse: number;
	/** Pending operations targeting this transition. */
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
	return data.bindingCount > 0 ? counted(data.bindingCount, "enabled binding") : "not enabled";
}

function pendingLabel(count: number, status: PendingOperationStatus | undefined): string {
	return `${counted(count, "pending operation")} (${status ?? "pending"})`;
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

function BusyBadge({ count }: { readonly count: number }): ReactElement | null {
	if (count === 0) return null;
	const label = `${String(count)} running`;
	return (
		<span className="busy-badge" title={`${label} at this frame`} aria-label={label}>
			{count}
		</span>
	);
}

function busyTipLabel(data: NodeData): string | null {
	return data.kind === "transition" && data.busyCount > 0 ? `${String(data.busyCount)} running at this frame` : null;
}

function NodeTip({ data }: { readonly data: NodeData }): ReactElement {
	const busyLabel = busyTipLabel(data);
	return (
		<div className="node-tip" role="tooltip">
			<span className="node-tip-kind">{data.kind}</span>
			<strong>{data.name}</strong>
			<span>
				{data.kind === "place" ? "Colour set" : "Variables"}: {data.detail || "none"}
			</span>
			<span>{tipState(data)}</span>
			{busyLabel !== null && <span>{busyLabel}</span>}
			{data.pendingCount > 0 && <span>{pendingLabel(data.pendingCount, data.pendingStatus)}</span>}
		</div>
	);
}

type NodeStateAttributes = {
	readonly "data-active": boolean;
	readonly "data-enabled": boolean;
	readonly "data-tokens": number;
	readonly "data-executing"?: boolean | undefined;
	readonly "data-busy"?: number | undefined;
	readonly "data-pending"?: number | undefined;
	readonly "data-pending-status"?: PendingOperationStatus | undefined;
};

function transitionAttributes(
	data: TransitionData,
): Pick<NodeStateAttributes, "data-active" | "data-enabled" | "data-tokens" | "data-executing" | "data-busy"> {
	return {
		"data-active": data.occurring,
		"data-enabled": data.bindingCount > 0,
		"data-tokens": 0,
		"data-executing": data.busyCount > 0,
		...(data.busyCount > 0 ? { "data-busy": data.busyCount } : {}),
	};
}

/**
 * The state of a node as attributes, for `style.css` and for a host's checks. Every node has `data-active`,
 * `data-enabled` and `data-tokens`, so a place is never active or enabled, and a transition has 0 tokens.
 * Executing attributes reflect `frame.busy`, while pending attributes reflect live pending operations.
 */
function stateAttributes(data: NodeData): NodeStateAttributes {
	const pending =
		data.pendingCount > 0
			? { "data-pending": data.pendingCount, "data-pending-status": data.pendingStatus ?? "pending" }
			: {};
	return data.kind === "place"
		? { "data-active": false, "data-enabled": false, "data-tokens": data.tokenCount, ...pending }
		: { ...transitionAttributes(data), ...pending };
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
			{data.kind === "transition" && <BusyBadge count={data.busyCount} />}
			<PendingBadge count={data.pendingCount} status={data.pendingStatus} />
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
				busyCount: 0,
				occurring: false,
				firedPulse: 0,
				pendingCount: 0,
				pendingStatus: undefined,
			};
}

function busyCountOf(frame: ViewFrame, name: string): number {
	return frame.busy === undefined ? 0 : viewTokens(frame.busy, name).length;
}

/**
 * The node's display state at one frame. A frame speaks of places and transitions by name, so the marking, the
 * enabled bindings and the occurrence are read by `node.name`: the label of an occurrence is the name of its
 * transition. Only the transition that fired in the last forward step gets the pulse.
 */
function nodeState(
	nodeId: string,
	node: NodeData,
	frame: ViewFrame,
	firedName: string | null,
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
		busyCount: busyCountOf(frame, node.name),
		occurring: frame.kind === "occurrence" && node.name === frame.label,
		firedPulse: node.name === firedName ? pulse : 0,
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

/** A display-only canvas. Selection changes the node inspector, not the net. */
export function NetCanvas({
	graph,
	frame,
	layout,
	pulse,
	fired: firedName,
	firedPhase,
	firedVariant,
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
	/** The name of the transition whose arcs carry the travel and whose bar flashes. */
	readonly fired: string | null;
	/** Phase of the fired occurrence in an authored projection, when folded. */
	readonly firedPhase?: ViewOccurrencePhase | undefined;
	/** Handler variant of the fired occurrence in an authored projection, when applicable. */
	readonly firedVariant?: string | undefined;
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
		data: nodeState(node.id, node.data, frame, firedName, pulse, pendingOps),
	}));
	const enabledIds = new Set(
		nodes.filter(({ data }) => data.kind === "transition" && data.bindingCount > 0).map(({ id }) => id),
	);
	// An arc knows its ends by id, so the fired transition goes to the arcs as an id: that of the one node with a pulse.
	const firedId = nodes.find(({ data }) => data.kind === "transition" && data.firedPulse > 0)?.id ?? null;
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
				firedPhase,
				firedVariant,
				arcVariants: arc.variants,
				route: layout.routes[arc.id] ?? [],
				inscriptionPoint: layout.inscriptionPoints[arc.id],
			},
			markerEnd: arrowheadOf[tone],
			label: arc.variants !== undefined || tone === "selected" ? arc.label : undefined,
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
