import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { arr, bool, compile, num, obj, str } from "@earendil-works/pi-schema";
import { biomeArgs, discoverTsconfigs, docsArgs, eslintArgs, staticCheckNames } from "../../scripts/check.ts";
import mainConfig from "../../vitest.config.ts";
import mutationConfig from "../../vitest.mutation.config.ts";
import { childEnv, commitBaseline, readJson, repoRoot, runScript } from "./tools.ts";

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

	test("docsArgs compiles fenced TypeScript only on undefined, markdown, or tsconfig changes", () => {
		expect(docsArgs(undefined)).toStrictEqual(["scripts/check-docs.ts"]);
		expect(docsArgs(["README.md"])).toStrictEqual(["scripts/check-docs.ts"]);
		expect(docsArgs(["tsconfig.base.json"])).toStrictEqual(["scripts/check-docs.ts"]);
		expect(docsArgs(["packages/petri-net/tsconfig.json"])).toStrictEqual(["scripts/check-docs.ts"]);
		expect(docsArgs(["packages/runtime/src/runtime.ts"])).toStrictEqual(["scripts/check-docs.ts", "--skip-ts"]);
	});

	test("runs docs with fenced TypeScript compilation when a markdown file changed and skips it for non-doc changes", async () => {
		const root = mkdtempSync(join(tmpdir(), "petrus-check-docs-"));
		try {
			symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
			mkdirSync(join(root, "scripts"), { recursive: true });
			writeFileSync(
				join(root, "scripts", "check-docs.ts"),
				readFileSync(join(repoRoot, "scripts", "check-docs.ts")),
			);
			writeFileSync(join(root, "tsconfig.base.json"), readFileSync(join(repoRoot, "tsconfig.base.json")));
			writeFileSync(join(root, "docs.md"), "# Clean\n\n```ts\nconst ok: number = 1;\n```\n", "utf8");
			writeFileSync(join(root, "app.ts"), "export const ok = 1;\n", "utf8");
			commitBaseline(root);
			const env = childEnv(root);
			execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root, env });

			writeFileSync(join(root, "docs.md"), '# Broken\n\n```ts\nconst bad: number = "x";\n```\n', "utf8");
			const withMd = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(withMd.stdout).toContain("docs.md:4 TS2322:");

			execFileSync("git", ["checkout", "--", "docs.md"], { cwd: root, env });
			writeFileSync(join(root, "docs.md"), '# Broken baseline\n\n```ts\nconst bad: number = "x";\n```\n', "utf8");
			execFileSync("git", ["add", "docs.md"], { cwd: root, env });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=gate",
					"-c",
					"user.email=gate@example.invalid",
					"-c",
					"commit.gpgsign=false",
					"-c",
					"core.hooksPath=/dev/null",
					"commit",
					"--quiet",
					"--no-verify",
					"--message=broken baseline",
				],
				{ cwd: root, env },
			);
			execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root, env });
			writeFileSync(join(root, "app.ts"), "export const ok = 2;\n", "utf8");
			const withoutMd = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(withoutMd.stdout).not.toContain("docs.md:4 TS2322:");
			expect(withoutMd.stdout).toMatch(/-- docs \(\d+\.\ds\)\n/);

			const withCi = await runScript("scripts/check.ts", [], root, { CI: "true" });
			expect(withCi.stdout).toContain("docs.md:4 TS2322:");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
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

test("vitest.config.ts and vitest.mutation.config.ts enforce their explicit timeouts and isolation settings", () => {
	const mainSchema = compile(
		obj(
			{
				test: obj(
					{
						isolate: bool(),
						maxWorkers: num(),
						testTimeout: num(),
						hookTimeout: num(),
					},
					{ open: true },
				),
			},
			{ open: true },
		),
	);
	const mainParsed = mainSchema.validate(mainConfig);
	expect(mainParsed.ok).toBe(true);
	if (mainParsed.ok) {
		expect(mainParsed.value.test.isolate).toBe(false);
		expect(mainParsed.value.test.maxWorkers).toBeGreaterThanOrEqual(2);
		expect(mainParsed.value.test.testTimeout).toBe(120_000);
		expect(mainParsed.value.test.hookTimeout).toBe(120_000);
	}

	const mutationSchema = compile(
		obj(
			{
				test: obj(
					{
						isolate: bool(),
						testTimeout: num(),
						hookTimeout: num(),
					},
					{ open: true },
				),
			},
			{ open: true },
		),
	);
	const mutationParsed = mutationSchema.validate(mutationConfig);
	expect(mutationParsed.ok).toBe(true);
	if (mutationParsed.ok) {
		expect(mutationParsed.value.test.isolate).toBe(true);
		expect(mutationParsed.value.test.testTimeout).toBe(5_000);
		expect(mutationParsed.value.test.hookTimeout).toBe(10_000);
	}
});
