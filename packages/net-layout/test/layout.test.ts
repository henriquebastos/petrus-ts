import { expect, test } from "vitest";
import fc from "fast-check";
import type { NetGraph } from "@petrus/net-view-model";
import { layoutNet } from "../src/index.ts";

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
	expect(await layoutNet({ nodes: [], arcs: [] })).toStrictEqual({ positions: {}, routes: {}, labels: {} });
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

test("the length of an arc inscription does not move a node, and each inscription sits halfway along its arc", async () => {
	const short = await layoutNet(cycle(names, "x"));
	const long = await layoutNet(cycle(names, "an inscription that is far longer than any name of a node"));
	expect(long).toStrictEqual(short);
	expect(Object.keys(short.labels).sort()).toStrictEqual(Object.keys(short.routes).sort());
	const bent = Object.values(short.routes).filter((route) => route.length > 2);
	expect(bent.length).toBeGreaterThan(0);
	for (const [id, route] of Object.entries(short.routes)) {
		const label = short.labels[id] ?? { x: Number.NaN, y: Number.NaN };
		expect(lengthBefore(route, label)).toBeCloseTo(lengthOf(route) / 2, 6);
	}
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
