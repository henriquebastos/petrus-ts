import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkEdgeSection, ElkExtendedEdge, ElkNode } from "elkjs/lib/elk.bundled.js";
import type { NetGraph, NetLayout, Point } from "@petrus/net-view-model";

// Two texts, and one word for each in this file. A node's text is its "name". An arc's text is its
// "inscription": the model calls it `arc.label`, and holds the point of each one in `NetLayout.inscriptionPoints`.
// ELK's own `labels` are the text of a node, so here they carry names.
//
// "The display" is the default renderer, `packages/net-viewer-react`: `src/style.css` paints the shapes
// (`.place .shape`, `.transition .shape`), the name (`.node-name`) and the text of an inscription
// (`.react-flow__edge-text`), and React Flow paints the box of an inscription. The sizes below are copied from
// there by hand, in the units of that stylesheet at zoom 1; nothing checks that the two agree.

/** The shapes of the display: a place is a circle, a transition is a narrow bar, and a handler is a wider framed bar. */
const shape = { width: { place: 50, transition: 20, handler: 26 }, height: 50 } as const;

/**
 * About the width of one character of a node's name in the display's 13-unit text. A wider guess spreads the layers.
 */
const nameCharacter = 6.5;
/**
 * The room that ELK keeps for a name under its shape, as high as this and as wide as the text alone:
 * the width of the longest name is the width of a layer. The room is smaller than what the display paints
 * (`nameBox`): 1 unit less high, and without the background at the sides.
 */
const nameRoomHeight = 20;
/**
 * What the display paints of a name, which an inscription must not cover: one line of text `gap` units under
 * the shape, `height` high, with `side` units of background at each side. ELK's position for the name is not
 * read: the display centres the name under the shape itself.
 */
const nameBox = { side: 3, gap: 4, height: 17 } as const;

/**
 * An inscription in the display: 12-unit monospace text, one line `lineHeight` high, in a box that adds
 * `boxSide` units at each side and `boxAbove` units above and below, so the box is 22 high.
 */
const inscription = { character: 7.2, lineHeight: 14, boxSide: 2, boxAbove: 4 } as const;
/**
 * The margin that `inscriptionBox` gets for an inscription beside its arc, the same on its four sides. Above
 * and below it is the rest of the painted box and a gap of 3. At the sides, where `inscriptionBox` counts the
 * painted box itself, all of it is gap.
 */
const clearance = inscription.boxAbove + 3;
/**
 * How far from the halfway point of its arc an inscription may sit: 6, 12 and so on up to 90, tried from the nearest.
 */
const distancesFromArc: readonly number[] = Array.from({ length: 15 }, (_, index) => (index + 1) * 6);

/** The points of an arc's route, from its source to its target. There is a first one: `routeOf` gives no empty route. */
type Route = readonly [Point, ...Point[]];
type Segment = { readonly from: Point; readonly to: Point; readonly length: number };
type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
/** A node that ELK has laid out: `x` and `y` are its top-left corner. */
type LaidOutNode = {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
};
/** A vector of length 1. */
type Direction = Point;
/** A point of a route and the direction of the route there. */
type RoutePoint = { readonly at: Point; readonly along: Direction };

function segmentsOf(route: readonly Point[]): readonly Segment[] {
	return route.slice(1).flatMap((to, index) => {
		const from = route[index];
		return from === undefined ? [] : [{ from, to, length: Math.hypot(to.x - from.x, to.y - from.y) }];
	});
}

/** The point at `distance` from the start of a segment. The segment has a length: a caller drops those of length 0. */
function pointOn({ from, to, length }: Segment, distance: number): RoutePoint {
	const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
	return { at: { x: from.x + along.x * distance, y: from.y + along.y * distance }, along };
}

/**
 * The point halfway along a route, where the display puts the arc's inscription when nothing hides it there.
 * A route with no length, which is one point or several at the same spot, gives its first point with the
 * direction to the right.
 */
function halfwayPoint(route: Route): RoutePoint {
	const segments = segmentsOf(route).filter(({ length }) => length > 0);
	let remaining = segments.reduce((sum, { length }) => sum + length, 0) / 2;
	for (const segment of segments) {
		if (segment.length >= remaining) return pointOn(segment, remaining);
		remaining -= segment.length;
	}
	return { at: route[0], along: { x: 1, y: 0 } };
}

/** The two boxes of a node that an inscription must not cover: its shape, and its name below the shape. */
function obstaclesOf({ x, y, width, height }: LaidOutNode, name: string): readonly Box[] {
	const centre = x + width / 2;
	const halfWidth = (name.length * nameCharacter) / 2 + nameBox.side;
	const top = y + height + nameBox.gap;
	return [
		{ left: x, top: y, right: x + width, bottom: y + height },
		{ left: centre - halfWidth, top, right: centre + halfWidth, bottom: top + nameBox.height },
	];
}

/**
 * What an inscription with its centre at `centre` must keep free of obstacles, with `margin` units around it.
 * With no margin it is as wide as the painted box and only as high as the line of text: an obstacle may then
 * cover the 4 units of the painted box above and below the text, and not the text.
 */
function inscriptionBox(text: string, centre: Point, margin: number): Box {
	const halfWidth = (text.length * inscription.character) / 2 + inscription.boxSide + margin;
	const halfHeight = inscription.lineHeight / 2 + margin;
	return {
		left: centre.x - halfWidth,
		top: centre.y - halfHeight,
		right: centre.x + halfWidth,
		bottom: centre.y + halfHeight,
	};
}

function paintedInscriptionBox(text: string, centre: Point): Box {
	const halfWidth = (text.length * inscription.character) / 2 + inscription.boxSide;
	const halfHeight = inscription.lineHeight / 2 + inscription.boxAbove;
	return {
		left: centre.x - halfWidth,
		top: centre.y - halfHeight,
		right: centre.x + halfWidth,
		bottom: centre.y + halfHeight,
	};
}

/** True when the two boxes share some area. Two boxes that only share an edge do not overlap. */
function overlap(a: Box, b: Box): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * The centre of an arc's inscription: the halfway point of the route when `inscriptionBox` with no margin
 * overlaps no obstacle there, as on a long arc. The obstacles are those of every node of the net, not only of
 * the two at the ends of the arc. Most often it is those two that hide the text, on an arc shorter than it.
 * The inscription then sits beside the arc: on the line through the halfway point at a right angle to the
 * route, at the nearest distance where `inscriptionBox` with `clearance` overlaps no obstacle, and at each
 * distance the upper side before the lower. A vertical arc has no upper side: there the first side is the
 * right of an arc that runs down, and the left of one that runs up.
 *
 * When no distance is clear the result is the halfway point, where an obstacle hides part of the text. Node
 * shapes, node names and previously placed non-empty inscriptions all act as obstacles.
 */
function inscriptionPoint(text: string, { at, along }: RoutePoint, obstacles: readonly Box[]): Point {
	const clear = (centre: Point, margin: number): boolean =>
		!obstacles.some((obstacle) => overlap(obstacle, inscriptionBox(text, centre, margin)));
	if (clear(at, 0)) return at;
	// The normal of the route that points up the screen, where y grows downwards; for a vertical route, see above.
	const firstSide = along.x >= 0 ? { x: along.y, y: -along.x } : { x: -along.y, y: along.x };
	const beside = distancesFromArc.flatMap((distance) => [
		{ x: at.x + firstSide.x * distance, y: at.y + firstSide.y * distance },
		{ x: at.x - firstSide.x * distance, y: at.y - firstSide.y * distance },
	]);
	return beside.find((centre) => clear(centre, clearance)) ?? at;
}

/** A graph for ELK with its nodes and its arcs: ELK's own type leaves both optional. */
type ElkGraph = ElkNode & { readonly children: ElkNode[]; readonly edges: ElkExtendedEdge[] };

/**
 * The net as ELK takes it, with the options of the layout: every node with the size of its shape and the room
 * for its name, and every arc.
 */
function elkGraphOf(graph: NetGraph): ElkGraph {
	return {
		id: "net",
		layoutOptions: {
			"elk.algorithm": "layered",
			"elk.direction": "RIGHT",
			// Straight segments at any angle: right angles add two bends to every arc between nodes at two heights.
			"elk.edgeRouting": "POLYLINE",
			// Between two nodes of one layer.
			"elk.spacing.nodeNode": "60",
			// Between two layers: the room of an arc between two neighbours. An inscription of five characters is wider.
			"elk.layered.spacing.nodeNodeBetweenLayers": "36",
			"elk.nodeLabels.placement": "OUTSIDE V_BOTTOM H_CENTER",
			// A fixed seed: the same graph gets the same layout.
			"elk.randomSeed": "1",
		},
		children: graph.nodes.map(({ id, name, kind }) => ({
			id,
			width: shape.width[kind],
			height: shape.height,
			labels: [{ text: name, width: name.length * nameCharacter, height: nameRoomHeight }],
		})),
		// The arcs go to ELK without their inscriptions: each one that ELK places takes room between two layers.
		edges: graph.arcs.map(({ id, source, target }) => ({ id, sources: [source], targets: [target] })),
	};
}

/**
 * The nodes of a graph as ELK returns them. ELK's types leave `children` and each field of a node optional; a
 * graph that ELK has laid out has them all, so the defaults here are for the types.
 */
function laidOutNodes(children: readonly ElkNode[] | undefined): readonly LaidOutNode[] {
	return (children ?? []).map(({ id, x = 0, y = 0, width = 0, height = 0 }) => ({ id, x, y, width, height }));
}

function pointsOf(section: ElkEdgeSection): Route {
	return [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
}

/**
 * The route of an arc that ELK has laid out: the start, the bends and the end of each of its sections, in order.
 * ELK's types leave `sections` optional, and the layered algorithm gives one to every arc: to each of two arcs
 * that join a pair of nodes, either way, to an arc from a node to itself, and to an arc between two nodes that
 * would share a layer, which it moves apart. So an arc without a section is a bug of the layout, and this throws.
 */
export function routeOf(edge: ElkExtendedEdge): Route {
	const [first, ...rest] = edge.sections ?? [];
	if (first === undefined) throw new Error(`ELK gave no section for the arc "${edge.id}"`);
	return [...pointsOf(first), ...rest.flatMap(pointsOf)];
}

/**
 * The centre of the inscription of each arc, by the id of the arc: what `inscriptionPoint` gives for the halfway
 * point of its route, with the shape and the name of every node and already placed inscriptions as obstacles.
 */
function inscriptionPoints(
	graph: NetGraph,
	nodes: readonly LaidOutNode[],
	routes: Readonly<Record<string, Route>>,
): Readonly<Record<string, Point>> {
	const names = new Map(graph.nodes.map(({ id, name }) => [id, name]));
	const obstacles = nodes.flatMap((node) => obstaclesOf(node, names.get(node.id) ?? ""));
	const inscriptions = new Map(graph.arcs.map(({ id, label }) => [id, label]));
	const placed: (readonly [string, Point])[] = [];
	for (const [id, route] of Object.entries(routes)) {
		const text = inscriptions.get(id) ?? "";
		const point = inscriptionPoint(text, halfwayPoint(route), obstacles);
		placed.push([id, point]);
		if (text.length > 0) obstacles.push(paintedInscriptionBox(text, point));
	}
	return Object.fromEntries(placed);
}

/**
 * Throws for the first arc that names a node which is not in the graph, at its source and then at its target.
 * ELK would reject such a graph too, with its own `JsonImportException` that names the node and not the arc.
 */
function checkArcEnds(graph: NetGraph): void {
	const nodeIds = new Set(graph.nodes.map(({ id }) => id));
	for (const { id, source, target } of graph.arcs) {
		const missing = [source, target].find((node) => !nodeIds.has(node));
		if (missing !== undefined)
			throw new Error(`The arc "${id}" names the node "${missing}", which is not in the graph`);
	}
}

/**
 * Lays a net out from left to right. ELK's layered algorithm places every node and routes every arc, whatever
 * the graph: branches, cycles, parallel arcs, components that are not connected. This package then places each
 * arc's inscription on or beside its route. In the result `positions` are top-left corners of the shapes and
 * `inscriptionPoints` are centres of the inscriptions: every arc has a route of two points or more and such a point.
 * It rejects, before ELK runs, when an arc names a node that is not in the graph.
 */
export async function layoutNet(graph: NetGraph): Promise<NetLayout> {
	checkArcEnds(graph);
	// The bundle is CommonJS, so its default import is the whole of `module.exports` and TypeScript types it as
	// the module: the constructor is its `default`. The bundle sets that property on the class it exports.
	const elk = new ELK.default();
	const laidOut = await elk.layout(elkGraphOf(graph));
	const nodes = laidOutNodes(laidOut.children);
	const routes = Object.fromEntries(laidOut.edges.map((edge) => [edge.id, routeOf(edge)]));
	return {
		inscriptionPoints: inscriptionPoints(graph, nodes, routes),
		positions: Object.fromEntries(nodes.map(({ id, x, y }) => [id, { x, y }])),
		routes,
	};
}
