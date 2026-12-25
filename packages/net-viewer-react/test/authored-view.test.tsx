// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { NetLayout, Recording } from "@petrus/net-view-model";
import { Viewer } from "../src/index.ts";
import { installLayoutFakes } from "./fixture.ts";

let restoreLayout: (() => void) | undefined;
beforeAll(() => {
	restoreLayout = installLayoutFakes().restore;
});
afterAll(() => {
	restoreLayout?.();
});

const idleTimer = (): (() => void) => () => undefined;

function authoredFixture(): { readonly recording: Recording; readonly layout: NetLayout } {
	const recording: Recording = {
		format: "petrus-recording-1",
		title: "Human gate",
		source: "test",
		nodes: [
			{ id: "place:decision", kind: "place", name: "decision", detail: "Seq" },
			{
				id: "transition:approve_action",
				kind: "transition",
				name: "approve_action",
				detail: "d",
				variants: ["publish", "request_changes", "hold", "noop"],
			},
			{ id: "place:outbox", kind: "place", name: "outbox", detail: "Seq" },
			{ id: "place:decided", kind: "place", name: "decided", detail: "Seq" },
		],
		arcs: [
			{ id: "approve_action:input:0", source: "place:decision", target: "transition:approve_action", label: "d" },
			{
				id: "approve_action:output:0",
				source: "transition:approve_action",
				target: "place:outbox",
				label: "publish",
				variants: ["publish"],
			},
			{
				id: "approve_action:output:1",
				source: "transition:approve_action",
				target: "place:decided",
				label: "request_changes | hold",
				variants: ["request_changes", "hold"],
			},
		],
		frames: [
			{
				kind: "initial",
				label: "Initial marking",
				at: null,
				binding: {},
				marking: { decision: [1] },
				enabled: [{ transition: "approve_action", binding: { d: 1 } }],
			},
			{
				kind: "occurrence",
				label: "approve_action",
				at: 10,
				binding: { d: 1 },
				phase: "start",
				marking: {},
				busy: { approve_action: [{ d: 1 }] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve_action",
				at: 20,
				binding: { d: 1 },
				phase: "complete",
				variant: "hold",
				result: 0,
				marking: { decided: [1] },
				enabled: [],
			},
		],
		committedMarking: { decided: [1] },
	};
	const layout: NetLayout = {
		positions: {
			"place:decision": { x: 0, y: 0 },
			"transition:approve_action": { x: 160, y: 0 },
			"place:outbox": { x: 320, y: -60 },
			"place:decided": { x: 320, y: 60 },
		},
		routes: {
			"approve_action:input:0": [
				{ x: 50, y: 25 },
				{ x: 160, y: 25 },
			],
			"approve_action:output:0": [
				{ x: 180, y: 25 },
				{ x: 320, y: -35 },
			],
			"approve_action:output:1": [
				{ x: 180, y: 25 },
				{ x: 320, y: 85 },
			],
		},
		inscriptionPoints: {
			"approve_action:input:0": { x: 105, y: 25 },
			"approve_action:output:0": { x: 250, y: -5 },
			"approve_action:output:1": { x: 250, y: 55 },
		},
	};
	return { recording, layout };
}

afterEach(cleanup);

describe("authored projection in Viewer", () => {
	test("renders phase, variant, falsy result, in-flight state, and declared variants in inspectors and history", () => {
		const { recording, layout } = authoredFixture();
		const { container } = render(
			<Viewer
				recording={recording}
				layout={layout}
				timer={idleTimer}
				feed={undefined}
				clock={undefined}
				pending={[
					{
						id: "op-1",
						kind: "human",
						node: "approve_action",
						status: "pending",
					},
				]}
			/>,
		);

		// History cards show phase, variant, and in-flight deltas in both visible text and accessible label
		const f1Button = screen.getByRole("button", { name: /f1/i });
		expect(f1Button.textContent).toContain("start");
		expect(f1Button.textContent).toContain("in-flight(approve_action) +1");
		expect(f1Button.querySelector(".card-change")?.getAttribute("aria-label")).toContain(
			"in-flight(approve_action) +1",
		);
		const f2Button = screen.getByRole("button", { name: /f2/i });
		expect(f2Button.textContent).toContain("complete · hold");
		expect(f2Button.textContent).toContain("in-flight(approve_action) −1");

		// Jump to start frame (f1): approve_action is in flight
		fireEvent.click(f1Button);
		const transitionNode = container.querySelector('.petri-node.transition[data-executing="true"]');
		expect(transitionNode?.getAttribute("data-busy")).toBe("1");
		expect(container.querySelector(".busy-badge")?.textContent).toBe("1");
		expect(container.querySelector(".pending-badge")?.textContent).toBe("1");
		expect(screen.getByRole("region", { name: "In-flight at this frame" }).textContent).toContain("approve_action");

		// Select approve_action node: NodeInspector lists declared variants (including noop) and in-flight binding
		fireEvent.click(screen.getByRole("tab", { name: "Node" }));
		fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "transition:approve_action" } });
		expect(screen.getByLabelText("Declared variants").textContent).toBe("publishrequest_changesholdnoop");
		expect(screen.getByLabelText("In-flight bindings").textContent).toContain('"d": 1');

		// Step forward to completion frame (f2): Phase, Variant, and falsy Result 0 show in StepInspector
		fireEvent.click(screen.getByRole("button", { name: "Next frame" }));
		const inspector = screen.getByRole("region", { name: "Frame inspector" });
		expect(inspector.textContent).toContain("Phasecomplete");
		expect(inspector.textContent).toContain("Varianthold");
		expect(screen.getByLabelText("Frame result").textContent).toBe("0");
		expect(container.querySelector(".busy-badge")).toBeNull();
	});
});
