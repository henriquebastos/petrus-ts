import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arr, bool, compile, num, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import {
	biomeArgs,
	browserSmokeArgs,
	discoverTsconfigs,
	docsArgs,
	eslintArgs,
	staticCheckNames,
} from "../../scripts/check.ts";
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

	test("biomeArgs falls back to full check on undefined or biome config changes, filters deleted paths, and scopes existing files after --", () => {
		expect(biomeArgs(undefined)).toStrictEqual(["format", "."]);
		expect(biomeArgs(["biome.json"], () => false)).toStrictEqual(["format", "."]);
		expect(biomeArgs([".gitignore", "README.md"], () => false)).toStrictEqual(["format", "."]);
		expect(biomeArgs([])).toBeUndefined();
		expect(biomeArgs(["deleted.ts"], () => false)).toBeUndefined();
		expect(biomeArgs(["packages/runtime/src/runtime.ts", "deleted.ts"], (p) => p !== "deleted.ts")).toStrictEqual([
			"format",
			"--no-errors-on-unmatched",
			"--files-ignore-unknown=true",
			"--",
			"packages/runtime/src/runtime.ts",
		]);
	});

	test("eslintArgs falls back to full check on root or package config changes, filters deleted paths, and scopes existing lintable files after --", () => {
		expect(eslintArgs(undefined)).toStrictEqual(["."]);
		expect(eslintArgs(["eslint.config.js"], () => false)).toStrictEqual(["."]);
		expect(eslintArgs(["packages/petri-net/tsconfig.json"], () => false)).toStrictEqual(["."]);
		expect(eslintArgs(["examples/classics/package.json"], () => false)).toStrictEqual(["."]);
		expect(eslintArgs(["pnpm-lock.yaml"], () => false)).toStrictEqual(["."]);
		expect(eslintArgs(["README.md"])).toBeUndefined();
		expect(eslintArgs(["deleted.ts"], () => false)).toBeUndefined();
		expect(eslintArgs(["native.test.mts"], () => true)).toContain("native.test.mts");
		expect(
			eslintArgs(["packages/runtime/src/runtime.ts", "README.md", "deleted.ts"], (p) => p !== "deleted.ts"),
		).toStrictEqual([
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

	test("browserSmokeArgs runs only on undefined or browser-portable package, lockfile, tsconfig, or script changes", () => {
		expect(browserSmokeArgs(undefined)).toStrictEqual(["scripts/check-browser-smoke.ts"]);
		expect(browserSmokeArgs(["packages/drivers/src/index.ts"])).toStrictEqual(["scripts/check-browser-smoke.ts"]);
		expect(browserSmokeArgs(["packages/net-viewer-react/package.json"])).toStrictEqual([
			"scripts/check-browser-smoke.ts",
		]);
		expect(browserSmokeArgs(["pnpm-lock.yaml"])).toStrictEqual(["scripts/check-browser-smoke.ts"]);
		expect(browserSmokeArgs(["scripts/check-browser-smoke.ts"])).toStrictEqual(["scripts/check-browser-smoke.ts"]);
		expect(browserSmokeArgs(["packages/host/src/host-engine.ts"])).toBeUndefined();
		expect(browserSmokeArgs(["packages/drivers/test/disk.ts"])).toBeUndefined();
		expect(browserSmokeArgs(["package.json.bak"])).toBeUndefined();
		expect(browserSmokeArgs(["scripts/check-browser-smoke.tsx"])).toBeUndefined();
		expect(browserSmokeArgs(["README.md"])).toBeUndefined();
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

	test("handles deletion-only, staged rename-out, tracked/untracked newline filenames, and --all/CI browser-smoke propagation", async () => {
		const root = mkdtempSync(join(tmpdir(), "petrus-check-diff-"));
		try {
			symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
			mkdirSync(join(root, "scripts"), { recursive: true });
			writeFileSync(
				join(root, "scripts", "check-docs.ts"),
				readFileSync(join(repoRoot, "scripts", "check-docs.ts")),
			);
			writeFileSync(
				join(root, "scripts", "check-browser-smoke.ts"),
				'console.error("browser-smoke-sentinel"); process.exit(1);\n',
				"utf8",
			);
			writeFileSync(join(root, "biome.json"), readFileSync(join(repoRoot, "biome.json")));
			writeFileSync(join(root, "tsconfig.base.json"), readFileSync(join(repoRoot, "tsconfig.base.json")));
			writeFileSync(join(root, "notes.md"), '# Broken\n\n```ts\nconst bad: number = "x";\n```\n', "utf8");
			writeFileSync(join(root, "extra.ts"), "export const extra = 1;\n", "utf8");
			const trackedNewline = "tracked\nfile.ts";
			writeFileSync(join(root, trackedNewline), "export const tracked = 1;\n", "utf8");
			mkdirSync(join(root, "packages", "drivers", "src"), { recursive: true });
			writeFileSync(join(root, "packages", "drivers", "src", "moved.ts"), "export const moved = 1;\n", "utf8");
			commitBaseline(root);
			const env = childEnv(root);
			execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root, env });

			// 1. Deletion-only of a non-config, non-portable file skips biome, eslint, and browser-smoke cleanly.
			rmSync(join(root, "extra.ts"));
			const deletionOnly = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(deletionOnly.stdout).toContain("-- biome (0.0s)\nskipped (0 changed files)");
			expect(deletionOnly.stdout).toContain("-- eslint (0.0s)\nskipped (0 changed files)");
			expect(deletionOnly.stdout).toContain("-- browser-smoke (0.0s)\nskipped (0 changed files)");
			expect(deletionOnly.stdout).not.toContain("notes.md:4 TS2322:");

			// --all and CI both run browser-smoke unconditionally and propagate its exit code 1 in the failed-step summary.
			const withAll = await runScript("scripts/check.ts", ["--all"], root, { CI: undefined });
			expect(withAll.exitCode).toBe(1);
			expect(withAll.stdout).toContain("browser-smoke-sentinel");
			expect(withAll.stderr).toMatch(/check failed \([^)]+\):.*\bbrowser-smoke\b/);
			const withCi = await runScript("scripts/check.ts", [], root, { CI: "true" });
			expect(withCi.exitCode).toBe(1);
			expect(withCi.stdout).toContain("browser-smoke-sentinel");
			expect(withCi.stderr).toMatch(/check failed \([^)]+\):.*\bbrowser-smoke\b/);

			// 2. Staged rename-out (`git mv`) from packages/drivers/src/ still triggers browser-smoke (proving --no-renames)
			//    without passing the deleted old path to biome/eslint.
			execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: root, env });
			execFileSync("git", ["mv", "packages/drivers/src/moved.ts", "moved.txt"], { cwd: root, env });
			const renameOut = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(renameOut.exitCode).toBe(1);
			expect(renameOut.stdout).toContain("browser-smoke-sentinel");
			expect(renameOut.stderr).toMatch(/check failed \([^)]+\):.*\bbrowser-smoke\b/);
			expect(renameOut.stdout).toContain("-- eslint (0.0s)\nskipped (0 changed files)");
			expect(renameOut.stdout).not.toContain("packages/drivers/src/moved.ts");

			// 3. Newline filenames:
			//    (a) untracked "line1.md\nline2.txt" does NOT end in .md (splitting on \n would turn it into "line1.md" and falsely trigger docs TS check);
			//    (b) untracked unformatted "untracked\nfile.ts" fails Biome as one intact argument (proving ls-files -z);
			//    (c) modified tracked "tracked\nfile.ts" fails Biome as one intact argument (proving git diff -z).
			execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: root, env });
			const nonMdNewline = "line1.md\nline2.txt";
			writeFileSync(join(root, nonMdNewline), "plain text\n", "utf8");
			const nonMdRun = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(nonMdRun.stdout).not.toContain("notes.md:4 TS2322:");
			rmSync(join(root, nonMdNewline));

			const untrackedNewline = "untracked\nfile.ts";
			writeFileSync(join(root, untrackedNewline), "export const bad=1\n", "utf8");
			const untrackedNlRun = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(untrackedNlRun.stdout).toMatch(/-- biome \([^)]+\): exit 1\n/);
			expect(untrackedNlRun.stdout).toContain("Checked 1 file");
			rmSync(join(root, untrackedNewline));

			writeFileSync(join(root, trackedNewline), "export const bad=2\n", "utf8");
			const trackedNlRun = await runScript("scripts/check.ts", [], root, { CI: undefined });
			expect(trackedNlRun.stdout).toMatch(/-- biome \([^)]+\): exit 1\n/);
			expect(trackedNlRun.stdout).toContain("Checked 1 file");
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
		"browser-smoke",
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
