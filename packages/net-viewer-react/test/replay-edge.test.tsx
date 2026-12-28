// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { Position, ReactFlowProvider } from "@xyflow/react";
import { afterEach, expect, test } from "vitest";
import type { Point } from "@petrus/net-view-model";
import { replayEdges } from "../src/graph.tsx";
import { ArcMarkers, ReplayEdge } from "../src/replay-edge.tsx";
import { layout, testedArcs } from "./fixture.ts";

afterEach(cleanup);

function renderDots(props: {
	readonly id?: string;
	readonly kind?: "read" | "inhibitor";
	readonly source: string;
	readonly target: string;
	readonly pulse: number;
	readonly firedId: string | null;
	readonly pulseKind?: "external" | "reserve" | "complete";
	readonly activeArcIds?: ReadonlySet<string>;
	readonly arcIds?: readonly string[];
}): readonly string[] {
	const { container, unmount } = render(
		<ReactFlowProvider>
			<svg>
				<ReplayEdge
					id={props.id ?? "arc"}
					source={props.source}
					target={props.target}
					sourceX={0}
					sourceY={0}
					targetX={80}
					targetY={0}
					sourcePosition={Position.Right}
					targetPosition={Position.Left}
					data={{
						kind: props.kind,
						highlighted: false,
						pulse: props.pulse,
						firedId: props.firedId,
						pulseKind: props.pulseKind,
						activeArcIds: props.activeArcIds,
						arcIds: props.arcIds,
						route: [
							{ x: 0, y: 0 },
							{ x: 80, y: 0 },
						],
						inscriptionPoint: undefined,
					}}
				/>
			</svg>
		</ReactFlowProvider>,
	);
	const dots = [...container.querySelectorAll("circle")].map(
		(dot) => `${String(dot.getAttribute("data-role"))} ${dot.style.animationDelay}`,
	);
	unmount();
	return dots;
}

test("projects and draws read and inhibitor arcs", () => {
	const target = "transition:produce";
	const arcs = replayEdges(testedArcs, layout, target, new Set(), target, 1, { kind: "reserve", label: "produce" });
	const { container } = render(
		<ReactFlowProvider>
			<ArcMarkers />
			<svg>
				{arcs.map(({ id, source, target, data }) => (
					<g key={id} data-id={id}>
						<ReplayEdge
							id={id}
							source={source}
							target={target}
							data={data}
							sourceX={10}
							sourceY={20}
							targetX={170}
							targetY={80}
							sourcePosition={Position.Right}
							targetPosition={Position.Left}
						/>
					</g>
				))}
			</svg>
		</ReactFlowProvider>,
	);
	expect(container.querySelector('.arc-markers[aria-hidden="true"] #petrus-circle-selected circle')).not.toBeNull();
	expect(
		[...container.querySelectorAll(".react-flow__edge-path")].map((path) => path.getAttribute("marker-end")),
	).toEqual(["url(#petrus-arrow-selected)", "none", "url(#petrus-circle-selected)", "url(#petrus-circle-selected)"]);
	expect(container.querySelectorAll('[data-id="input:produce:0"] .travel-token')).toHaveLength(3);
	expect(container.querySelectorAll(".travel-token")).toHaveLength(3);
	expect(arcs.map(({ label }) => label)).toEqual(["order", "slot, slot", "expression", "expression"]);
	expect(arcs[1]?.ariaLabel).toBe("read arc from place:free to transition:produce: slot, slot");
	expect(arcs[2]?.ariaLabel).toBe("inhibitor arc from place:busy to transition:produce: expression");
});

test("a grouped handler edge keeps its label and matches the completed variant", () => {
	const source = "handler:produce";
	const arcIds = ["output:produce:pass:0", "output:produce:warn:0"];
	const [edge] = replayEdges(
		[
			{
				id: "output:produce:pass:0",
				source,
				target: "place:busy",
				label: "pass | warn",
				variants: ["pass", "warn"],
				arcIds,
			},
		],
		{ ...layout, positions: { ...layout.positions, [source]: { x: 100, y: 0 } } },
		"",
		new Set(),
		source,
		1,
		{ kind: "complete", label: "produce", activeArcIds: ["output:produce:warn:0"] },
	);
	expect(edge?.label).toBe("pass | warn");
	expect(edge?.data).toMatchObject({
		arcIds,
		pulseKind: "complete",
		activeArcIds: new Set(["output:produce:warn:0"]),
	});
});

test.each(["read", "inhibitor"] as const)("%s arcs never move tokens, even on a matching pulse", (kind) => {
	const id = `${kind}:produce:0`;
	const arc = {
		id,
		kind,
		source: "place:free",
		target: "transition:produce",
		pulse: 1,
		firedId: "transition:produce",
		pulseKind: "reserve" as const,
	};
	expect(renderDots(arc)).toEqual([]);
	const activeArcIds = new Set([id]);
	expect(renderDots({ ...arc, activeArcIds })).toEqual([]);
	expect(renderDots({ ...arc, activeArcIds, pulseKind: "complete" })).toEqual([]);
});

function renderedPath(route: readonly Point[], inscriptionPoint?: Point): string | null | undefined {
	const { container } = render(
		<ReactFlowProvider>
			<svg>
				<ReplayEdge
					id="arc"
					source="place:a"
					target="transition:b"
					sourceX={0}
					sourceY={0}
					targetX={80}
					targetY={0}
					sourcePosition={Position.Right}
					targetPosition={Position.Left}
					data={{ kind: undefined, highlighted: false, pulse: 0, firedId: null, route, inscriptionPoint }}
				/>
			</svg>
		</ReactFlowProvider>,
	);
	const path = container.querySelector("path");
	expect(path?.getAttribute("marker-end")).toBe("url(#petrus-arrow)");
	return path?.getAttribute("d");
}

test("draws rounded routes and Bezier fallbacks with collision-aware inscription points", () => {
	const route = [
		{ x: 0, y: 0 },
		{ x: 40, y: 0 },
		{ x: 40, y: 40 },
	];
	expect(renderedPath(route, { x: 25, y: -10 })).toBe("M 6 0 L 30 0 Q 40 0 40 10 L 40 34");
	expect(renderedPath([])).toContain("C");
});

test("a route with a repeated point or a single segment still gives a finite path", () => {
	const origin = { x: 0, y: 0 };
	expect(renderedPath([origin, origin, { x: 40, y: 0 }])).toBe("M 0 0 L 0 0 Q 0 0 10 0 L 34 0");
	expect(renderedPath([origin, { x: 8, y: 0 }])).toBe("M 4 0 L 4 0");
});

test("reserve animates only active input arcs at 0ms; complete and external animate only matching output arcs including grouped and parallel arcs", () => {
	expect(
		renderDots({
			id: "input:work:0",
			source: "place:in",
			target: "handler:work",
			pulse: 1,
			firedId: "handler:work",
			pulseKind: "reserve",
			activeArcIds: new Set(["input:work:0"]),
		}),
	).toStrictEqual(["input 0ms", "input 36ms", "input 54ms"]);

	const ingress = {
		source: "transition:accept",
		target: "place:orders",
		pulse: 1,
		firedId: "transition:accept",
		pulseKind: "external" as const,
	};
	expect(renderDots(ingress)).toStrictEqual(["output 0ms", "output 36ms", "output 54ms"]);
	expect(renderDots({ ...ingress, activeArcIds: new Set() })).toStrictEqual([]);

	// Reserve skips output arcs.
	expect(
		renderDots({
			id: "output:work:ok:0",
			source: "handler:work",
			target: "place:out",
			pulse: 1,
			firedId: "handler:work",
			pulseKind: "reserve",
			activeArcIds: new Set(["input:work:0"]),
		}),
	).toStrictEqual([]);

	// Complete skips input arcs and animates matching grouped variant output arc via arcIds.
	expect(
		renderDots({
			id: "input:work:0",
			source: "place:in",
			target: "handler:work",
			pulse: 1,
			firedId: "handler:work",
			pulseKind: "complete",
			activeArcIds: new Set(["output:work:warn:0"]),
		}),
	).toStrictEqual([]);

	expect(
		renderDots({
			id: "output:work:pass:0",
			source: "handler:work",
			target: "place:reports",
			pulse: 1,
			firedId: "handler:work",
			pulseKind: "complete",
			activeArcIds: new Set(["output:work:warn:0"]),
			arcIds: ["output:work:pass:0", "output:work:warn:0"],
		}),
	).toStrictEqual(["output 0ms", "output 36ms", "output 54ms"]);

	// Parallel identical output arcs animate independently when both are in activeArcIds.
	const parallelActive = new Set(["output:dispatch:ok:1", "output:dispatch:ok:2"]);
	expect(
		renderDots({
			id: "output:dispatch:ok:1",
			source: "handler:dispatch",
			target: "place:audit",
			pulse: 1,
			firedId: "handler:dispatch",
			pulseKind: "complete",
			activeArcIds: parallelActive,
		}),
	).toStrictEqual(["output 0ms", "output 36ms", "output 54ms"]);
	expect(
		renderDots({
			id: "output:dispatch:ok:2",
			source: "handler:dispatch",
			target: "place:audit",
			pulse: 1,
			firedId: "handler:dispatch",
			pulseKind: "complete",
			activeArcIds: parallelActive,
		}),
	).toStrictEqual(["output 0ms", "output 36ms", "output 54ms"]);

	// Unmatched output arc does not animate; pulse 0 never animates.
	expect(
		renderDots({
			id: "output:work:fail:0",
			source: "handler:work",
			target: "place:failed",
			pulse: 1,
			firedId: "handler:work",
			pulseKind: "complete",
			activeArcIds: new Set(["output:work:pass:0"]),
		}),
	).toStrictEqual([]);
	expect(
		renderDots({
			id: "output:work:pass:0",
			source: "handler:work",
			target: "place:reports",
			pulse: 0,
			firedId: "handler:work",
			pulseKind: "complete",
			activeArcIds: new Set(["output:work:pass:0"]),
		}),
	).toStrictEqual([]);
});
