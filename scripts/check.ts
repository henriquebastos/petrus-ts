/**
 * Runs the repository's static quality checks in parallel, printing each step's elapsed time and buffered output
 * when it finishes. Locally, Biome and ESLint check only files changed against `origin/main` (including uncommitted
 * and untracked files); `--all` or `CI` runs them across the whole repository.
 * Usage: node scripts/check.ts [--all]
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const binDir = join(import.meta.dirname, "..", "node_modules", ".bin");
const cacheDir = join(root, "node_modules", ".cache", "check");
const maxChanged = 500;
const maxEslintChanged = 200;

const tsconfigs = [
	"packages/petri-net/tsconfig.json",
	"packages/net-analysis/tsconfig.json",
	"packages/net-text/tsconfig.json",
	"packages/net-play/tsconfig.json",
	"packages/net-check/tsconfig.json",
	"packages/runtime/tsconfig.json",
	"packages/drivers/tsconfig.json",
	"packages/net-view-model/tsconfig.json",
	"packages/net-layout/tsconfig.json",
	"packages/runtime-replay/tsconfig.json",
	"packages/net-viewer-react/tsconfig.json",
	"packages/host/tsconfig.json",
	"packages/antigravity/tsconfig.json",
	"examples/comment-replies/tsconfig.json",
	"examples/classics/tsconfig.json",
	"examples/pr-review/tsconfig.json",
	"examples/markdown-chat/tsconfig.json",
	"examples/pr-readiness/tsconfig.json",
	"tsconfig.json",
] as const;

const eslintConfigTrigger = /^(eslint\.config\.js|tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml)$/;
const eslintTarget = /\.(ts|tsx|js|cjs|mjs)$/;
const eslintIgnored =
	/^(fixtures\/|coverage\/|reports\/|\.stryker-tmp\/|(?:packages|examples)\/[^/]+\/(?:viewer\/)?dist\/)/;

type Step = { readonly name: string; readonly command: string; readonly args: readonly string[] };
type StepResult = { readonly name: string; readonly code: number; readonly seconds: number; readonly output: string };

function bin(name: string): string {
	return join(binDir, name);
}

function gitLines(args: readonly string[]): readonly string[] | undefined {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	return result.status === 0 ? result.stdout.split("\n").filter((line) => line !== "") : undefined;
}

function diffAgainstBase(base: string): readonly string[] | undefined {
	const diff = gitLines(["diff", "--name-only", "--diff-filter=d", base]);
	const untracked = gitLines(["ls-files", "--others", "--exclude-standard"]);
	if (diff === undefined || untracked === undefined) {
		return undefined;
	}
	return [...new Set([...diff, ...untracked])];
}

/** Files changed against `origin/main` (working tree and untracked included), or undefined to check everything. */
function changedFiles(): readonly string[] | undefined {
	const base = gitLines(["merge-base", "origin/main", "HEAD"])?.[0];
	if (base === undefined) {
		return undefined;
	}
	const files = diffAgainstBase(base);
	return files !== undefined && files.length <= maxChanged ? files : undefined;
}

function biomeSteps(changed: readonly string[] | undefined): readonly Step[] {
	if (changed === undefined) {
		return [{ name: "biome", command: bin("biome"), args: ["format", "."] }];
	}
	if (changed.length === 0) {
		return [];
	}
	return [
		{
			name: "biome",
			command: bin("biome"),
			args: ["format", "--no-errors-on-unmatched", "--files-ignore-unknown=true", ...changed],
		},
	];
}

function needsFullEslint(changed: readonly string[] | undefined): boolean {
	return changed === undefined || changed.some((path) => eslintConfigTrigger.test(path));
}

function eslintSteps(changed: readonly string[] | undefined): readonly Step[] {
	if (needsFullEslint(changed)) {
		return [{ name: "eslint", command: bin("eslint"), args: ["."] }];
	}
	const targets = (changed ?? []).filter((path) => eslintTarget.test(path) && !eslintIgnored.test(path));
	if (targets.length === 0) {
		return [];
	}
	const args = targets.length > maxEslintChanged ? ["."] : targets;
	return [{ name: "eslint", command: bin("eslint"), args }];
}

function runCommand(step: Step): Promise<StepResult> {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = spawn(step.command, step.args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("close", (code) => {
			resolve({
				name: step.name,
				code: code ?? 1,
				seconds: (performance.now() - started) / 1000,
				output: Buffer.concat(chunks).toString("utf8").trimEnd(),
			});
		});
	});
}

function buildInfoFile(config: string): string {
	return join(cacheDir, `${config.replaceAll("/", "_")}.tsbuildinfo`);
}

async function runTypecheck(): Promise<StepResult> {
	mkdirSync(cacheDir, { recursive: true });
	const started = performance.now();
	const runs = await Promise.all(
		tsconfigs.map((config) =>
			runCommand({
				name: config,
				command: bin("tsc"),
				args: ["-p", config, "--incremental", "--tsBuildInfoFile", buildInfoFile(config)],
			}),
		),
	);
	const failed = runs.filter((run) => run.code !== 0);
	const output = failed.map((run) => `[${run.name}]\n${run.output}`).join("\n");
	return {
		name: "typecheck",
		code: failed.length === 0 ? 0 : 1,
		seconds: (performance.now() - started) / 1000,
		output,
	};
}

function printResult(result: StepResult): void {
	const status = result.code === 0 ? "" : `: exit ${String(result.code)}`;
	const body = result.output === "" ? "" : `\n${result.output}`;
	console.log(`-- ${result.name} (${result.seconds.toFixed(1)}s)${status}${body}`);
}

const fullScope = Boolean(process.env.CI) || process.argv.includes("--all");
const changed = fullScope ? undefined : changedFiles();
const steps: readonly Step[] = [
	...biomeSteps(changed),
	...eslintSteps(changed),
	{ name: "deps", command: process.execPath, args: ["scripts/check-entry-graphs.ts", "--with-rules"] },
	{ name: "api", command: process.execPath, args: ["scripts/check-api.ts"] },
	{ name: "knip", command: bin("knip"), args: [] },
	{ name: "markdownlint", command: bin("markdownlint-cli2"), args: [] },
	{ name: "docs", command: process.execPath, args: ["scripts/check-docs.ts"] },
];

const started = performance.now();
const tasks = [runTypecheck(), ...steps.map(runCommand)].map(async (task) => {
	const result = await task;
	printResult(result);
	return result;
});
const results = await Promise.all(tasks);
const failed = results.filter((result) => result.code !== 0);
const total = ((performance.now() - started) / 1000).toFixed(1);
if (failed.length > 0) {
	console.error(`check failed (${total}s): ${failed.map((result) => result.name).join(", ")}`);
	process.exitCode = 1;
} else {
	console.log(`check passed (${total}s)`);
}
