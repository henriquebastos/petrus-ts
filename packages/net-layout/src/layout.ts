import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkExtendedEdge } from "elkjs/lib/elk.bundled.js";
import type { NetGraph, NetLayout, Point } from "@petrus/net-view-model";

/** About the width of one character of a node's name in the display's 13-unit label. A wider guess spreads the layers. */
const nameCharacter = 6.5;

type Segment = { readonly from: Point; readonly to: Point; readonly length: number };

function segmentsOf(route: readonly Point[]): readonly Segment[] {
	return route.slice(1).flatMap((to, index) => {
		const from = route[index];
		return from === undefined ? [] : [{ from, to, length: Math.hypot(to.x - from.x, to.y - from.y) }];
	});
}

/**
 * The point halfway along a route, where a display puts the arc's inscription. ELK gets no arc labels:
 * each label it places takes room between two layers, and the inscriptions of a net are as long as `expression`.
 */
function middle(route: readonly Point[]): Point | undefined {
	const segments = segmentsOf(route).filter(({ length }) => length > 0);
	let left = segments.reduce((sum, { length }) => sum + length, 0) / 2;
	for (const { from, to, length } of segments) {
		if (length >= left) {
			return { x: from.x + ((to.x - from.x) * left) / length, y: from.y + ((to.y - from.y) * left) / length };
		}
		left -= length;
	}
	return segments.at(-1)?.to ?? route[0];
}

/** Uses ELK's layered layout for branches, cycles, and disconnected components. */
export async function layoutNet(graph: NetGraph): Promise<NetLayout> {
	const elk = new ELK.default();
	const laidOut = await elk.layout({
		id: "net",
		layoutOptions: {
			"elk.algorithm": "layered",
			"elk.direction": "RIGHT",
			// Straight segments at any angle: right angles add two bends to every arc between rows.
			"elk.edgeRouting": "POLYLINE",
			"elk.spacing.nodeNode": "60",
			"elk.layered.spacing.nodeNodeBetweenLayers": "36",
			"elk.nodeLabels.placement": "OUTSIDE V_BOTTOM H_CENTER",
			"elk.randomSeed": "1",
		},
		children: graph.nodes.map(({ id, name, kind }) => ({
			id,
			width: kind === "transition" ? 20 : 50,
			height: 50,
			labels: [{ text: name, width: name.length * nameCharacter, height: 20 }],
		})),
		edges: graph.arcs.map(
			({ id, source, target }): ElkExtendedEdge => ({ id, sources: [source], targets: [target] }),
		),
	});
	const routes = laidOut.edges.map(
		(edge) =>
			[
				edge.id,
				(edge.sections ?? []).flatMap((section) => [
					section.startPoint,
					...(section.bendPoints ?? []),
					section.endPoint,
				]),
			] as const,
	);
	return {
		labels: Object.fromEntries(
			routes.flatMap(([id, route]) => {
				const point = middle(route);
				return point === undefined ? [] : [[id, point]];
			}),
		),
		positions: Object.fromEntries(
			(laidOut.children ?? []).map((node) => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }]),
		),
		routes: Object.fromEntries(routes),
	};
}
