import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

/**
 * Stryker runs the unit tests with this config, inside its sandbox copy of the repository.
 * The sandbox links each package's node_modules back to the real repository, so `@petrus/petri-net`
 * would load the unmutated source. The aliases point each mutated package at the sandbox copy, so the tests of a
 * higher layer see the mutants of a lower one: runtime tests see petri-net mutants, net-check tests see net-text ones.
 */
const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default mergeConfig(
	base,
	defineConfig({
		resolve: {
			alias: {
				"@petrus/petri-net": source("packages/petri-net/src/index.ts"),
				"@petrus/net-analysis": source("packages/net-analysis/src/index.ts"),
				"@petrus/net-text": source("packages/net-text/src/index.ts"),
				"@petrus/net-play": source("packages/net-play/src/index.ts"),
				"@petrus/net-check": source("packages/net-check/src/index.ts"),
				"@petrus/runtime": source("packages/runtime/src/index.ts"),
				"@petrus/drivers": source("packages/drivers/src/index.ts"),
				"@petrus/net-view-model": source("packages/net-view-model/src/index.ts"),
				"@petrus/net-layout": source("packages/net-layout/src/index.ts"),
				"@petrus/runtime-replay": source("packages/runtime-replay/src/index.ts"),
				"@petrus/net-viewer-react": source("packages/net-viewer-react/src/index.ts"),
				"@petrus/host": source("packages/host/src/index.ts"),
				"@petrus/antigravity": source("packages/antigravity/src/index.ts"),
			},
		},
		// Stryker mutates only packages, so only package tests may kill a mutant; the examples are not the proof.
		// Stryker's dry-run accumulates globalThis mutantCoverage per worker, so per-file isolation must stay on.
		test: {
			isolate: true,
			testTimeout: 5_000,
			hookTimeout: 10_000,
			setupFiles: ["test/mutation-seed.ts"],
			exclude: ["examples/**"],
		},
	}),
);
