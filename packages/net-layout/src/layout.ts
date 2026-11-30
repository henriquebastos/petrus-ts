import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkExtendedEdge } from "elkjs/lib/elk.bundled.js";
import type { NetGraph, NetLayout, Point } from "@petrus/net-view-model";

/** About the width of one character of a node's name in the display's 13-unit label. A wider guess spreads the layers. */
const nameCharacter = 6.5;

/**
 * An inscription in the display: 12-unit monospace text with 2 units of its box at each side.
 * `frame` is the rest of that box above and below, and a gap.
 */
const inscription = { character: 7.2, side: 2, height: 14, frame: 7 };
/** What the display draws of a name: a line under the shape, a little wider than its text. */
const nameLine = { padding: 6, gap: 4, height: 17 };
/** How far from its arc an inscription may sit, tried from the nearest. */
const distances = Array.from({ length: 15 }, (_, index) => (index + 1) * 6);

type Segment = { readonly from: Point; readonly to: Point; readonly length: number };
type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
type Shape = { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number };
/** A point of a route and the direction of the route there, as a vector of length 1. */
type Middle = { readonly at: Point; readonly along: Point };

function segmentsOf(route: readonly Point[]): readonly Segment[] {
	return route.slice(1).flatMap((to, index) => {
		const from = route[index];
		return from === undefined ? [] : [{ from, to, length: Math.hypot(to.x - from.x, to.y - from.y) }];
	});
}

function pointOn({ from, to, length }: Segment, distance: number): Middle {
	const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
	return { at: { x: from.x + along.x * distance, y: from.y + along.y * distance }, along };
}

/**
 * The point halfway along a route, where a display puts the arc's inscription. ELK gets no arc labels:
 * each label it places takes room between two layers, and the inscriptions of a net are as long as `expression`.
 */
function middle(route: readonly Point[]): Middle | undefined {
	const segments = segmentsOf(route).filter(({ length }) => length > 0);
	let left = segments.reduce((sum, { length }) => sum + length, 0) / 2;
	for (const segment of segments) {
		if (segment.length >= left) return pointOn(segment, left);
		left -= segment.length;
	}
	const start = route[0];
	return start === undefined ? undefined : { at: start, along: { x: 1, y: 0 } };
}

/** The shape of a node and the line of its name below it. */
function drawn({ x = 0, y = 0, width = 0, height = 0 }: Shape, name: string): readonly Box[] {
	const centre = x + width / 2;
	const half = (name.length * nameCharacter + nameLine.padding) / 2;
	const top = y + height + nameLine.gap;
	return [
		{ left: x, top: y, right: x + width, bottom: y + height },
		{ left: centre - half, top, right: centre + half, bottom: top + nameLine.height },
	];
}

/** An inscription with its centre at `centre`, and `margin` units around it. */
function boxOf(text: string, centre: Point, margin: number): Box {
	const wide = (text.length * inscription.character) / 2 + inscription.side + margin;
	const high = inscription.height / 2 + margin;
	return { left: centre.x - wide, top: centre.y - high, right: centre.x + wide, bottom: centre.y + high };
}

function overlap(a: Box, b: Box): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * Where an arc's inscription reads whole: halfway along the route when no node hides any of the text there,
 * as on a long arc. On an arc shorter than the text the nodes at its ends hide it, so it sits beside the arc:
 * at the nearest distance where its frame is clear of every node's shape and name, the upper side first.
 */
function inscriptionPoint(text: string, { at, along }: Middle, nodes: readonly Box[]): Point {
	const clear = (centre: Point, margin: number): boolean =>
		!nodes.some((node) => overlap(node, boxOf(text, centre, margin)));
	if (clear(at, 0)) return at;
	const up = along.x >= 0 ? { x: along.y, y: -along.x } : { x: -along.y, y: along.x };
	const beside = distances.flatMap((distance) => [
		{ x: at.x + up.x * distance, y: at.y + up.y * distance },
		{ x: at.x - up.x * distance, y: at.y - up.y * distance },
	]);
	return beside.find((centre) => clear(centre, inscription.frame)) ?? at;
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
	const names = new Map(graph.nodes.map(({ id, name }) => [id, name]));
	const nodes = (laidOut.children ?? []).flatMap((node) => drawn(node, names.get(node.id) ?? ""));
	const inscriptions = new Map(graph.arcs.map(({ id, label }) => [id, label]));
	return {
		labels: Object.fromEntries(
			routes.flatMap(([id, route]) => {
				const halfway = middle(route);
				return halfway === undefined ? [] : [[id, inscriptionPoint(inscriptions.get(id) ?? "", halfway, nodes)]];
			}),
		),
		positions: Object.fromEntries(
			(laidOut.children ?? []).map((node) => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }]),
		),
		routes: Object.fromEntries(routes),
	};
}
