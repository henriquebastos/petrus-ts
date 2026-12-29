import { describe, expect, test } from "vitest";
import { runTool, sandbox } from "./tools.ts";

describe("gates that skip fixtures/, run on a sandbox copy of the real config", () => {
	test("Biome fails on a mangled source file", async () => {
		const root = sandbox({
			"biome.json": "biome.json",
			".gitignore": ".gitignore",
			"packages/x/src/mangled.ts": "fixtures/format/mangled.ts",
		});
		const run = await runTool("biome", ["format", "."], root);
		expect(run.exitCode).toBe(1);
		expect(run.stdout + run.stderr).toContain("packages/x/src/mangled.ts");
	});

	test("markdownlint fails on a malformed document", async () => {
		const root = sandbox({
			".markdownlint-cli2.jsonc": ".markdownlint-cli2.jsonc",
			"docs/bad.md": "fixtures/markdown/bad.md",
		});
		const run = await runTool("markdownlint-cli2", [], root);
		const rules = new Set([...run.stderr.matchAll(/ (MD\d{3})\//g)].map((match) => match[1]));
		expect(run.exitCode).toBe(1);
		expect(rules).toStrictEqual(new Set(["MD001", "MD012", "MD022"]));
	});

	test("uncovered Pi worker logic fails coverage even outside src", async () => {
		const root = sandbox({
			"vitest.config.ts": "vitest.config.ts",
			"test/test-scope.ts": "test/test-scope.ts",
			"test/test-scope-setup.ts": "test/test-scope-setup.ts",
			"packages/pi-roam/worker/branch.ts": "fixtures/coverage/branch.ts",
			"packages/pi-roam/test/branch.test.ts": "fixtures/coverage/worker.test.ts",
		});
		const run = await runTool("vitest", ["run", "--coverage", "--no-cache"], root);
		expect(run.exitCode).toBe(1);
		const failures = (run.stdout + run.stderr)
			.split("\n")
			.filter((line) => line.includes('"packages/pi-roam/{web,worker}/**" threshold'));
		expect(
			failures.map((line) => line.replace(/.*Coverage for (\w+) .*threshold \((\d+%)\).*/, "$1 $2")).sort(),
		).toEqual(["branches 85%", "functions 90%", "lines 90%", "statements 90%"]);
	});

	test("each coverage threshold fails when a branch and a function have no test", async () => {
		const root = sandbox({
			"vitest.config.ts": "vitest.config.ts",
			"test/test-scope.ts": "test/test-scope.ts",
			"test/test-scope-setup.ts": "test/test-scope-setup.ts",
			"packages/x/src/branch.ts": "fixtures/coverage/branch.ts",
			"packages/x/test/branch.test.ts": "fixtures/coverage/branch.test.ts",
		});
		const run = await runTool("vitest", ["run", "--coverage", "--no-cache"], root);
		expect(run.exitCode).toBe(1);
		const failed = [
			...(run.stdout + run.stderr).matchAll(
				/Coverage for (\w+) \([\d.]+%\) does not meet global threshold \((\d+)%\)/g,
			),
		].map((match) => `${match[1] ?? ""} ${match[2] ?? ""}`);
		expect(new Set(failed)).toStrictEqual(new Set(["lines 90", "functions 90", "statements 90", "branches 85"]));
	});
});
