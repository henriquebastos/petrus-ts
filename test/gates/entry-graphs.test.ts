import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { repoRoot, runScript, sandbox } from "./tools.ts";

const script = "scripts/check-entry-graphs.ts";

test.concurrent("the entry-graph budget holds for the real package roots", async () => {
	const run = await runScript(script, [], repoRoot);
	expect(run.stderr).toBe("");
	expect(run.exitCode).toBe(0);
});

test.concurrent("an `export *` of a node:sqlite module in the petri-net root breaks the petri-net and runtime budgets", async () => {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
		"packages/petri-net/src/storage.ts": "fixtures/entry-graphs/storage.ts",
	});
	appendFileSync(
		join(root, "packages/petri-net/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/entry-graphs/petri-net-index-tail.ts")),
	);
	const run = await runScript(script, [], root);
	expect(run.exitCode).toBe(1);
	expect(run.stderr).toContain("packages/petri-net/src/index.ts reaches 18 files, budget 17");
	expect(run.stderr).toContain("packages/net-analysis/src/index.ts reaches 28 files, budget 27");
	expect(run.stderr).toContain("packages/net-text/src/index.ts reaches 32 files, budget 31");
	expect(run.stderr).toContain("packages/net-play/src/index.ts reaches 38 files, budget 37");
	expect(run.stderr).toContain("packages/net-check/src/index.ts reaches 53 files, budget 52");
	expect(run.stderr).toContain("packages/runtime/src/index.ts reaches 28 files, budget 27");
	expect(run.stderr).toContain("packages/drivers/src/index.ts reaches 40 files, budget 39");
	expect(run.stderr).toContain("packages/net-view-model/src/index.ts reaches 25 files, budget 24");
	expect(run.stderr).toContain("packages/runtime-replay/src/index.ts reaches 28 files, budget 27");
	expect(run.stderr).toContain("packages/net-viewer-react/src/index.ts reaches 39 files, budget 38");
	expect(run.stderr).toContain("packages/host/src/index.ts reaches 110 files, budget 109");
	expect(run.stderr).toContain("packages/antigravity/src/index.ts reaches 133 files, budget 132");
	expect(run.stderr).toContain("packages/petri-net/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/net-analysis/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/net-text/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/net-play/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/net-check/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/runtime/src/index.ts must not reach /^node:/:\n    node:sqlite");
	expect(run.stderr).toContain("packages/drivers/src/index.ts must not reach /^node:/:\n    node:sqlite");
});

test.concurrent("an `export *` of a view package from the drivers root fails the drivers view-layer prohibition", async () => {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
	});
	appendFileSync(
		join(root, "packages/drivers/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/entry-graphs/drivers-view-tail.ts")),
	);
	const run = await runScript(script, [], root);
	expect(run.exitCode).toBe(1);
	expect(run.stderr).toContain("packages/drivers/src/index.ts reaches 46 files, budget 39:");
	expect(run.stderr).toContain(
		[
			"packages/drivers/src/index.ts must not reach /^packages\\/(net-view-model|net-layout|runtime-replay|net-viewer-react)\\//:",
			"    packages/net-view-model/src/index.ts",
			"    packages/net-view-model/src/live.ts",
			"    packages/net-view-model/src/marking-change.ts",
			"    packages/net-view-model/src/model.ts",
			"    packages/net-view-model/src/projection.ts",
			"    packages/net-view-model/src/recording.ts",
			"    packages/net-view-model/src/test-evidence.ts",
		].join("\n"),
	);
});

test.concurrent("an `export *` of @petrus/net-text from the drivers root fails the drivers net-text prohibition", async () => {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
	});
	appendFileSync(
		join(root, "packages/drivers/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/entry-graphs/drivers-net-text-tail.ts")),
	);
	const run = await runScript(script, [], root);
	expect(run.exitCode).toBe(1);
	expect(run.stderr).toContain("packages/drivers/src/index.ts reaches 53 files, budget 39:");
	expect(run.stderr).toContain(
		[
			"packages/drivers/src/index.ts must not reach /^packages\\/net-text\\//:",
			"    packages/net-text/src/cel.ts",
			"    packages/net-text/src/colours.ts",
			"    packages/net-text/src/diagnostic.ts",
			"    packages/net-text/src/expressions.ts",
			"    packages/net-text/src/fusion.ts",
			"    packages/net-text/src/handlers.ts",
			"    packages/net-text/src/index.ts",
			"    packages/net-text/src/lexer.ts",
			"    packages/net-text/src/lower.ts",
			"    packages/net-text/src/parse.ts",
			"    packages/net-text/src/print.ts",
			"    packages/net-text/src/read.ts",
			"    packages/net-text/src/reader.ts",
			"    packages/net-text/src/token-text.ts",
		].join("\n"),
	);
});

test.concurrent("an `export` of node:fs from the drivers root fails the node-builtin prohibition even when depcruise strips node:", async () => {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
	});
	appendFileSync(
		join(root, "packages/drivers/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/entry-graphs/drivers-node-fs-tail.ts")),
	);
	const run = await runScript(script, [], root);
	expect(run.exitCode).toBe(1);
	expect(run.stderr).toContain("packages/drivers/src/index.ts must not reach /^node:/:\n    node:fs");
});

test.concurrent("an `export` of @petrus/net-viewer-react from the host root fails the host browser-layer prohibition", async () => {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
	});
	appendFileSync(
		join(root, "packages/host/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/entry-graphs/host-viewer-tail.ts")),
	);
	const run = await runScript(script, [], root);
	expect(run.exitCode).toBe(1);
	expect(run.stderr).toContain(
		"packages/host/src/index.ts must not reach /^packages\\/(net-layout|net-viewer-react)\\//:",
	);
	expect(run.stderr).toContain("packages/net-viewer-react/src/index.ts");
});
