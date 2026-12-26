import { join } from "node:path";
import { expect, test } from "vitest";
import { arr, map, num, obj, str } from "@earendil-works/pi-schema";
import { mutationInputsChanged } from "../../scripts/mutation-inputs.ts";
import { readJson, repoRoot, runTool, sandbox } from "./tools.ts";

const mutant = obj(
	{
		mutatorName: str(),
		replacement: str(),
		status: str(),
		location: obj({ start: obj({ line: num() }, { open: true }) }, { open: true }),
	},
	{ open: true },
);
const mutationReport = obj({ files: map(obj({ mutants: arr(mutant) }, { open: true })) }, { open: true });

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
