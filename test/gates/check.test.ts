import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { arr, bool, compile, obj, str } from "@earendil-works/pi-schema";
import { biomeArgs, discoverTsconfigs, eslintArgs, staticCheckNames } from "../../scripts/check.ts";
import mutationConfig from "../../vitest.mutation.config.ts";
import { readJson, repoRoot, runScript } from "./tools.ts";

describe("scripts/check.ts scoping and workspace discovery", () => {
	test("discovers every workspace tsconfig plus the root tsconfig", () => {
		const found = discoverTsconfigs(repoRoot);
		expect(found).toContain("packages/petri-net/tsconfig.json");
		expect(found).toContain("packages/antigravity/tsconfig.json");
		expect(found).toContain("examples/pr-readiness/tsconfig.json");
		expect(found.at(-1)).toBe("tsconfig.json");
		expect(found.length).toBeGreaterThanOrEqual(19);
	});

	test("biomeArgs falls back to full check on undefined or biome config changes, and scopes changed files after --", () => {
		expect(biomeArgs(undefined)).toStrictEqual(["format", "."]);
		expect(biomeArgs(["biome.json"])).toStrictEqual(["format", "."]);
		expect(biomeArgs([".gitignore", "README.md"])).toStrictEqual(["format", "."]);
		expect(biomeArgs([])).toBeUndefined();
		expect(biomeArgs(["packages/runtime/src/runtime.ts"])).toStrictEqual([
			"format",
			"--no-errors-on-unmatched",
			"--files-ignore-unknown=true",
			"--",
			"packages/runtime/src/runtime.ts",
		]);
	});

	test("eslintArgs falls back to full check on root or package config changes, and scopes lintable files after --", () => {
		expect(eslintArgs(undefined)).toStrictEqual(["."]);
		expect(eslintArgs(["eslint.config.js"])).toStrictEqual(["."]);
		expect(eslintArgs(["packages/petri-net/tsconfig.json"])).toStrictEqual(["."]);
		expect(eslintArgs(["examples/classics/package.json"])).toStrictEqual(["."]);
		expect(eslintArgs(["pnpm-lock.yaml"])).toStrictEqual(["."]);
		expect(eslintArgs(["README.md"])).toBeUndefined();
		expect(eslintArgs(["packages/runtime/src/runtime.ts", "README.md"])).toStrictEqual([
			"--no-warn-ignored",
			"--no-error-on-unmatched-pattern",
			"--",
			"packages/runtime/src/runtime.ts",
		]);
	});

	test("rejects unknown CLI flags", async () => {
		const run = await runScript("scripts/check.ts", ["--bogus"], repoRoot);
		expect(run.exitCode).toBe(1);
		expect(run.stderr).toContain("Unknown option(s): --bogus");
	});
});

test("scripts/check.ts runs the agreed static gates and keeps knip ignored binaries wired", () => {
	expect([...staticCheckNames]).toStrictEqual([
		"typecheck",
		"biome",
		"eslint",
		"deps",
		"api",
		"knip",
		"markdownlint",
		"docs",
	]);
	const knip = readJson(
		join(repoRoot, "knip.json"),
		obj(
			{ workspaces: obj({ ".": obj({ ignoreDependencies: arr(str()) }, { open: true }) }, { open: true }) },
			{ open: true },
		),
	);
	const scriptsText = ["scripts/check.ts", "scripts/check-entry-graphs.ts", "scripts/verify.ts"]
		.map((file) => readFileSync(join(repoRoot, file), "utf8"))
		.join("\n");
	const binaryByPackage: Readonly<Record<string, string>> = {
		"@typescript/native": 'bin("tsc")',
		"dependency-cruiser": '"depcruise"',
		fallow: 'bin("fallow")',
	};
	for (const dep of knip.workspaces["."].ignoreDependencies) {
		const expected = binaryByPackage[dep];
		expect(expected, dep).toBeDefined();
		expect(scriptsText).toContain(expected);
	}
});

test("vitest.mutation.config.ts keeps per-file isolation enabled for Stryker dry-run coverage", () => {
	const parsed = compile(obj({ test: obj({ isolate: bool() }, { open: true }) }, { open: true })).validate(
		mutationConfig,
	);
	expect(parsed.ok).toBe(true);
	if (parsed.ok) {
		expect(parsed.value.test.isolate).toBe(true);
	}
});
