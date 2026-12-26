import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import { parseJson } from "../../scripts/json.ts";
import { commitBaseline, plant, repoRoot, runTool, sandbox } from "./tools.ts";

const complexityFinding = obj(
	{
		path: str(),
		name: str(),
		cyclomatic: num(),
		crap: opt(num()),
		coverage_source: opt(str()),
		exceeded: str(),
	},
	{ open: true },
);
const cloneGroup = obj(
	{
		line_count: num(),
		instances: arr(obj({ file: str() }, { open: true })),
	},
	{ open: true },
);
const auditReport = obj(
	{
		verdict: str(),
		complexity: opt(obj({ findings: arr(complexityFinding) }, { open: true })),
		duplication: opt(obj({ clone_groups: arr(cloneGroup) }, { open: true })),
	},
	{ open: true },
);
const healthReport = obj({ findings: arr(complexityFinding) }, { open: true });
const dupesReport = obj({ clone_groups: arr(cloneGroup) }, { open: true });

/** The real config and the real packages, committed, so the planted file is the only change `fallow audit` sees. */
function committedPackages(): string {
	const root = sandbox({
		".fallowrc.json": ".fallowrc.json",
		".gitignore": ".gitignore",
		"tsconfig.base.json": "tsconfig.base.json",
		"vitest.config.ts": "vitest.config.ts",
		"test/test-scope.ts": "test/test-scope.ts",
		"test/test-scope-setup.ts": "test/test-scope-setup.ts",
		"packages/petri-net": "packages/petri-net",
		"packages/runtime/src": "packages/runtime/src",
	});
	commitBaseline(root);
	return root;
}

describe("Fallow audit gate for CRAP and duplication on changed code", () => {
	test.concurrent("fails on an uncovered function with cyclomatic complexity 3 (CRAP 12), which the lint limit of 5 allows", async () => {
		const root = committedPackages();
		plant(root, {
			"packages/petri-net/src/retry-delay.ts": "fixtures/crap/retry-delay.ts",
			// The same function in the browser proof script must stay outside the measured-code gate.
			"examples/classics/verify-viewer.ts": "fixtures/crap/retry-delay.ts",
		});
		await runTool("vitest", ["run", "--coverage", "--no-cache"], root);
		const run = await runTool("fallow", ["audit", "--format", "json", "--quiet"], root);
		const report = parseJson(run.stdout, auditReport);
		expect(run.exitCode).toBe(1);
		expect(report.verdict).toBe("fail");
		// Fallow adds fields of its own to a finding, such as its advice. The gate checks these.
		const findings = report.complexity?.findings.map(
			({ path, name, cyclomatic, crap, coverage_source: coverageSource, exceeded }) => ({
				path,
				name,
				cyclomatic,
				crap,
				coverage_source: coverageSource,
				exceeded,
			}),
		);
		expect(findings).toStrictEqual([
			{
				path: "packages/petri-net/src/retry-delay.ts",
				name: "retryDelay",
				cyclomatic: 3,
				crap: 12,
				coverage_source: "istanbul",
				exceeded: "crap",
			},
		]);
	});

	test.concurrent("reports a 30-line block copied between two packages as one clone group, and fails", async () => {
		const root = committedPackages();
		plant(root, {
			"packages/hamsterdan/src/summary.ts": "fixtures/dupes/summary.ts",
			"packages/hamsterdan-github/src/summary.ts": "fixtures/dupes/summary.ts",
		});
		const run = await runTool("fallow", ["audit", "--only", "dupes", "--format", "json", "--quiet"], root);
		const report = parseJson(run.stdout, auditReport);
		expect(run.exitCode).toBe(1);
		expect(report.verdict).toBe("fail");
		expect(
			report.duplication?.clone_groups.map((group) => ({
				lines: group.line_count,
				files: group.instances.map((instance) => instance.file).sort(),
			})),
		).toStrictEqual([
			{
				lines: 30,
				files: ["packages/hamsterdan-github/src/summary.ts", "packages/hamsterdan/src/summary.ts"],
			},
		]);
	});
});

/** Reuses fresh coverage from `pnpm verify` (`PETRUS_COVERAGE_FILE`), or measures it on a standalone run. */
async function withRepoCoverageFile<TResult>(run: (coverageFile: string) => Promise<TResult>): Promise<TResult> {
	const provided = process.env.PETRUS_COVERAGE_FILE;
	if (provided !== undefined) {
		if (!existsSync(provided) || !statSync(provided).isFile()) {
			throw new Error(`PETRUS_COVERAGE_FILE does not point to an existing file: ${provided}`);
		}
		return run(provided);
	}
	const reports = mkdtempSync(join(tmpdir(), "petrus-coverage-"));
	try {
		const coverage = await runTool(
			"vitest",
			["run", "--coverage", "--no-cache", `--coverage.reportsDirectory=${reports}`],
			repoRoot,
		);
		expect(coverage.exitCode).toBe(0);
		return await run(join(reports, "coverage-final.json"));
	} finally {
		rmSync(reports, { recursive: true, force: true });
	}
}

test("the real code has no function at CRAP 10 or above and no clone group", async () => {
	await withRepoCoverageFile(async (coverageFile) => {
		const health = await runTool(
			"fallow",
			["health", "--complexity", "--coverage", coverageFile, "--format", "json", "--quiet"],
			repoRoot,
		);
		const dupes = await runTool("fallow", ["dupes", "--format", "json", "--quiet"], repoRoot);
		expect({
			exitCode: health.exitCode,
			findings: parseJson(health.stdout, healthReport).findings,
		}).toStrictEqual({
			exitCode: 0,
			findings: [],
		});
		expect({ exitCode: dupes.exitCode, groups: parseJson(dupes.stdout, dupesReport).clone_groups }).toStrictEqual({
			exitCode: 0,
			groups: [],
		});
	});
});
