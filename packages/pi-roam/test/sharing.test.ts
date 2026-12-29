import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { analyze } from "../src/analysis.ts";
import { progress, deliveryStatus } from "../worker/sharing.ts";

function homelab(name: string): string {
	return readFileSync(new URL(`../../../examples/roam-workflows/homelab/${name}`, import.meta.url), "utf8");
}

test("the homelab waits for an inspection before it records the maintenance window", () => {
	const { report } = analyze({
		source: homelab("workflow.pnet"),
		modules: { "window.pnet": homelab("window.pnet"), "inspection.pnet": homelab("inspection.pnet") },
		plays: [homelab("maintenance.play")],
		scenario: homelab("scenario.pnet"),
	});
	expect(report).toMatchObject({
		passed: true,
		inconclusive: false,
		scenario: { passed: true },
		plays: [{ passed: true, arrival: true }],
	});
});

test("inspection returns only progress and delivery returns only status", () => {
	const detail = JSON.stringify({
		status: "applied",
		used: 1,
		limit: 3,
		pending: ["sensitive"],
		recording: { script: "private" },
		artifacts: ["secret"],
	});
	expect(progress(detail)).toStrictEqual({ status: "applied", used: 1, limit: 3 });
	expect(deliveryStatus(detail)).toBe("applied");
	expect(() => progress('{"status":"missing"}')).toThrow();
	expect(() => deliveryStatus("{}")).toThrow();
});
