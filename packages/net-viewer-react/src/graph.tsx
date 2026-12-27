import type { ReactElement } from "react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import { Controls, Handle, Position, ReactFlow, useNodesState } from "@xyflow/react";
import type { NetGraph, NetLayout, ViewArc, ViewFrame, ViewNode } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";
import type { PendingOperation, PendingOperationStatus } from "./actions.tsx";
import { pendingForNode, pendingSummaryFor } from "./actions.tsx";
import type { PulseKind } from "./replay-edge.tsx";
import { ReplayEdge } from "./replay-edge.tsx";
import type { ViewerTheme } from "./theme.tsx";

/** Describes the step whose arcs pulse and whose node(s) flash on a forward navigation move. */
export type PulseEvent = {
	readonly kind: PulseKind;
	readonly label: string;
	readonly labels?: readonly string[] | undefined;
	readonly activeArcIds?: readonly string[] | undefined;
};

type PlaceData = {
	readonly kind: "place";
	readonly name: string;
	readonly detail: string;
	readonly tokenCount: number;
	readonly pendingCount: number;
	readonly pendingStatus: PendingOperationStatus | undefined;
};
type TransitionData = {
	readonly kind: "transition" | "handler";
	readonly name: string;
	readonly detail: string;
	readonly source: boolean;
	readonly bindingCount: number | undefined;
	readonly inFlightCount: number;
	readonly occurring: boolean;
	readonly firedPulse: number;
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

function enablement(count: number | undefined): string {
	if (count === undefined) return "enablement unknown";
	return count > 0 ? counted(count, "enabled binding") : "not enabled";
}

function tipState(data: NodeData): string {
	if (data.kind === "place") return counted(data.tokenCount, "token");
	const enabled = enablement(data.bindingCount);
	if (data.inFlightCount > 0) {
		return `${counted(data.inFlightCount, "in-flight activation")} · ${enabled}`;
	}
	return data.source ? `source · ${enabled}` : enabled;
}

function pendingLabel(count: number, status: PendingOperationStatus | undefined): string {
	return `${counted(count, "pending operation")} (${status ?? "pending"})`;
}

function InFlightBadge({ count }: { readonly count: number }): ReactElement | null {
	if (count === 0) return null;
	const label = `${String(count)} running`;
	return (
		<span className="busy-badge" title={`${label} at this frame`} aria-label={label}>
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

function tipKindOf(data: NodeData): string {
	return data.kind !== "place" && data.source ? "source" : data.kind;
}

function NodeTip({ data }: { readonly data: NodeData }): ReactElement {
	return (
		<div className="node-tip" role="tooltip">
			<span className="node-tip-kind">{tipKindOf(data)}</span>
			<strong>{data.name}</strong>
			<span>
				{data.kind === "place" ? "Colour set" : "Variables"}: {data.detail || "none"}
			</span>
			<span>{tipState(data)}</span>
			{data.pendingCount > 0 && <span>{pendingLabel(data.pendingCount, data.pendingStatus)}</span>}
		</div>
	);
}

type NodeStateAttributes = {
	readonly "data-active": boolean;
	readonly "data-enabled": boolean | "unknown";
	readonly "data-tokens": number;
	readonly "data-executing"?: boolean | undefined;
	readonly "data-in-flight"?: number | undefined;
	readonly "data-source"?: boolean | undefined;
	readonly "data-pending"?: number | undefined;
	readonly "data-pending-status"?: PendingOperationStatus | undefined;
};

function transitionAttributes(data: TransitionData): NodeStateAttributes {
	const source = data.source ? { "data-source": true } : {};
	return {
		"data-active": data.occurring,
		"data-enabled": data.bindingCount === undefined ? "unknown" : data.bindingCount > 0,
		"data-tokens": 0,
		"data-executing": data.inFlightCount > 0,
		"data-in-flight": data.inFlightCount,
		...source,
	};
}

/**
 * The state of a node as attributes, for `style.css` and for a host's checks. Historical in-flight counts
 * (`data-in-flight`) and live pending operation counts (`data-pending`) remain separate.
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
			{data.kind !== "place" && <InFlightBadge count={data.inFlightCount} />}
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
function unmarked({ kind, name, detail, source }: ViewNode): NodeData {
	return kind === "place"
		? { kind, name, detail, tokenCount: 0, pendingCount: 0, pendingStatus: undefined }
		: {
				kind,
				name,
				detail,
				source: source === true,
				bindingCount: 0,
				inFlightCount: 0,
				occurring: false,
				firedPulse: 0,
				pendingCount: 0,
				pendingStatus: undefined,
			};
}

/** A reservation highlights only the starts in this frame, not every firing still in flight. */
export function reservedFirings(frame: Extract<ViewFrame, { kind: "reserve" }>): ViewFrame["inFlight"] {
	const started = new Set(frame.started ?? [frame.opId]);
	return frame.inFlight.filter((item) => started.has(item.opId));
}

/** Node highlights and pulses use the same firings. Only a frame without evidence needs its label. */
export function frameTransitions(frame: ViewFrame): readonly string[] {
	if (frame.kind === "initial" || frame.kind === "budget") return [];
	const firings = frame.kind === "reserve" ? reservedFirings(frame) : frame.completed;
	return firings === undefined ? [frame.label] : firings.map(({ transition }) => transition);
}

function matchesPulse(node: TransitionData, event: PulseEvent | null): boolean {
	if (event === null) return false;
	return event.labels !== undefined ? event.labels.includes(node.name) : event.label === node.name;
}

function nodeState(
	node: NodeData,
	frame: ViewFrame,
	active: ReadonlySet<string>,
	pulseEvent: PulseEvent | null,
	pulse: number,
	pending: readonly PendingOperation[],
): NodeData {
	const summary = pendingSummaryFor(pending);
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
		bindingCount:
			frame.enabledError === undefined
				? frame.enabled.filter(({ transition }) => transition === node.name).length
				: undefined,
		inFlightCount: frame.inFlight.filter(({ transition }) => transition === node.name).length,
		occurring: active.has(node.name),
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

function activeArcSet(pulseEvent: PulseEvent | null): ReadonlySet<string> | undefined {
	return pulseEvent?.activeArcIds === undefined ? undefined : new Set(pulseEvent.activeArcIds);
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
	readonly pulse: number;
	readonly pulseEvent: PulseEvent | null;
	readonly selected: string;
	readonly theme: ViewerTheme;
	readonly onSelect: (id: string) => void;
	readonly pending?: readonly PendingOperation[] | undefined;
}): ReactElement {
	const { positions } = layout;
	const [measuredNodes, , onNodesChange] = useNodesState<DisplayNode>(
		graph.nodes.map((node) => ({
			id: node.id,
			type: "petri",
			position: cornerOf(positions, node.id),
			data: unmarked(node),
		})),
	);
	const active = new Set(frameTransitions(frame));
	const ids = new Set(graph.nodes.map(({ id }) => id));
	const nodes: DisplayNode[] = measuredNodes.map((node) => ({
		...node,
		position: cornerOf(positions, node.id),
		selected: selected === node.id,
		data: nodeState(
			node.data,
			frame,
			active,
			pulseEvent,
			pulse,
			pendingForNode(pending, { id: node.id, name: node.data.name }, ids),
		),
	}));
	const enabledIds = new Set(
		nodes.filter(({ data }) => data.kind !== "place" && (data.bindingCount ?? 0) > 0).map(({ id }) => id),
	);
	const firedId = nodes.find(({ data }) => data.kind !== "place" && data.firedPulse > 0)?.id ?? null;
	const activeArcIds = activeArcSet(pulseEvent);
	const pulseKind = pulseEvent?.kind;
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
				activeArcIds,
				arcIds: arc.arcIds,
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
