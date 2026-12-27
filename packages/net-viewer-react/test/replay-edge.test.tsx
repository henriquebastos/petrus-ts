// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { Position, ReactFlowProvider } from "@xyflow/react";
import { expect, test } from "vitest";
import { ReplayEdge } from "../src/replay-edge.tsx";

function renderDots(props: {
	readonly id?: string;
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

test("draws rounded routes and Bezier fallbacks with collision-aware inscription points", () => {
	const { container: rounded } = render(
		<ReactFlowProvider>
			<svg>
				<ReplayEdge
					id="r"
					source="place:a"
					target="transition:b"
					sourceX={0}
					sourceY={0}
					targetX={80}
					targetY={40}
					sourcePosition={Position.Right}
					targetPosition={Position.Left}
					data={{
						pulse: 0,
						firedId: null,
						route: [
							{ x: 0, y: 0 },
							{ x: 40, y: 0 },
							{ x: 40, y: 40 },
						],
						inscriptionPoint: { x: 25, y: -10 },
					}}
				/>
			</svg>
		</ReactFlowProvider>,
	);
	expect(rounded.querySelector("path")?.getAttribute("d")).toContain("Q 40 0");

	const { container: bezier } = render(
		<ReactFlowProvider>
			<svg>
				<ReplayEdge
					id="b"
					source="place:a"
					target="transition:b"
					sourceX={0}
					sourceY={0}
					targetX={80}
					targetY={0}
					sourcePosition={Position.Right}
					targetPosition={Position.Left}
					data={{ pulse: 0, firedId: null, route: [], inscriptionPoint: undefined }}
				/>
			</svg>
		</ReactFlowProvider>,
	);
	expect(bezier.querySelector("path")?.getAttribute("d")).toContain("C");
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
