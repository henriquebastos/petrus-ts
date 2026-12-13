// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { ReactFlowProvider, Position } from "@xyflow/react";
import { afterEach, expect, test } from "vitest";
import { layout } from "./fixture.ts";
import { replayEdges } from "../src/graph.tsx";
import { ArcMarkers, ReplayEdge } from "../src/replay-edge.tsx";

afterEach(cleanup);

test("projects and draws read and inhibitor arcs", () => {
	const target = "transition:produce";
	const arcs = replayEdges(
		[
			{ id: "input", source: "place:orders", target, label: "order" },
			{ id: "read", kind: "read", source: "place:free", target, label: "slot" },
			{ id: "inhibit", kind: "inhibitor", source: "place:busy", target, label: "expression" },
		],
		layout,
		"place:busy",
		new Set(),
		target,
		1,
	);
	const { container } = render(
		<ReactFlowProvider>
			<ArcMarkers />
			<svg>
				{arcs.map(({ id, source, target, data }) => (
					<g key={id} id={id}>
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
	expect(container.querySelector("#input path")?.getAttribute("marker-end")).toBe("url(#petrus-arrow)");
	expect(container.querySelector("#read path")?.getAttribute("marker-end")).toBe("none");
	expect(container.querySelector("#inhibit path")?.getAttribute("marker-end")).toBe("url(#petrus-circle-selected)");
	expect(container.querySelector("#petrus-circle-selected circle")).not.toBeNull();
	expect(container.querySelectorAll("#input .travel-token")).toHaveLength(3);
	expect(container.querySelector("#read .travel-token, #inhibit .travel-token")).toBeNull();
});

test.each([
	{ source: "place:a", target: "transition:b", pulse: 1, dots: ["input 5 0ms", "input 3 36ms", "input 3 54ms"] },
	{
		source: "transition:b",
		target: "place:a",
		pulse: 2,
		dots: ["output 5 300ms", "output 3 336ms", "output 3 354ms"],
	},
	{ source: "place:c", target: "transition:d", pulse: 1, dots: [] },
	{ source: "place:a", target: "transition:b", pulse: 0, dots: [] },
])(
	"routes an arc and shows forward travel only on adjacent arcs: $source to $target, pulse $pulse",
	({ source, target, pulse, dots }) => {
		const { container, rerender } = render(
			<ReactFlowProvider>
				<svg>
					<ReplayEdge
						id="arc"
						source={source}
						target={target}
						sourceX={10}
						sourceY={20}
						targetX={170}
						targetY={80}
						sourcePosition={Position.Right}
						targetPosition={Position.Left}
						data={{
							kind: undefined,
							highlighted: false,
							pulse,
							firedId: "transition:b",
							route: [
								{ x: 10, y: 20 },
								{ x: 90, y: 20 },
								{ x: 170, y: 80 },
							],
							inscriptionPoint: undefined,
						}}
					/>
				</svg>
			</ReactFlowProvider>,
		);
		// The corner is rounded, and both ends stop 6 units short of their nodes.
		expect(container.querySelector("path")?.getAttribute("d")).toBe("M 16 20 L 80 20 Q 90 20 98 26 L 165.2 76.4");
		// A lead dot and two smaller ones behind it; output arcs start when the input dots arrive.
		expect(
			[...container.querySelectorAll("circle")].map(
				(dot) =>
					`${String(dot.getAttribute("data-role"))} ${String(dot.getAttribute("r"))} ${dot.style.animationDelay}`,
			),
		).toStrictEqual(dots);
		rerender(
			<ReactFlowProvider>
				<svg>
					<ReplayEdge
						id="arc"
						source={source}
						target={target}
						sourceX={10}
						sourceY={20}
						targetX={170}
						targetY={80}
						sourcePosition={Position.Right}
						targetPosition={Position.Left}
						data={{
							kind: undefined,
							highlighted: false,
							pulse: 0,
							firedId: null,
							route: [],
							inscriptionPoint: undefined,
						}}
					/>
				</svg>
			</ReactFlowProvider>,
		);
		expect(container.querySelector("path")?.getAttribute("d")).toContain("C");
		expect(container.querySelector("circle")).toBeNull();
	},
);

test("a route with a repeated point or a single segment still gives a finite path", () => {
	const paths = [
		[
			{ x: 0, y: 0 },
			{ x: 0, y: 0 },
			{ x: 40, y: 0 },
		],
		[
			{ x: 0, y: 0 },
			{ x: 8, y: 0 },
		],
	].map((route) => {
		const { container, unmount } = render(
			<ReactFlowProvider>
				<svg>
					<ReplayEdge
						id="arc"
						source="place:a"
						target="transition:b"
						sourceX={0}
						sourceY={0}
						targetX={40}
						targetY={0}
						sourcePosition={Position.Right}
						targetPosition={Position.Left}
						data={{
							kind: undefined,
							highlighted: false,
							pulse: 0,
							firedId: null,
							route,
							inscriptionPoint: undefined,
						}}
					/>
				</svg>
			</ReactFlowProvider>,
		);
		const path = container.querySelector("path")?.getAttribute("d");
		unmount();
		return path;
	});
	expect(paths).toStrictEqual(["M 0 0 L 0 0 Q 0 0 10 0 L 34 0", "M 4 0 L 4 0"]);
});
