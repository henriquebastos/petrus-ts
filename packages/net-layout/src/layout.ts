import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkExtendedEdge } from "elkjs/lib/elk.bundled.js";
import type { NetGraph, NetLayout, Point } from "@petrus/net-view-model";

// Two texts, and one word for each in this file. A node's text is its "name". An arc's text is its
// "inscription": the model calls it `arc.label`, and calls the place of each one `NetLayout.labels`.
// ELK's own `labels` are the text of a node, so here they carry names.

/** The shapes of the display: a place is a circle and a transition is a bar, both `height` high. */
const shape = { width: { place: 50, transition: 20 }, height: 50 };

/** About the width of one character of a node's name in the display's 13-unit text. A wider guess spreads the layers. */
const nameCharacter = 6.5;
/**
 * The room that ELK keeps for a name under its shape, as high as this and as wide as the text alone:
 * the width of the longest name is the width of a layer.
 */
const nameRoomHeight = 20;
/**
 * What the display paints of a name, which an inscription must not cover: one line of text `gap` units under
 * the shape, with `padding` units of background shared by its two sides. It is wider than the room ELK keeps,
 * and ELK's place for the name is not read: the display centres the name under the shape itself.
 */
const nameBox = { padding: 6, gap: 4, height: 17 };

/**
 * An inscription in the display: 12-unit monospace text in a box that adds `side` units at each side and
 * 4 above and below. `clearance` is the room that an inscription beside its arc keeps free of nodes on each of
 * its four sides: above and below, those 4 units of the box and a gap of 3; at the sides, a gap of 7.
 */
const inscription = { character: 7.2, side: 2, height: 14, clearance: 7 };
/** How far from the halfway point of its arc an inscription may sit: 6, 12 and so on up to 90, tried from the nearest. */
const distancesFromArc = Array.from({ length: 15 }, (_, index) => (index + 1) * 6);

type Segment = { readonly from: Point; readonly to: Point; readonly length: number };
type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
/** A node as ELK returns it: `x` and `y` are its top-left corner. */
type LaidOutNode = { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number };
/** A point of a route and the direction of the route there, as a vector of length 1. */
type RoutePoint = { readonly at: Point; readonly along: Point };

function segmentsOf(route: readonly Point[]): readonly Segment[] {
	return route.slice(1).flatMap((to, index) => {
		const from = route[index];
		return from === undefined ? [] : [{ from, to, length: Math.hypot(to.x - from.x, to.y - from.y) }];
	});
}

function pointOn({ from, to, length }: Segment, distance: number): RoutePoint {
	const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
	return { at: { x: from.x + along.x * distance, y: from.y + along.y * distance }, along };
}

/**
 * The point halfway along a route, where a display puts the arc's inscription. ELK is not asked to place
 * inscriptions: each one that it places takes room between two layers, and `projectNet` of the view model
 * gives every output arc the ten characters of `expression`.
 */
function halfwayPoint(route: readonly Point[]): RoutePoint | undefined {
	const segments = segmentsOf(route).filter(({ length }) => length > 0);
	let remaining = segments.reduce((sum, { length }) => sum + length, 0) / 2;
	for (const segment of segments) {
		if (segment.length >= remaining) return pointOn(segment, remaining);
		remaining -= segment.length;
	}
	const start = route[0];
	return start === undefined ? undefined : { at: start, along: { x: 1, y: 0 } };
}

/** The two boxes of a node that an inscription must not cover: its shape, and its name below the shape. */
function obstaclesOf({ x = 0, y = 0, width = 0, height = 0 }: LaidOutNode, name: string): readonly Box[] {
	const centre = x + width / 2;
	const half = (name.length * nameCharacter + nameBox.padding) / 2;
	const top = y + height + nameBox.gap;
	return [
		{ left: x, top: y, right: x + width, bottom: y + height },
		{ left: centre - half, top, right: centre + half, bottom: top + nameBox.height },
	];
}

/** The box of an inscription with its centre at `centre`, and `margin` units around it. */
function inscriptionBox(text: string, centre: Point, margin: number): Box {
	const wide = (text.length * inscription.character) / 2 + inscription.side + margin;
	const high = inscription.height / 2 + margin;
	return { left: centre.x - wide, top: centre.y - high, right: centre.x + wide, bottom: centre.y + high };
}

function overlap(a: Box, b: Box): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * The centre of an arc's inscription: the halfway point of the route when no obstacle hides any of the text
 * there, as on a long arc. On an arc shorter than the text the nodes at its ends hide it, so it sits beside
 * the arc: on the line through the halfway point at a right angle to the route, at the nearest distance
 * where its box and its clearance touch no obstacle, and at each distance the upper side before the lower.
 * A vertical arc has no upper side: there the first side is the right of an arc that runs down, and the left
 * of one that runs up.
 *
 * When no distance is clear the result is the halfway point, where a node hides part of the text. Only nodes
 * are obstacles: two inscriptions may cover each other, as those of two arcs between the same pair of nodes.
 */
function inscriptionPoint(text: string, { at, along }: RoutePoint, obstacles: readonly Box[]): Point {
	const clear = (centre: Point, margin: number): boolean =>
		!obstacles.some((obstacle) => overlap(obstacle, inscriptionBox(text, centre, margin)));
	if (clear(at, 0)) return at;
	// The normal of the route that points up the screen, where y grows downwards.
	const firstSide = along.x >= 0 ? { x: along.y, y: -along.x } : { x: -along.y, y: along.x };
	const beside = distancesFromArc.flatMap((distance) => [
		{ x: at.x + firstSide.x * distance, y: at.y + firstSide.y * distance },
		{ x: at.x - firstSide.x * distance, y: at.y - firstSide.y * distance },
	]);
	return beside.find((centre) => clear(centre, inscription.clearance)) ?? at;
}

/**
 * Lays a net out from left to right. ELK's layered algorithm places every node and routes every arc, whatever
 * the graph: branches, cycles, parallel arcs, components that are not connected. This package then places each
 * arc's inscription on or beside its route. In the result `positions` are top-left corners of the shapes and
 * `labels` are centres of the inscriptions.
 */
export async function layoutNet(graph: NetGraph): Promise<NetLayout> {
	// The bundle is CommonJS, so its default import is the whole of `module.exports` and TypeScript types it as
	// the module: the constructor is its `default`. The bundle sets that property on the class it exports.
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
			width: shape.width[kind],
			height: shape.height,
			labels: [{ text: name, width: name.length * nameCharacter, height: nameRoomHeight }],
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
	const obstacles = (laidOut.children ?? []).flatMap((node) => obstaclesOf(node, names.get(node.id) ?? ""));
	const inscriptions = new Map(graph.arcs.map(({ id, label }) => [id, label]));
	return {
		labels: Object.fromEntries(
			routes.flatMap(([id, route]) => {
				// An arc for which ELK gives no section has an empty route, so no halfway point: it is in `routes`
				// and not in `labels`, and the display finds a path and a place for the text itself.
				const halfway = halfwayPoint(route);
				return halfway === undefined
					? []
					: [[id, inscriptionPoint(inscriptions.get(id) ?? "", halfway, obstacles)]];
			}),
		),
		positions: Object.fromEntries(
			(laidOut.children ?? []).map((node) => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }]),
		),
		routes: Object.fromEntries(routes),
	};
}
