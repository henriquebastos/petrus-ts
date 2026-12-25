import { availableParallelism } from "node:os";
import { relative } from "node:path";
import { defineConfig } from "vitest/config";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

type RankedSpec = { readonly spec: TestSpecification; readonly duration: number | undefined; readonly size: number };

function compareRanked(left: RankedSpec, right: RankedSpec): number {
	if (left.duration !== undefined && right.duration !== undefined) {
		return right.duration - left.duration;
	}
	if (left.duration !== right.duration) {
		return left.duration === undefined ? -1 : 1;
	}
	return right.size - left.size;
}

/**
 * Schedules the longest test files first using Vitest's cached file durations (unknown/new files first, larger files
 * first), so slow integration files do not tail the run.
 */
class LongestFirst extends BaseSequencer {
	override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
		const { cache, config } = this.ctx;
		const ranked = files.map((spec): RankedSpec => {
			const key = `${spec.project.name}:${relative(config.root, spec.moduleId)}`;
			return {
				spec,
				duration: cache.getFileTestResults(key)?.duration,
				size: cache.getFileStats(key)?.size ?? 0,
			};
		});
		ranked.sort(compareRanked);
		return Promise.resolve(ranked.map(({ spec }) => spec));
	}
}

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.{ts,tsx}", "examples/*/test/**/*.test.{ts,tsx}"],
		// Tests inject typed fakes and never use `vi.mock`, so sharing workers avoids per-file module reload overhead.
		isolate: false,
		maxWorkers: Math.max(2, Math.round(availableParallelism() * 0.75)),
		testTimeout: 120_000,
		hookTimeout: 120_000,
		sequence: { sequencer: LongestFirst },
		restoreMocks: true,
		clearMocks: true,
		coverage: {
			provider: "istanbul",
			include: ["packages/*/src/**/*.{ts,tsx}", "examples/*/src/**/*.ts", "examples/*/viewer/**/*.{ts,tsx}"],
			// main.ts runs in a child process in its test, where coverage is not measured.
			// A *cli.ts composition root needs the user's gh login or a model key, so only a person runs it;
			// the modules it wires are tested with typed fakes.
			// The browser entry only mounts App; the UI tests exercise App and the viewer.
			exclude: ["examples/*/src/main.ts", "examples/*/src/*cli.ts", "examples/*/viewer/main.tsx"],
			reporter: ["text-summary", "json", "lcov"],
			// The global figure keeps the planted-defect gate simple; each glob holds its own files to the same bar,
			// so well-covered example code cannot hide a package below it.
			thresholds: {
				statements: 90,
				lines: 90,
				functions: 90,
				branches: 85,
				"packages/*/src/**": { statements: 90, lines: 90, functions: 90, branches: 85 },
				"examples/*/src/**": { statements: 90, lines: 90, functions: 90, branches: 85 },
				"examples/*/viewer/**": { statements: 90, lines: 90, functions: 90, branches: 85 },
			},
		},
	},
});
