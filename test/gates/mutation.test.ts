import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { arr, bool, map, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
	collectChangedPaths,
	coreLowerDependencies,
	createDiskPathChecker,
	executeMutationRun,
	formatReportSummary,
	parseCliArgs,
	selectMutationTargets,
	validateMutationReports,
} from "../../scripts/mutate-changed.ts";
import { mutationInputsChanged } from "../../scripts/mutation-inputs.ts";
import { childEnv, commitBaseline, readJson, repoRoot, runScript, runTool, sandbox } from "./tools.ts";

const mutant = obj(
	{
		mutatorName: str(),
		replacement: str(),
		status: str(),
		location: obj({ start: obj({ line: num() }, { open: true }) }, { open: true }),
	},
	{ open: true },
);
const mutationReport = obj(
	{
		files: map(obj({ mutants: arr(mutant) }, { open: true })),
		config: opt(
			obj(
				{
					incremental: opt(bool()),
					allowEmpty: opt(bool()),
					vitest: opt(obj({ related: opt(bool()) }, { open: true })),
				},
				{ open: true },
			),
		),
	},
	{ open: true },
);

function gitIn(root: string, ...args: readonly string[]): string {
	return execFileSync("git", args, { cwd: root, env: childEnv(root), encoding: "utf8" });
}

function commitAll(root: string, message: string): string {
	gitIn(root, "add", "--all");
	gitIn(
		root,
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
		`--message=${message}`,
	);
	return gitIn(root, "rev-parse", "HEAD").trim();
}

function writeText(path: string, content: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function createMinimalGitSandbox(): { readonly root: string; readonly baseSha: string } {
	const root = sandbox({
		".gitignore": ".gitignore",
		"packages/petri-net/src/ok.ts": "fixtures/mutation/alias/half.ts",
	});
	commitBaseline(root);
	return { root, baseSha: gitIn(root, "rev-parse", "HEAD").trim() };
}

test("Stryker reports the untested boundary Survived, the untested function NoCoverage, kills cross-layer mutants through aliases, and fails below the break score of 100", async () => {
	const root = sandbox({
		"stryker.config.json": "stryker.config.json",
		"vitest.config.ts": "vitest.config.ts",
		"vitest.mutation.config.ts": "vitest.mutation.config.ts",
		"test/mutation-seed.ts": "test/mutation-seed.ts",
		"test/test-scope.ts": "test/test-scope.ts",
		"test/test-scope-setup.ts": "test/test-scope-setup.ts",
		"tsconfig.base.json": "tsconfig.base.json",
		"tsconfig.mutation.json": "tsconfig.mutation.json",
		"packages/petri-net/package.json": "packages/petri-net/package.json",
		"packages/petri-net/src/guard.ts": "fixtures/mutation/guard.ts",
		"packages/petri-net/test/guard.test.ts": "fixtures/mutation/guard.test.ts",
		"packages/petri-net/src/index.ts": "fixtures/mutation/alias/index.ts",
		"packages/petri-net/src/half.ts": "fixtures/mutation/alias/half.ts",
		"packages/runtime/package.json": "packages/runtime/package.json",
		"packages/runtime/node_modules": "packages/runtime/node_modules",
		"packages/runtime/src/index.ts": "fixtures/mutation/runtime-alias/index.ts",
		"packages/runtime/src/double.ts": "fixtures/mutation/runtime-alias/double.ts",
		"packages/runtime/test/half.test.ts": "fixtures/mutation/alias/half.test.ts",
		"packages/drivers/package.json": "packages/drivers/package.json",
		"packages/drivers/node_modules": "packages/drivers/node_modules",
		"packages/drivers/test/double.test.ts": "fixtures/mutation/runtime-alias/double.test.ts",
	});
	const run = await runTool("stryker", ["run", "--reporters", "json"], root);
	expect(run.exitCode, run.stdout + run.stderr).toBe(1);
	expect(run.stdout + run.stderr).toContain("under breaking threshold");
	const report = readJson(join(root, "reports", "mutation", "mutation.json"), mutationReport);
	const targets = [
		{ file: "packages/petri-net/src/guard.ts", prefix: "packages/petri-net/src/" },
		{ file: "packages/petri-net/src/half.ts", prefix: "packages/petri-net/src/" },
		{ file: "packages/runtime/src/double.ts", prefix: "packages/runtime/src/" },
	];
	const outcomes = targets
		.flatMap(({ file, prefix }) =>
			(report.files[file]?.mutants ?? []).map(
				(entry) =>
					`${file.slice(prefix.length)}:${String(entry.location.start.line)} ${entry.mutatorName} ${entry.replacement} ${entry.status}`,
			),
		)
		.sort();
	expect(outcomes).toStrictEqual(readJson(join(repoRoot, "fixtures", "mutation", "expected.json"), arr(str())));
});

test("Stryker runs at most 3 workers, because more of them, each with its own Vitest pool, overload the machine and turn assertion kills into test timeouts", () => {
	const config = readJson(join(repoRoot, "stryker.config.json"), obj({ concurrency: num() }, { open: true }));
	expect(config.concurrency).toBeLessThanOrEqual(3);
});

test("mutationInputsChanged skips mutation testing only for commits that change no package, Stryker, Vitest, TypeScript or dependency file", () => {
	const outside = ["README.md", "examples/pr-review/src/host.ts", "test/gates/docs.test.ts", "scripts/check-docs.ts"];
	expect(mutationInputsChanged(outside)).toBe(false);
	expect(mutationInputsChanged([])).toBe(false);
	const inputs = [
		"packages/runtime/src/runtime.ts",
		"packages/net-view-model/test/project.test.ts",
		"stryker.config.json",
		"vitest.config.ts",
		"vitest.mutation.config.ts",
		"tsconfig.base.json",
		"tsconfig.mutation.json",
		"test/mutation-seed.ts",
		"test/test-scope.ts",
		"test/test-scope-setup.ts",
		"package.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		".node-version",
	];
	for (const path of inputs) expect(mutationInputsChanged([...outside, path]), path).toBe(true);
	expect(mutationInputsChanged(["examples/pr-review/package.json", "examples/pr-review/tsconfig.json"])).toBe(false);
});

function readCoreDirectDependencies(strykerPackages: readonly string[]): ReadonlyMap<string, readonly string[]> {
	const manifestSchema = obj(
		{
			dependencies: opt(map(str())),
			devDependencies: opt(map(str())),
			peerDependencies: opt(map(str())),
		},
		{ open: true },
	);
	const coreSet = new Set(strykerPackages);
	const directDeps = new Map<string, readonly string[]>();
	for (const pkg of strykerPackages) {
		const manifest = readJson(join(repoRoot, "packages", pkg, "package.json"), manifestSchema);
		const all = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
		directDeps.set(
			pkg,
			Object.keys(all)
				.filter((name) => name.startsWith("@petrus/"))
				.map((name) => name.slice("@petrus/".length))
				.filter((name) => coreSet.has(name)),
		);
	}
	return directDeps;
}

function collectCoreDeps(pkg: string, directDeps: ReadonlyMap<string, readonly string[]>, visited: Set<string>): void {
	if (visited.has(pkg)) {
		return;
	}
	visited.add(pkg);
	for (const dep of directDeps.get(pkg) ?? []) {
		collectCoreDeps(dep, directDeps, visited);
	}
}

function transitiveCoreClosure(pkg: string, directDeps: ReadonlyMap<string, readonly string[]>): readonly string[] {
	const visited = new Set<string>();
	collectCoreDeps(pkg, directDeps, visited);
	return [...visited].sort();
}

test("coreLowerDependencies matches stryker.config.json core packages and their transitive @petrus workspace dependencies", () => {
	const config = readJson(join(repoRoot, "stryker.config.json"), obj({ mutate: arr(str()) }, { open: true }));
	const strykerPackages = config.mutate.map((pattern) => {
		const match = /^packages\/([^/]+)\/src\/\*\*\/\*\.ts$/.exec(pattern);
		expect(match?.[1], pattern).toBeDefined();
		return match?.[1] ?? "";
	});
	expect(Object.keys(coreLowerDependencies).sort()).toStrictEqual([...strykerPackages].sort());

	const directDeps = readCoreDirectDependencies(strykerPackages);
	for (const pkg of strykerPackages) {
		expect([...(coreLowerDependencies[pkg] ?? [])].sort(), pkg).toStrictEqual(transitiveCoreClosure(pkg, directDeps));
	}
});

test("selectMutationTargets escapes glob metacharacters, widens brace/bang and config diffs, expands test diffs across lower core deps, and handles warn-and-skip cases", () => {
	const exact = (): "exact" => "exact";
	const safeRoot = "/tmp/petrus-safe";

	expect(
		selectMutationTargets(["README.md", "packages/drivers/src/agent.ts"], { repoRoot: safeRoot, fileState: exact }),
	).toStrictEqual({
		mutate: [],
		warnings: [],
		skipped: false,
	});

	expect(
		selectMutationTargets(["packages/petri-net/src/queue[1].ts", "packages/runtime/src/a*b?c(d)+@e.ts"], {
			repoRoot: safeRoot,
			fileState: exact,
		}),
	).toStrictEqual({
		mutate: ["packages/petri-net/src/queue[[]1[]].ts", "packages/runtime/src/a[*]b[?]c[(]d[)][+][@]e.ts"],
		warnings: [],
		skipped: false,
	});

	for (const widened of [
		"packages/petri-net/src/a{b,c}.ts",
		"packages/petri-net/src/a}b.ts",
		"packages/petri-net/src/!bang.ts",
	]) {
		expect(
			selectMutationTargets([widened, "packages/petri-net/src/other.ts"], { repoRoot: safeRoot, fileState: exact }),
			widened,
		).toStrictEqual({
			mutate: ["packages/petri-net/src/**/*.ts"],
			warnings: [],
			skipped: false,
		});
	}

	expect(
		selectMutationTargets(["packages/petri-net/src/deleted.ts"], { repoRoot: safeRoot, fileState: () => "missing" }),
	).toStrictEqual({ mutate: [], warnings: [], skipped: false });

	expect(
		selectMutationTargets(["packages/net-play/test/deleted.test.ts"], {
			repoRoot: safeRoot,
			fileState: () => "missing",
		}),
	).toStrictEqual({
		mutate: ["packages/net-play/src/**/*.ts", "packages/net-text/src/**/*.ts", "packages/petri-net/src/**/*.ts"],
		warnings: [],
		skipped: false,
	});

	expect(
		selectMutationTargets(["packages/net-check/test/check.test.ts"], { repoRoot: safeRoot, fileState: exact }),
	).toStrictEqual({
		mutate: [
			"packages/net-analysis/src/**/*.ts",
			"packages/net-check/src/**/*.ts",
			"packages/net-play/src/**/*.ts",
			"packages/net-text/src/**/*.ts",
			"packages/petri-net/src/**/*.ts",
		],
		warnings: [],
		skipped: false,
	});

	expect(
		selectMutationTargets(["packages/runtime/tsconfig.json"], { repoRoot: safeRoot, fileState: exact }),
	).toStrictEqual({
		mutate: ["packages/runtime/src/**/*.ts"],
		warnings: [],
		skipped: false,
	});
	expect(
		selectMutationTargets(["packages/petri-net/package.json"], { repoRoot: safeRoot, fileState: exact }),
	).toStrictEqual({
		mutate: ["packages/petri-net/src/**/*.ts"],
		warnings: [],
		skipped: false,
	});

	const rootSkipped = selectMutationTargets(["stryker.config.json", "packages/petri-net/src/a.ts"], {
		repoRoot: safeRoot,
		fileState: exact,
	});
	expect(rootSkipped.skipped).toBe(true);
	expect(rootSkipped.mutate).toStrictEqual([]);
	expect(rootSkipped.warnings[0]).toContain("pnpm periodic --force");
	expect(rootSkipped.warnings[0]).toContain(
		"--validate-report reports/mutation/mutation.html reports/mutation/mutation.json",
	);

	const higherOnly = selectMutationTargets(["packages/drivers/test/shell.test.ts"], {
		repoRoot: safeRoot,
		fileState: exact,
	});
	expect(higherOnly.skipped).toBe(true);
	expect(higherOnly.mutate).toStrictEqual([]);
	expect(higherOnly.warnings[0]).toContain("packages/drivers/test/shell.test.ts");
	expect(higherOnly.warnings[0]).toContain("pnpm periodic --force");

	const higherPlusDeletedCore = selectMutationTargets(
		["packages/drivers/test/shell.test.ts", "packages/petri-net/src/deleted.ts"],
		{ repoRoot: safeRoot, fileState: () => "missing" },
	);
	expect(higherPlusDeletedCore.skipped).toBe(true);
	expect(higherPlusDeletedCore.mutate).toStrictEqual([]);

	const higherPlusCore = selectMutationTargets(
		["packages/drivers/test/shell.test.ts", "packages/petri-net/src/net.ts"],
		{ repoRoot: safeRoot, fileState: exact },
	);
	expect(higherPlusCore.skipped).toBe(false);
	expect(higherPlusCore.mutate).toStrictEqual(["packages/petri-net/src/net.ts"]);
	expect(higherPlusCore.warnings).toHaveLength(1);
});

test("selectMutationTargets rejects unsafe checkout paths, normalized-backslash and ignored core sources (even alongside rootInputs), and on-disk case mismatches while allowing valid case-only renames", () => {
	const exact = (): "exact" => "exact";
	for (const badRoot of [
		"/tmp/repo\\bad",
		"/tmp/repo[1]",
		"/tmp/repo*glob",
		"/tmp/repo{a,b}",
		"/tmp/repo!neg",
		"/tmp/.hidden/repo",
		"/tmp/Node_Modules/repo",
		"/tmp/cache.TSBUILDINFO/repo",
	]) {
		expect(() => selectMutationTargets([], { repoRoot: badRoot, fileState: exact }), badRoot).toThrow();
	}

	const safeRoot = "/tmp/petrus-safe";
	for (const badSource of [
		"packages/petri-net/src/sub\\file.ts",
		"packages/petri-net/src\\fire.ts",
		"packages\\petri-net\\src\\fire.ts",
		"packages/\\petri-net/src/fire.ts",
		"packages/petri-net/\\src/fire.ts",
		"packages/petri-net\\src/test/fire.ts",
		"packages/petri-net/src/a\\..\\..\\fire.ts",
		"packages/petri-net/src/.ts",
		"packages/petri-net/src/.hidden.ts",
		"packages/petri-net/src/.dir/file.ts",
		"packages/petri-net/src/Node_Modules/file.ts",
		"packages/petri-net/src/dir.TSBUILDINFO/file.ts",
	]) {
		expect(() => selectMutationTargets([badSource], { repoRoot: safeRoot, fileState: exact }), badSource).toThrow();
		expect(
			() => selectMutationTargets(["package.json", badSource], { repoRoot: safeRoot, fileState: exact }),
			`root+${badSource}`,
		).toThrow();
		expect(
			() => selectMutationTargets([], { repoRoot: safeRoot, trackedCoreSources: [badSource], fileState: exact }),
			`tracked:${badSource}`,
		).toThrow();
	}

	const diskRoot = sandbox({});
	writeText(join(diskRoot, "packages", "petri-net", "src", "CaseFile.ts"), "export const x = 1;\n");
	const checkDisk = createDiskPathChecker(diskRoot);
	expect(checkDisk("packages/petri-net/src/CaseFile.ts")).toBe("exact");
	expect(checkDisk("packages/petri-net/src/missing.ts")).toBe("missing");
	expect(checkDisk("packages/petri-net/src/casefile.ts")).toStrictEqual({
		kind: "case-mismatch",
		actual: "packages/petri-net/src/CaseFile.ts",
	});
	expect(() =>
		selectMutationTargets([], {
			repoRoot: diskRoot,
			trackedCoreSources: ["packages/petri-net/src/casefile.ts"],
		}),
	).toThrow(/spelling mismatch/i);

	// Both committed and unstaged case-only renames (`casefile.ts` deleted, `CaseFile.ts` added) succeed when deletion is preserved.
	expect(
		selectMutationTargets(["packages/petri-net/src/casefile.ts", "packages/petri-net/src/CaseFile.ts"], {
			repoRoot: diskRoot,
			trackedCoreSources: ["packages/petri-net/src/casefile.ts"],
			deletedPaths: new Set(["packages/petri-net/src/casefile.ts"]),
		}),
	).toStrictEqual({
		mutate: ["packages/petri-net/src/CaseFile.ts"],
		warnings: [],
		skipped: false,
	});

	// Non-ENOENT directory read failures (such as EACCES) must propagate rather than silently drop targets.
	if (typeof process.getuid === "function" && process.getuid() !== 0) {
		const lockedDir = join(diskRoot, "packages", "petri-net", "src");
		chmodSync(lockedDir, 0o000);
		try {
			expect(() => createDiskPathChecker(diskRoot)("packages/petri-net/src/CaseFile.ts")).toThrow();
		} finally {
			chmodSync(lockedDir, 0o755);
		}
	}
});

test("parseCliArgs validates modes and rejects unknown flags or wrong arity", () => {
	expect(parseCliArgs([])).toStrictEqual({ kind: "working-tree" });
	expect(parseCliArgs(["origin/main"])).toStrictEqual({ kind: "working-tree", base: "origin/main" });
	expect(parseCliArgs(["base", "head"])).toStrictEqual({ kind: "commit-range", base: "base", head: "head" });
	expect(parseCliArgs(["--validate-report", "a.html", "a.json"])).toStrictEqual({
		kind: "validate-report",
		htmlPath: "a.html",
		jsonPath: "a.json",
	});
	for (const bad of [
		["--unknown"],
		["--validate-report"],
		["--validate-report", "a.html"],
		["--validate-report", "a.html", "a.json", "extra"],
		["a", "b", "c"],
		["-base"],
		[""],
	]) {
		expect(() => parseCliArgs(bad), JSON.stringify(bad)).toThrow();
	}
});

function seedAllowedIgnoredArtifacts(root: string): void {
	writeText(join(root, "coverage", "coverage-final.json"), "{}");
	writeText(join(root, "reports", "mutation", "mutation.json"), "{}");
	writeText(join(root, ".stryker-tmp", "marker"), "1");
	writeText(join(root, ".fallow", "cache"), "1");
	writeText(join(root, ".amp", "portals", "p"), "1");
	writeText(join(root, ".petrus", "state"), "1");
	writeText(join(root, "examples", "classics", ".petrus", "state"), "1");
	writeText(join(root, "examples", "classics", "viewer", "dist", "app.js"), "");
	writeText(join(root, "examples", "markdown-chat", "viewer", "dist", "app.js"), "");
	writeText(join(root, "packages", "antigravity", "dist", "app.js"), "");
	writeText(join(root, "packages", "petri-net", "tsconfig.tsbuildinfo"), "{}");
	writeText(join(root, ".DS_Store"), "");
	writeText(join(root, "examples", "classics", "viewer", "public", "run.json"), "{}");
	writeText(join(root, "examples", "classics", "viewer", "public", "dining.json"), "{}");
	writeText(join(root, "examples", "classics", "viewer", "public", "pr-.json"), "{}");
	writeText(join(root, "examples", "classics", "viewer", "public", "pr-123.json"), "{}");
	writeText(join(root, "packages", "petri-net", "node_modules", ".keep"), "");
}

function assertDisallowedExcludedFilesRejected(root: string, baseSha: string, headSha: string): void {
	const excludeFile = join(root, ".git", "info", "exclude");
	const disallowedCases: readonly { readonly rule: string; readonly file: string; readonly cleanup: string }[] = [
		{
			rule: "/packages/petri-net/dist/\n",
			file: "packages/petri-net/dist/leak.js",
			cleanup: "packages/petri-net/dist",
		},
		{
			rule: "/examples/classics/viewer/dist-old/\n",
			file: "examples/classics/viewer/dist-old/app.js",
			cleanup: "examples/classics/viewer/dist-old",
		},
		{
			rule: "/examples/classics/viewer/public/extra.ts\n",
			file: "examples/classics/viewer/public/extra.ts",
			cleanup: "examples/classics/viewer/public/extra.ts",
		},
		{
			rule: "/examples/classics/viewer/public/\n",
			file: "examples/classics/viewer/public/extra.ts",
			cleanup: "examples/classics/viewer/public/extra.ts",
		},
		{
			rule: "/examples/classics/viewer/public/pr-a/b.json\n",
			file: "examples/classics/viewer/public/pr-a/b.json",
			cleanup: "examples/classics/viewer/public/pr-a",
		},
		{
			rule: "/packages/petri-net/src/hidden.ts\n",
			file: "packages/petri-net/src/hidden.ts",
			cleanup: "packages/petri-net/src/hidden.ts",
		},
		{
			rule: "/packages/runtime/node_modules\n",
			file: "packages/runtime/node_modules",
			cleanup: "packages/runtime/node_modules",
		},
		{
			rule: "/packages/petri-net/.DS_Store/\n",
			file: "packages/petri-net/.DS_Store/sneak.ts",
			cleanup: "packages/petri-net/.DS_Store",
		},
		{
			rule: "/packages/petri-net/fake.tsbuildinfo/\n",
			file: "packages/petri-net/fake.tsbuildinfo/sneak.ts",
			cleanup: "packages/petri-net/fake.tsbuildinfo",
		},
	];
	for (const item of disallowedCases) {
		writeFileSync(excludeFile, item.rule, "utf8");
		writeText(join(root, item.file), "x");
		expect(
			() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha }),
			item.file,
		).toThrow(/git-ignored/i);
		rmSync(join(root, item.cleanup), { recursive: true, force: true });
	}
	writeFileSync(excludeFile, "", "utf8");
	writeText(join(root, "packages", "petri-net", "src", "node_modules", "evil.ts"), "export const x = 1;\n");
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toThrow(
		/git-ignored/i,
	);
}

test("collectChangedPaths enforces worktree root, safe ref resolution, working-tree diffs, and strict commit-range cleanliness guards", () => {
	const { root, baseSha } = createMinimalGitSandbox();
	writeText(join(root, "packages", "petri-net", "src", "second.ts"), "export const second = 2;\n");
	const headSha = commitAll(root, "add second");

	expect(() => collectChangedPaths(join(root, "packages", "petri-net"), { kind: "working-tree" })).toThrow(
		/worktree root/i,
	);
	expect(() => collectChangedPaths(root, { kind: "working-tree", base: "does-not-exist" })).toThrow();
	expect(() => collectChangedPaths(root, { kind: "working-tree", base: "HEAD^{tree}" })).toThrow();
	expect(collectChangedPaths(root, { kind: "working-tree" })).toStrictEqual({
		changedPaths: [],
		deletedPaths: new Set(),
	});
	expect(collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toStrictEqual({
		changedPaths: ["packages/petri-net/src/second.ts"],
		deletedPaths: new Set(),
	});
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: baseSha })).toThrow(/HEAD/i);

	// Working-tree mode collects staged, unstaged, untracked, deleted, and newline filenames with --no-renames.
	writeText(join(root, "packages", "petri-net", "src", "untracked.ts"), "export const u = 1;\n");
	writeText(join(root, "packages", "petri-net", "src", "line\nbreak.ts"), "export const n = 1;\n");
	rmSync(join(root, "packages", "petri-net", "src", "ok.ts"));
	const workingTree = collectChangedPaths(root, { kind: "working-tree", base: baseSha });
	expect([...workingTree.changedPaths].sort()).toStrictEqual([
		"packages/petri-net/src/line\nbreak.ts",
		"packages/petri-net/src/ok.ts",
		"packages/petri-net/src/second.ts",
		"packages/petri-net/src/untracked.ts",
	]);
	expect(workingTree.deletedPaths).toStrictEqual(new Set(["packages/petri-net/src/ok.ts"]));
	rmSync(join(root, "packages", "petri-net", "src", "untracked.ts"));
	rmSync(join(root, "packages", "petri-net", "src", "line\nbreak.ts"));
	gitIn(root, "checkout", "--", "packages/petri-net/src/ok.ts");

	// Staged change, untracked file under examples/, skip-worktree, and assume-unchanged fail commit-range mode.
	writeText(join(root, "packages", "petri-net", "src", "second.ts"), "export const second = 3;\n");
	gitIn(root, "add", "packages/petri-net/src/second.ts");
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toThrow(/clean/i);
	gitIn(root, "reset", "--hard", "HEAD");

	writeText(join(root, "examples", "classics", "scratch.ts"), "export const s = 1;\n");
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toThrow(/clean/i);
	rmSync(join(root, "examples"), { recursive: true, force: true });

	gitIn(root, "update-index", "--skip-worktree", "packages/petri-net/src/second.ts");
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toThrow(
		/skip-worktree|assume-unchanged/i,
	);
	gitIn(root, "update-index", "--no-skip-worktree", "packages/petri-net/src/second.ts");

	gitIn(root, "update-index", "--assume-unchanged", "packages/petri-net/src/second.ts");
	expect(() => collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toThrow(
		/skip-worktree|assume-unchanged/i,
	);
	gitIn(root, "update-index", "--no-assume-unchanged", "packages/petri-net/src/second.ts");

	seedAllowedIgnoredArtifacts(root);
	expect(collectChangedPaths(root, { kind: "commit-range", base: baseSha, head: headSha })).toStrictEqual({
		changedPaths: ["packages/petri-net/src/second.ts"],
		deletedPaths: new Set(),
	});
	assertDisallowedExcludedFilesRejected(root, baseSha, headSha);
});

function writeJsonReport(jsonPath: string, mutants: readonly Record<string, unknown>[]): void {
	writeFileSync(
		jsonPath,
		JSON.stringify({ schemaVersion: "1.0", files: { "packages/petri-net/src/a.ts": { mutants } } }),
		"utf8",
	);
}

test("validateMutationReports enforces HTML completion, pi-schema structure, status allowlist, covered non-static Timeouts, and separates Timeout from timeout-killed counts", async () => {
	const dir = sandbox({});
	const htmlPath = join(dir, "changed.html");
	const jsonPath = join(dir, "changed.json");

	writeFileSync(htmlPath, "<!doctype html><html><body>ok</body></html>\n", "utf8");
	writeJsonReport(jsonPath, [
		{ id: "1", mutatorName: "ArithmeticOperator", status: "Killed", location: { start: { line: 1 } } },
		{
			id: "2",
			mutatorName: "BlockStatement",
			status: "Killed",
			statusReason: "Error: Test timed out in 5000ms.",
			location: { start: { line: 2 } },
		},
		{
			id: "3",
			mutatorName: "BlockStatement",
			status: "Killed",
			statusReason: "Hook timed out in 10000ms.",
			location: { start: { line: 3 } },
		},
		{
			id: "4",
			mutatorName: "ConditionalExpression",
			status: "Timeout",
			static: false,
			coveredBy: ["t1"],
			location: { start: { line: 4 } },
		},
		{
			id: "5",
			mutatorName: "ConditionalExpression",
			status: "Timeout",
			static: true,
			coveredBy: [],
			location: { start: { line: 5 } },
		},
		{ id: "6", mutatorName: "BooleanLiteral", status: "CompileError", location: { start: { line: 6 } } },
		{ id: "7", mutatorName: "StringLiteral", status: "Ignored", location: { start: { line: 7 } } },
	]);

	const summary = validateMutationReports(htmlPath, jsonPath);
	expect(summary).toStrictEqual({
		totalMutants: 7,
		killed: 3,
		timeout: 2,
		timeoutKilled: 2,
		compileError: 1,
		ignored: 1,
	});
	expect(formatReportSummary(summary)).toContain("2 Timeout, 2 timeout-killed");

	const cliOk = await runScript("scripts/mutate-changed.ts", ["--validate-report", htmlPath, jsonPath], dir);
	expect(cliOk.exitCode, cliOk.stdout + cliOk.stderr).toBe(0);
	expect(cliOk.stdout).toContain("2 Timeout, 2 timeout-killed");

	// Zero mutants (type-only file) is valid.
	writeFileSync(jsonPath, JSON.stringify({ schemaVersion: "1.0", files: {} }), "utf8");
	expect(validateMutationReports(htmlPath, jsonPath).totalMutants).toBe(0);

	// Disallowed statuses fail closed.
	for (const badStatus of ["Survived", "NoCoverage", "RuntimeError", "Pending", "UnknownStatus"]) {
		writeJsonReport(jsonPath, [{ id: "1", mutatorName: "X", status: badStatus, location: { start: { line: 1 } } }]);
		expect(() => validateMutationReports(htmlPath, jsonPath), badStatus).toThrow(new RegExp(badStatus));
	}

	// Non-static Timeout (false or omitted) without coveredBy fails closed.
	for (const entry of [
		{ id: "1", mutatorName: "X", status: "Timeout", static: false, location: { start: { line: 1 } } },
		{ id: "1", mutatorName: "X", status: "Timeout", static: false, coveredBy: [], location: { start: { line: 1 } } },
		{ id: "1", mutatorName: "X", status: "Timeout", location: { start: { line: 1 } } },
	]) {
		writeJsonReport(jsonPath, [entry]);
		expect(() => validateMutationReports(htmlPath, jsonPath)).toThrow(/coveredBy/i);
	}

	// Malformed schema and missing/empty/truncated reports fail closed.
	writeFileSync(jsonPath, JSON.stringify({ files: {} }), "utf8");
	expect(() => validateMutationReports(htmlPath, jsonPath)).toThrow(/schema/i);
	writeFileSync(jsonPath, JSON.stringify({ schemaVersion: "1.0", files: {} }), "utf8");
	expect(() => validateMutationReports(htmlPath, join(dir, "missing.json"))).toThrow();
	writeFileSync(htmlPath, "", "utf8");
	expect(() => validateMutationReports(htmlPath, jsonPath)).toThrow(/<\/html>/i);
	writeFileSync(htmlPath, "<html><body>truncated", "utf8");
	expect(() => validateMutationReports(htmlPath, jsonPath)).toThrow(/<\/html>/i);
	expect(() => validateMutationReports(join(dir, "missing.html"), jsonPath)).toThrow();

	const cliBad = await runScript("scripts/mutate-changed.ts", ["--validate-report", htmlPath, jsonPath], dir);
	expect(cliBad.exitCode).toBe(1);
});

test("executeMutationRun isolates per-run reports from concurrent overwrites and fails on in-memory RuntimeError or non-zero exitCode", async () => {
	const dir = sandbox({});
	const validHtml = "<html><body>ok</body></html>\n";
	const validJson = JSON.stringify({
		schemaVersion: "1.0",
		files: {
			"packages/petri-net/src/a.ts": {
				mutants: [{ id: "1", mutatorName: "X", status: "Killed", location: { start: { line: 1 } } }],
			},
		},
	});
	const sharedHtml = join(dir, "reports", "mutation", "changed.html");
	const sharedJson = join(dir, "reports", "mutation", "changed.json");

	// Missing private JSON fails even if a concurrent writer puts valid JSON at the shared report path and in-memory mutants pass; nothing partial is published.
	await expect(
		executeMutationRun(dir, ["packages/petri-net/src/a.ts"], ({ htmlFileName }) => {
			writeFileSync(htmlFileName, validHtml, "utf8");
			writeText(sharedJson, validJson);
			return Promise.resolve({
				mutantResults: [
					{
						id: "1",
						fileName: "packages/petri-net/src/a.ts",
						mutatorName: "X",
						status: "Killed",
						location: { start: { line: 1 } },
					},
				],
				exitCode: 0,
			});
		}),
	).rejects.toThrow();
	expect(existsSync(sharedHtml)).toBe(false);

	// In-memory RuntimeError fails even when reports look valid and does not publish reports.
	await expect(
		executeMutationRun(dir, ["packages/petri-net/src/a.ts"], ({ htmlFileName, jsonFileName }) => {
			writeFileSync(htmlFileName, validHtml, "utf8");
			writeFileSync(jsonFileName, validJson, "utf8");
			return Promise.resolve({
				mutantResults: [
					{
						id: "1",
						fileName: "packages/petri-net/src/a.ts",
						mutatorName: "X",
						status: "RuntimeError",
						location: { start: { line: 1 } },
					},
				],
				exitCode: 0,
			});
		}),
	).rejects.toThrow(/RuntimeError/);
	expect(existsSync(sharedHtml)).toBe(false);
	expect(existsSync(sharedJson)).toBe(false);

	// Non-zero exitCode fails even when reports and in-memory mutants look valid and does not publish reports.
	await expect(
		executeMutationRun(dir, ["packages/petri-net/src/a.ts"], ({ htmlFileName, jsonFileName }) => {
			writeFileSync(htmlFileName, validHtml, "utf8");
			writeFileSync(jsonFileName, validJson, "utf8");
			return Promise.resolve({
				mutantResults: [
					{
						id: "1",
						fileName: "packages/petri-net/src/a.ts",
						mutatorName: "X",
						status: "Killed",
						location: { start: { line: 1 } },
					},
				],
				exitCode: 1,
			});
		}),
	).rejects.toThrow(/non-zero exit code 1/i);
	expect(existsSync(sharedHtml)).toBe(false);
	expect(existsSync(sharedJson)).toBe(false);

	// Mid-publication failure on the second rename cleans up both targets under the lock so no mixed report pair survives.
	let renameCount = 0;
	await expect(
		executeMutationRun(
			dir,
			["packages/petri-net/src/a.ts"],
			({ htmlFileName, jsonFileName }) => {
				writeFileSync(htmlFileName, validHtml, "utf8");
				writeFileSync(jsonFileName, validJson, "utf8");
				// Simulate another run publishing a prior passing pair before our publication starts.
				writeText(sharedHtml, "<html><body>prior</body></html>\n");
				writeText(sharedJson, validJson);
				return Promise.resolve({
					mutantResults: [
						{
							id: "1",
							fileName: "packages/petri-net/src/a.ts",
							mutatorName: "X",
							status: "Killed",
							location: { start: { line: 1 } },
						},
					],
					exitCode: 0,
				});
			},
			(from, to) => {
				renameCount += 1;
				if (renameCount === 2) {
					throw new Error("simulated rename failure");
				}
				renameSync(from, to);
			},
		),
	).rejects.toThrow(/simulated rename failure/);
	expect(existsSync(sharedHtml)).toBe(false);
	expect(existsSync(sharedJson)).toBe(false);
});

test("scripts/mutate-changed.ts runs Stryker on queue[1].ts and a type-only file without mutating untouched queue1.ts or touching pre-existing incremental/full reports", async () => {
	const root = sandbox({
		".gitignore": ".gitignore",
		"stryker.config.json": "stryker.config.json",
		"vitest.config.ts": "vitest.config.ts",
		"vitest.mutation.config.ts": "vitest.mutation.config.ts",
		"test/mutation-seed.ts": "test/mutation-seed.ts",
		"test/test-scope.ts": "test/test-scope.ts",
		"test/test-scope-setup.ts": "test/test-scope-setup.ts",
		"tsconfig.base.json": "tsconfig.base.json",
		"tsconfig.mutation.json": "tsconfig.mutation.json",
		"packages/petri-net/package.json": "packages/petri-net/package.json",
	});
	// Untouched decoy `queue1.ts` has untested logic: if bracket escaping failed, Stryker would mutate it and fail.
	writeText(
		join(root, "packages", "petri-net", "src", "queue1.ts"),
		"export function untouchedDecoy(x: number): number {\n\treturn x > 0 ? x + 1 : 0;\n}\n",
	);
	writeText(join(root, "packages", "petri-net", "src", "index.ts"), 'export { untouchedDecoy } from "./queue1.ts";\n');
	writeText(
		join(root, "packages", "petri-net", "test", "queue.test.ts"),
		'import { expect, test } from "vitest";\nimport { bump } from "../src/queue[1].ts";\ntest("bump", () => {\n\texpect(bump(2)).toBe(3);\n});\n',
	);
	writeText(
		join(root, "packages", "petri-net", "src", "queue[1].ts"),
		"export function bump(x: number): number {\n\treturn x + 1;\n}\n",
	);
	writeText(join(root, "packages", "petri-net", "src", "types-only.ts"), "export type TokenLabel = string;\n");
	commitBaseline(root);
	const baseSha = gitIn(root, "rev-parse", "HEAD").trim();

	// Modify `queue[1].ts` and `types-only.ts` in commit 2 (leaving `queue1.ts` untouched).
	writeText(
		join(root, "packages", "petri-net", "src", "queue[1].ts"),
		"export function bump(x: number): number {\n\treturn x + 2 - 1;\n}\n",
	);
	writeText(
		join(root, "packages", "petri-net", "src", "types-only.ts"),
		"export type TokenLabel = string | number;\n",
	);
	const headSha = commitAll(root, "change queue[1] and types-only");

	// Seed pre-existing incremental & full reports plus stale corrupt changed reports.
	const incrementalBytes = Buffer.from('{"sentinel":"keep-incremental"}\n');
	const fullHtmlBytes = Buffer.from("<html><body>keep-full-html</body></html>\n");
	const fullJsonBytes = Buffer.from('{"sentinel":"keep-full-json"}\n');
	const reportDir = join(root, "reports", "mutation");
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(join(reportDir, "stryker-incremental.json"), incrementalBytes);
	writeFileSync(join(reportDir, "mutation.html"), fullHtmlBytes);
	writeFileSync(join(reportDir, "mutation.json"), fullJsonBytes);
	writeFileSync(join(reportDir, "changed.html"), "stale-corrupt");
	writeFileSync(join(reportDir, "changed.json"), "stale-corrupt");

	const run = await runScript("scripts/mutate-changed.ts", [baseSha, headSha], root, {
		GIT_DIR: "/nonexistent/polluted-git-dir",
		GIT_WORK_TREE: "/nonexistent/polluted-work-tree",
	});
	expect(run.exitCode, run.stdout + run.stderr).toBe(0);
	expect(run.stdout).toContain("packages/petri-net/src/queue[[]1[]].ts");
	expect(run.stdout).toContain("packages/petri-net/src/types-only.ts");
	expect(run.stdout).toContain("Mutation report valid:");

	const changedReport = readJson(join(reportDir, "changed.json"), mutationReport);
	expect(Object.keys(changedReport.files)).toStrictEqual(["packages/petri-net/src/queue[1].ts"]);
	expect(changedReport.config?.incremental).toBe(false);
	expect(changedReport.config?.vitest?.related).toBe(false);
	expect(changedReport.config?.allowEmpty).toBe(false);
	expect(readFileSync(join(reportDir, "changed.html"), "utf8").trimEnd().toLowerCase().endsWith("</html>")).toBe(true);

	// Pre-existing incremental and full reports must remain byte-identical.
	expect(readFileSync(join(reportDir, "stryker-incremental.json"))).toStrictEqual(incrementalBytes);
	expect(readFileSync(join(reportDir, "mutation.html"))).toStrictEqual(fullHtmlBytes);
	expect(readFileSync(join(reportDir, "mutation.json"))).toStrictEqual(fullJsonBytes);
});
