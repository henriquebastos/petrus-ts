import { join } from "node:path";
import { expect, test } from "vitest";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { parseJson } from "../../scripts/json.ts";
import { readJson, repoRoot, runTool } from "./tools.ts";

const names = arr(obj({ name: str() }, { open: true }));
const knipReport = obj(
	{
		issues: arr(obj({ exports: names, dependencies: names, unlisted: names }, { open: true })),
	},
	{ open: true },
);
const expectedIssues = obj(
	{
		exports: arr(str()),
		dependencies: arr(str()),
		unlisted: arr(str()),
	},
	{ open: true },
);

test("knip reports the planted unused export, unused dependency and unlisted import", async () => {
	const fixture = join(repoRoot, "fixtures", "dead");
	const run = await runTool(
		"knip",
		["--config", "../../knip.json", "--reporter", "json", "--no-config-hints"],
		fixture,
	);
	const { issues } = parseJson(run.stdout, knipReport);
	expect(run.exitCode).not.toBe(0);
	expect({
		exports: issues.flatMap((issue) => issue.exports.map((entry) => entry.name)),
		dependencies: issues.flatMap((issue) => issue.dependencies.map((entry) => entry.name)),
		unlisted: issues.flatMap((issue) => issue.unlisted.map((entry) => entry.name)),
	}).toStrictEqual(readJson(join(fixture, "expected.json"), expectedIssues));
});
