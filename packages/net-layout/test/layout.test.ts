import { expect, test } from "vitest";
import fc from "fast-check";
import type { NetGraph, Point, ViewArc } from "@petrus/net-view-model";
import { layoutNet } from "../src/index.ts";
import { routeOf } from "../src/layout.ts";

test("lays out arbitrary names, cycles, parallel arcs, and isolated nodes without changing topology", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uniqueArray(fc.string({ minLength: 1, maxLength: 15 }), { minLength: 4, maxLength: 6 }),
			async (names) => {
				const nodes = names.map((name, i) => ({ id: String(i), name, kind: "place" as const, detail: "" }));
				const graph: NetGraph = {
					nodes,
					arcs: [
						{ id: "a", source: "0", target: "1", label: "" },
						{ id: "b", source: "0", target: "1", label: "" },
						{ id: "c", source: "1", target: "2", label: "" },
						{ id: "d", source: "2", target: "0", label: "" },
					],
				};
				const before = JSON.stringify(graph);
				const layout = await layoutNet(graph);
				expect(JSON.stringify(graph)).toBe(before);
				expect(Object.keys(layout.positions).sort()).toStrictEqual(nodes.map(({ id }) => id).sort());
				expect(
					new Set(Object.values(layout.positions).map((point) => `${String(point.x)},${String(point.y)}`)).size,
				).toBe(nodes.length);
				for (const points of Object.values(layout.routes)) {
					expect(points.length).toBeGreaterThanOrEqual(2);
					expect(points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
				}
				expect(Object.keys(layout.routes).sort()).toStrictEqual(["a", "b", "c", "d"]);
				expect(await layoutNet(graph)).toStrictEqual(layout);
			},
		),
		{ numRuns: 8 },
	);
	expect(await layoutNet({ nodes: [], arcs: [] })).toStrictEqual({ positions: {}, routes: {}, inscriptionPoints: {} });
});

/** A chain place, transition, place and so on, with one arc back from the last node to the first. */
function cycle(names: readonly string[], inscription: string): NetGraph {
	const nodes = names.map((name, i) => ({
		id: `n${String(i)}`,
		name,
		kind: i % 2 === 0 ? ("place" as const) : ("transition" as const),
		detail: "",
	}));
	return {
		nodes,
		arcs: nodes.map(({ id }, i) => ({
			id: `a${String(i)}`,
			source: id,
			target: `n${String((i + 1) % nodes.length)}`,
			label: inscription,
		})),
	};
}

/** The length of the route up to `point`, when `point` lies on the route. */
function lengthBefore(route: readonly { x: number; y: number }[], point: { x: number; y: number }): number | undefined {
	let before = 0;
	for (const [index, to] of route.slice(1).entries()) {
		const from = route[index] ?? to;
		const whole = Math.hypot(to.x - from.x, to.y - from.y);
		const first = Math.hypot(point.x - from.x, point.y - from.y);
		const second = Math.hypot(to.x - point.x, to.y - point.y);
		if (Math.abs(first + second - whole) < 1e-6) return before + first;
		before += whole;
	}
	return undefined;
}

function lengthOf(route: readonly { x: number; y: number }[]): number {
	return lengthBefore(route, route.at(-1) ?? { x: 0, y: 0 }) ?? 0;
}

const names = ["saves", "read", "read:busy", "read:message", "messages", "answer", "answer:busy", "answer:unanswered"];

test("the length of an arc inscription does not move a node, and a short inscription sits halfway along its arc", async () => {
	const short = await layoutNet(cycle(names, "x"));
	const long = await layoutNet(cycle(names, "an inscription that is far longer than any name of a node"));
	expect(long.positions).toStrictEqual(short.positions);
	expect(long.routes).toStrictEqual(short.routes);
	expect(Object.keys(short.inscriptionPoints).sort()).toStrictEqual(Object.keys(short.routes).sort());
	const bent = Object.values(short.routes).filter((route) => route.length > 2);
	expect(bent.length).toBeGreaterThan(0);
	for (const [id, route] of Object.entries(short.routes)) {
		const label = short.inscriptionPoints[id] ?? { x: Number.NaN, y: Number.NaN };
		expect(lengthBefore(route, label)).toBeCloseTo(lengthOf(route) / 2, 6);
	}
});

type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };

/** What the display draws of each node: a shape 50 units high, and under it a name of 13 units. */
function drawnNodes(graph: NetGraph, positions: Readonly<Record<string, { x: number; y: number }>>): readonly Box[] {
	return graph.nodes.flatMap(({ id, name, kind }) => {
		const { x, y } = positions[id] ?? { x: Number.NaN, y: Number.NaN };
		const width = kind === "place" ? 50 : 20;
		const half = (name.length * 6.5) / 2;
		return [
			{ left: x, top: y, right: x + width, bottom: y + 50 },
			{ left: x + width / 2 - half, top: y + 54, right: x + width / 2 + half, bottom: y + 70 },
		];
	});
}

/** An inscription in the display: 12-unit monospace text and 2 units of its box at each side, centred on the point. */
function drawnText(text: string, { x, y }: { x: number; y: number }): Box {
	const half = (text.length * 7.2) / 2 + 2;
	return { left: x - half, top: y - 7, right: x + half, bottom: y + 7 };
}

function covered(a: Box, b: Box): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function ends(
	route: readonly { x: number; y: number }[],
): readonly [{ x: number; y: number }, { x: number; y: number }] {
	const origin = { x: Number.NaN, y: Number.NaN };
	return [route[0] ?? origin, route.at(-1) ?? origin];
}

test("an inscription longer than its arc sits beside the arc, clear of every node's shape and name", async () => {
	const graph = cycle(names, "reply");
	const { positions, routes, inscriptionPoints } = await layoutNet(graph);
	const nodes = drawnNodes(graph, positions);
	const places = Object.entries(routes).map(([id, route]) => {
		const label = inscriptionPoints[id] ?? { x: Number.NaN, y: Number.NaN };
		const text = drawnText("reply", label);
		const [start, end] = ends(route);
		return {
			fits: lengthOf(route) >= text.right - text.left,
			onArc: lengthBefore(route, label) !== undefined,
			hidden: nodes.filter((node) => covered(node, text)).length,
			// From the middle between the arc's ends: beside the arc, not somewhere else on the canvas.
			away: Math.hypot(label.x - (start.x + end.x) / 2, label.y - (start.y + end.y) / 2),
		};
	});
	const short = places.filter(({ fits }) => !fits);
	expect(short.length).toBeGreaterThan(0);
	expect(places.length).toBeGreaterThan(short.length);
	expect(places.map(({ hidden }) => hidden)).toStrictEqual(places.map(() => 0));
	expect(short.map(({ onArc }) => onArc)).toStrictEqual(short.map(() => false));
	expect(places.filter(({ fits }) => fits).map(({ onArc }) => onArc)).toStrictEqual(
		places.filter(({ fits }) => fits).map(() => true),
	);
	expect(short.every(({ away }) => away <= 60)).toBe(true);
	expect(await layoutNet(graph)).toStrictEqual({ positions, routes, inscriptionPoints });
});

test("an inscription that both sides of its arc have room for sits on the upper side", async () => {
	// Two places: the name under the narrow bar of a transition would reach under the inscription.
	const graph: NetGraph = {
		nodes: ["p", "q"].map((name) => ({ id: name, name, kind: "place" as const, detail: "" })),
		arcs: [{ id: "a", source: "p", target: "q", label: "reply" }],
	};
	const { positions, routes, inscriptionPoints } = await layoutNet(graph);
	const [start, end] = ends(routes.a ?? []);
	const label = inscriptionPoints.a ?? { x: Number.NaN, y: Number.NaN };
	expect(start.y).toBe(end.y);
	expect(label.x).toBeCloseTo((start.x + end.x) / 2, 6);
	expect(label.y).toBeLessThan(start.y);
	// The lower side is as free as the upper: the same text, with 7 units around it, covers no node there.
	const below = drawnText("reply", { x: label.x, y: 2 * start.y - label.y });
	const around = { left: below.left - 7, top: below.top - 7, right: below.right + 7, bottom: below.bottom + 7 };
	expect(drawnNodes(graph, positions).filter((node) => covered(node, around))).toStrictEqual([]);
});

test("a chain of nodes with long names takes at most 150 units for each layer", async () => {
	const chain = cycle(
		names.map((name) => name.padEnd(17, "x")),
		"expression",
	);
	const { positions } = await layoutNet({ nodes: chain.nodes, arcs: chain.arcs.slice(0, -1) });
	const columns = Object.values(positions).map(({ x }) => x);
	expect(new Set(columns).size).toBe(names.length);
	expect(Math.max(...columns) - Math.min(...columns)).toBeLessThanOrEqual((names.length - 1) * 150);
});

function place(name: string): NetGraph["nodes"][number] {
	return { id: name, name, kind: "place", detail: "" };
}

function transition(name: string): NetGraph["nodes"][number] {
	return { id: name, name, kind: "transition", detail: "" };
}

function arc(id: string, source: string, target: string): NetGraph["arcs"][number] {
	return { id, source, target, label: "x" };
}

/** The arcs that the layout gives a route of fewer than two points, or no point for the inscription. */
async function arcsNotLaidOut(graph: NetGraph): Promise<readonly string[]> {
	const { routes, inscriptionPoints } = await layoutNet(graph);
	return graph.arcs
		.map(({ id }) => id)
		.filter((id) => (routes[id]?.length ?? 0) < 2 || inscriptionPoints[id] === undefined);
}

test("a place and a transition joined both ways get a route and an inscription point for each arc", async () => {
	const graph: NetGraph = { nodes: [place("p"), transition("t")], arcs: [arc("a", "p", "t"), arc("b", "t", "p")] };
	expect(await arcsNotLaidOut(graph)).toStrictEqual([]);
});

test("two parallel arcs between the same pair of nodes get a route and an inscription point each", async () => {
	const graph: NetGraph = { nodes: [place("p"), transition("t")], arcs: [arc("a", "p", "t"), arc("b", "p", "t")] };
	expect(await arcsNotLaidOut(graph)).toStrictEqual([]);
	const { routes } = await layoutNet(graph);
	expect(routes.a).not.toStrictEqual(routes.b);
});

test("an arc between two nodes that share a layer without it moves its target a layer on and gets a route", async () => {
	const nodes = [transition("s"), place("r"), place("p"), transition("t")];
	const apart = [arc("a", "s", "p"), arc("b", "r", "t")];
	/** How far the left of the transition `t` is to the right of the place `p`, which is 50 wide. */
	const beyond = async (arcs: NetGraph["arcs"]): Promise<number> => {
		const { positions } = await layoutNet({ nodes, arcs });
		return (positions.t?.x ?? Number.NaN) - (positions.p?.x ?? Number.NaN) - 50;
	};
	expect(await beyond(apart)).toBeLessThan(0);
	const joined = [...apart, arc("c", "p", "t")];
	expect(await beyond(joined)).toBeGreaterThan(0);
	expect(await arcsNotLaidOut({ nodes, arcs: joined })).toStrictEqual([]);
});

test("a net with a node that no arc touches gets a route and an inscription point for each arc", async () => {
	const graph: NetGraph = { nodes: [place("p"), transition("t"), place("alone")], arcs: [arc("a", "p", "t")] };
	expect(await arcsNotLaidOut(graph)).toStrictEqual([]);
	expect(Object.keys((await layoutNet(graph)).positions).sort()).toStrictEqual(["alone", "p", "t"]);
});

test("every arc of an arbitrary graph, with arcs from a node to itself, gets a route and an inscription point", async () => {
	const graphs = fc.integer({ min: 1, max: 6 }).chain((size) =>
		fc.array(fc.tuple(fc.nat(size - 1), fc.nat(size - 1)), { maxLength: 10 }).map(
			(pairs): NetGraph => ({
				nodes: Array.from({ length: size }, (_, i) => (i % 2 === 0 ? place(String(i)) : transition(String(i)))),
				arcs: pairs.map(([source, target], i) => arc(`a${String(i)}`, String(source), String(target))),
			}),
		),
	);
	await fc.assert(
		fc.asyncProperty(graphs, async (graph) => {
			expect(await arcsNotLaidOut(graph)).toStrictEqual([]);
		}),
		{ numRuns: 50 },
	);
});

test("an arc that names a node not in the graph rejects with an error that names the arc and the node", async () => {
	const p = { id: "p", name: "p", kind: "place" as const, detail: "" };
	const t = { id: "t", name: "t", kind: "transition" as const, detail: "" };
	const arc = (id: string, source: string, target: string): ViewArc => ({ id, source, target, label: "" });
	await expect(layoutNet({ nodes: [p, t], arcs: [arc("a1", "p", "t"), arc("a2", "t", "ghost")] })).rejects.toThrow(
		new Error('The arc "a2" names the node "ghost", which is not in the graph'),
	);
	await expect(layoutNet({ nodes: [p, t], arcs: [arc("a1", "ghost", "t")] })).rejects.toThrow(
		new Error('The arc "a1" names the node "ghost", which is not in the graph'),
	);
});

test("an arc for which ELK gives no section is a bug of the layout, and the error names the arc", () => {
	const error = new Error('ELK gave no section for the arc "a7"');
	expect(() => routeOf({ id: "a7", sources: ["p"], targets: ["t"] })).toThrow(error);
	expect(() => routeOf({ id: "a7", sources: ["p"], targets: ["t"], sections: [] })).toThrow(error);
});

function separated(a: Point | undefined, b: Point | undefined): boolean {
	if (a === undefined || b === undefined) return false;
	return Math.abs(a.x - b.x) >= 50 || Math.abs(a.y - b.y) >= 22;
}

test("already placed non-empty inscriptions act as obstacles so nearby arc labels do not land on the same point", async () => {
	const graph: NetGraph = {
		nodes: [place("p"), transition("t"), place("q")],
		arcs: [
			{ id: "in", source: "p", target: "t", label: "x" },
			{ id: "out1", source: "t", target: "q", label: "foo" },
			{ id: "out2", source: "t", target: "q", label: "bar" },
		],
	};
	const layout = await layoutNet(graph);
	expect(separated(layout.inscriptionPoints.out1, layout.inscriptionPoints.out2)).toBe(true);
});

test("lays out handler nodes alongside places and transitions", async () => {
	const graph: NetGraph = {
		nodes: [place("inbox"), { id: "h", name: "work", kind: "handler", detail: "j" }, place("done")],
		arcs: [arc("a1", "inbox", "h"), arc("a2", "h", "done")],
	};
	expect(await arcsNotLaidOut(graph)).toStrictEqual([]);
	const { positions } = await layoutNet(graph);
	expect(Object.keys(positions).sort()).toStrictEqual(["done", "h", "inbox"]);
});
