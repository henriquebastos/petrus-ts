import type { ReactElement } from "react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import { Controls, Handle, Position, ReactFlow, useNodesState } from "@xyflow/react";
import type { NetGraph, NetLayout, ViewArc, ViewFrame, ViewNode } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";
import { ReplayEdge } from "./replay-edge.tsx";
import type { ViewerTheme } from "./theme.tsx";

type NodeData = {
	readonly name: string;
	readonly kind: ViewNode["kind"];
	readonly detail: string;
	readonly tokens: number;
	readonly bindings: number;
	readonly active: boolean;
	readonly flash: number;
};
type DisplayNode = Node<NodeData, "petri">;

/** Node coordinates supplied by a host, independently of its layout engine. */
export type NodePositions = NetLayout["positions"];

const sides = [Position.Top, Position.Right, Position.Bottom, Position.Left] as const;
/** A place shows one dot per token up to this number, and the number itself above it. */
const dotLimit = 4;
/** A small margin, so a wide net is not drawn smaller than it must be; a small net stops near its natural size. */
const fitOptions = { padding: 0.08, maxZoom: 1.2 } as const;
const colorModes = { system: "system", mocha: "dark", latte: "light" } as const;
const arrows = { dimmed: "petrus-arrow", active: "petrus-arrow", selected: "petrus-arrow-selected" } as const;

function counted(count: number, noun: string): string {
	return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function PlaceShape({ tokens }: { readonly tokens: number }): ReactElement {
	return (
		<div className="shape" role="img" aria-label={counted(tokens, "token")}>
			{tokens > dotLimit ? (
				<span className="token-count">{tokens}</span>
			) : (
				<span className="token-dots">
					{Array.from({ length: tokens }, (_, index) => (
						<i key={index} className="token-dot" />
					))}
				</span>
			)}
		</div>
	);
}

/** The flash plays once when the bar is mounted, so a new `key` replays it for each forward step. */
function Bar({ flash }: { readonly flash: boolean }): ReactElement {
	return <div className="shape" data-flash={flash} />;
}

function tipState({ kind, tokens, bindings }: NodeData): string {
	if (kind === "place") return counted(tokens, "token");
	return bindings > 0 ? counted(bindings, "enabled binding") : "not enabled";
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
		</div>
	);
}

/** Displays supplied counts and enablement. The browser never evaluates the net. */
function PetriNode({ data, selected }: NodeProps<DisplayNode>): ReactElement {
	return (
		<div
			className={`petri-node ${data.kind}`}
			data-selected={selected}
			data-active={data.active}
			data-enabled={data.bindings > 0}
			data-tokens={data.tokens}
		>
			{sides.map((side) => (
				<Handle key={`in-${side}`} id={`in-${side}`} type="target" position={side} isConnectable={false} />
			))}
			{data.kind === "place" ? <PlaceShape tokens={data.tokens} /> : <Bar key={data.flash} flash={data.flash > 0} />}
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

function position(positions: NodePositions, id: string): { x: number; y: number } {
	const found = positions[id];
	if (found === undefined) throw new Error(`No layout for ${id}`);
	return found;
}

function arcHandles(
	positions: NodePositions,
	source: string,
	target: string,
): { sourceHandle: string; targetHandle: string } {
	const from = position(positions, source);
	const to = position(positions, target);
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

/** The node's display state at one frame. `flash` reaches only the bar of the transition that just fired. */
function nodeState(node: NodeData, frame: ViewFrame, flash: (transition: string) => number): NodeData {
	if (node.kind === "place") return { ...node, tokens: viewTokens(frame.marking, node.name).length };
	return {
		...node,
		bindings: frame.enabled.filter(({ transition }) => transition === node.name).length,
		active: frame.kind === "occurrence" && node.name === frame.label,
		flash: flash(node.name),
	};
}

/** A selected node shows its arcs. An arc into an enabled transition is solid, and every other arc is dim. */
function arcTone(arc: ViewArc, selected: string, enabled: ReadonlySet<string>): keyof typeof arrows {
	if (arc.source === selected || arc.target === selected) return "selected";
	return enabled.has(arc.target) ? "active" : "dimmed";
}

function ArcMarkers(): ReactElement {
	return (
		<svg className="arc-markers" aria-hidden="true">
			<defs>
				{[arrows.dimmed, arrows.selected].map((id) => (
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

/** A read-only canvas. Selection changes the inspector, not the net. */
export function NetCanvas({
	recording,
	frame,
	layout,
	pulse,
	fired,
	selected,
	theme,
	onSelect,
}: {
	readonly recording: NetGraph;
	readonly frame: ViewFrame;
	readonly layout: NetLayout;
	/** Rises on each forward step. 0 shows no travel. */
	readonly pulse: number;
	/** The transition whose arcs carry the travel and whose bar flashes. */
	readonly fired: string | null;
	readonly selected: string;
	readonly theme: ViewerTheme;
	readonly onSelect: (id: string) => void;
}): ReactElement {
	const { positions } = layout;
	// Keep React Flow's measured dimensions when replay changes the display data.
	const [measuredNodes, , onNodesChange] = useNodesState<DisplayNode>(
		recording.nodes.map((node) => ({
			id: node.id,
			type: "petri",
			position: position(positions, node.id),
			data: {
				name: node.name,
				kind: node.kind,
				detail: node.detail,
				tokens: 0,
				bindings: 0,
				active: false,
				flash: 0,
			},
		})),
	);
	const nodes: DisplayNode[] = measuredNodes.map((node) => ({
		...node,
		selected: selected === node.id,
		data: nodeState(node.data, frame, (transition) => (transition === fired ? pulse : 0)),
	}));
	const enabled = new Set(nodes.filter(({ data }) => data.bindings > 0).map(({ id }) => id));
	const travelling = nodes.find(({ data }) => data.flash > 0)?.id ?? null;
	const edges: Edge[] = recording.arcs.map((arc) => {
		const tone = arcTone(arc, selected, enabled);
		return {
			...arc,
			...arcHandles(positions, arc.source, arc.target),
			type: "replay",
			className: `arc-${tone}`,
			data: {
				pulse,
				transition: travelling,
				route: layout.routes[arc.id] ?? [],
				labelPosition: layout.labels[arc.id],
			},
			markerEnd: arrows[tone],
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
