import { join } from "node:path";
import { expect, test } from "vitest";
import type { Static } from "@earendil-works/pi-schema";
import { arr, num, obj, str } from "@earendil-works/pi-schema";
import { parseJson } from "../../scripts/json.ts";
import { readJson, repoRoot, runTool } from "./tools.ts";

const ruleOnFile = obj({ rule: str(), from: str() }, { open: true });

const cruiseOutput = obj(
	{
		modules: arr(obj({ source: str() }, { open: true })),
		summary: obj(
			{
				totalCruised: num(),
				violations: arr(obj({ from: str(), rule: obj({ name: str() }, { open: true }) }, { open: true })),
			},
			{ open: true },
		),
	},
	{ open: true },
);

async function cruise(cwd: string, config: string): Promise<Static<typeof cruiseOutput>> {
	const run = await runTool("depcruise", ["packages", "examples", "--config", config, "--output-type", "json"], cwd);
	return parseJson(run.stdout, cruiseOutput);
}

test("dependency-cruiser reports each planted violation by rule name", async () => {
	const fixture = join(repoRoot, "fixtures", "deps");
	const output = await cruise(fixture, "../../.dependency-cruiser.cjs");
	const expected = readJson(join(fixture, "expected.json"), arr(ruleOnFile));
	const reported = output.summary.violations.map((violation) => ({ rule: violation.rule.name, from: violation.from }));
	expect(new Set(reported.map((entry) => JSON.stringify(entry)))).toStrictEqual(
		new Set(expected.map((entry) => JSON.stringify(entry))),
	);
});

test("dependency-cruiser sees the real packages, the examples and their cross-package edges", async () => {
	const output = await cruise(repoRoot, ".dependency-cruiser.cjs");
	expect(output.summary.violations).toStrictEqual([]);
	expect(output.summary.totalCruised).toBeGreaterThan(10);
	expect(output.modules.some((module) => module.source.startsWith("examples/"))).toBe(true);
});
