// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { ReactFlowProvider, Position } from "@xyflow/react";
import { afterEach, expect, test } from "vitest";
import { ReplayEdge } from "../src/replay-edge.tsx";

afterEach(cleanup);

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
							pulse,
							firedId: "transition:b",
							firedPhase: undefined,
							firedVariant: undefined,
							arcVariants: undefined,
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
							pulse: 0,
							firedId: null,
							firedPhase: undefined,
							firedVariant: undefined,
							arcVariants: undefined,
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
							pulse: 0,
							firedId: null,
							firedPhase: undefined,
							firedVariant: undefined,
							arcVariants: undefined,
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

test.each([
	{
		name: "start animates only input arcs",
		source: "transition:b",
		target: "place:a",
		firedPhase: "start" as const,
		firedVariant: undefined,
		arcVariants: ["ok"],
		delays: [],
	},
	{
		name: "complete skips input arcs",
		source: "place:a",
		target: "transition:b",
		firedPhase: "complete" as const,
		firedVariant: "ok",
		arcVariants: undefined,
		delays: [],
	},
	{
		name: "complete animates matching grouped variant output at 0ms",
		source: "transition:b",
		target: "place:a",
		firedPhase: "complete" as const,
		firedVariant: "published",
		arcVariants: ["published", "failed"],
		delays: ["output 0ms", "output 36ms", "output 54ms"],
	},
	{
		name: "complete skips non-matching variant output",
		source: "transition:b",
		target: "place:a",
		firedPhase: "complete" as const,
		firedVariant: "hold",
		arcVariants: ["published", "failed"],
		delays: [],
	},
	{
		name: "complete without variant skips variant-restricted output",
		source: "transition:b",
		target: "place:a",
		firedPhase: "complete" as const,
		firedVariant: undefined,
		arcVariants: ["published", "failed"],
		delays: [],
	},
])("phased authored travel: $name", ({ source, target, firedPhase, firedVariant, arcVariants, delays }) => {
	const { container } = render(
		<ReactFlowProvider>
			<svg>
				<ReplayEdge
					id="arc"
					source={source}
					target={target}
					sourceX={0}
					sourceY={0}
					targetX={80}
					targetY={0}
					sourcePosition={Position.Right}
					targetPosition={Position.Left}
					data={{
						pulse: 1,
						firedId: "transition:b",
						firedPhase,
						firedVariant,
						arcVariants,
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
	expect(
		[...container.querySelectorAll("circle")].map(
			(dot) => `${String(dot.getAttribute("data-role"))} ${dot.style.animationDelay}`,
		),
	).toStrictEqual(delays);
});
