/**
 * Runs the repository's static quality checks in parallel, printing each step's elapsed time and buffered output
 * when it finishes. Locally, Biome and ESLint check only files changed against `origin/main` (including uncommitted
 * and untracked files), and `docs` passes `--skip-ts` unless `.md` or `tsconfig*.json` files changed; `--all` or
 * `CI` runs everything across the whole repository. Type-aware ESLint rules across untouched callers of a changed
 * signature are checked by `pnpm check:all` and `pnpm verify`.
 * Usage: node scripts/check.ts [--all]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const binDir = join(import.meta.dirname, "..", "node_modules", ".bin");
const cacheDir = join(root, "node_modules", ".cache", "check");
const maxChanged = 500;
const maxEslintChanged = 200;

const biomeConfigTrigger = /^(biome\.json|\.gitignore)$/;
const eslintConfigTrigger = /(?:^|\/)(?:eslint\.config\.js|tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml)$/;
const docsTsTrigger = /(?:\.md$|(?:^|\/)tsconfig[^/]*\.json$)/;
const browserSmokeTrigger =
	/^(?:(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json|scripts\/check-browser-smoke\.ts)$|packages\/(?:petri-net|net-analysis|net-text|net-play|net-check|runtime|drivers|net-view-model|net-layout|runtime-replay|net-viewer-react)\/(?:src\/|package\.json$|tsconfig[^/]*\.json$))/;
const eslintTarget = /\.(ts|tsx|mts|js|cjs|mjs)$/;

type Step = { readonly name: string; readonly command: string; readonly args: readonly string[] };
type StepResult = { readonly name: string; readonly code: number; readonly seconds: number; readonly output: string };

/** Discovers every workspace `tsconfig.json` under `packages/` and `examples/`, plus the root `tsconfig.json`. */
export function discoverTsconfigs(repoRoot: string): readonly string[] {
	const workspaces = ["packages", "examples"].flatMap((folder) => {
		const dir = join(repoRoot, folder);
		if (!existsSync(dir)) {
			return [];
		}
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => `${folder}/${entry.name}/tsconfig.json`)
			.filter((path) => existsSync(join(repoRoot, path)))
			.sort();
	});
	return [...workspaces, "tsconfig.json"];
}

function defaultFileExists(path: string): boolean {
	return existsSync(join(root, path));
}

function needsFullBiome(changed: readonly string[] | undefined): boolean {
	return changed === undefined || changed.some((path) => biomeConfigTrigger.test(path));
}

/** Arguments for Biome format checking, or `undefined` when no existing file changed. */
export function biomeArgs(
	changed: readonly string[] | undefined,
	fileExists: (path: string) => boolean = defaultFileExists,
): readonly string[] | undefined {
	if (needsFullBiome(changed)) {
		return ["format", "."];
	}
	const existing = (changed ?? []).filter(fileExists);
	if (existing.length === 0) {
		return undefined;
	}
	return ["format", "--no-errors-on-unmatched", "--files-ignore-unknown=true", "--", ...existing];
}

function needsFullEslint(changed: readonly string[] | undefined): boolean {
	return changed === undefined || changed.some((path) => eslintConfigTrigger.test(path));
}

function existingEslintTargets(
	changed: readonly string[] | undefined,
	fileExists: (path: string) => boolean,
): readonly string[] {
	return (changed ?? []).filter((path) => eslintTarget.test(path) && fileExists(path));
}

/** Arguments for ESLint, or `undefined` when no existing lintable file changed. */
export function eslintArgs(
	changed: readonly string[] | undefined,
	fileExists: (path: string) => boolean = defaultFileExists,
): readonly string[] | undefined {
	if (needsFullEslint(changed)) {
		return ["."];
	}
	const targets = existingEslintTargets(changed, fileExists);
	if (targets.length === 0) {
		return undefined;
	}
	if (targets.length > maxEslintChanged) {
		return ["."];
	}
	return ["--no-warn-ignored", "--no-error-on-unmatched-pattern", "--", ...targets];
}

/** Arguments for `scripts/check-docs.ts`; compiles fenced TypeScript only when docs or tsconfigs change. */
export function docsArgs(changed: readonly string[] | undefined): readonly string[] {
	if (changed === undefined || changed.some((path) => docsTsTrigger.test(path))) {
		return ["scripts/check-docs.ts"];
	}
	return ["scripts/check-docs.ts", "--skip-ts"];
}

/** Arguments for `scripts/check-browser-smoke.ts`, or `undefined` when no browser-portable input changed. */
export function browserSmokeArgs(changed: readonly string[] | undefined): readonly string[] | undefined {
	if (changed === undefined || changed.some((path) => browserSmokeTrigger.test(path))) {
		return ["scripts/check-browser-smoke.ts"];
	}
	return undefined;
}

function bin(name: string): string {
	return join(binDir, name);
}

function gitOutput(args: readonly string[]): string | undefined {
	const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd: root, encoding: "utf8" });
	return result.status === 0 ? result.stdout : undefined;
}

function gitZPaths(args: readonly string[]): readonly string[] | undefined {
	const out = gitOutput(args);
	return out === undefined ? undefined : out.split("\0").filter((entry) => entry !== "");
}

function diffAgainstBase(base: string): readonly string[] | undefined {
	const diff = gitZPaths(["diff", "--name-only", "--no-renames", "-z", base]);
	const untracked = gitZPaths(["ls-files", "--others", "--exclude-standard", "-z"]);
	if (diff === undefined || untracked === undefined) {
		return undefined;
	}
	return [...new Set([...diff, ...untracked])];
}

function mergeBase(): string | undefined {
	const raw = gitOutput(["merge-base", "origin/main", "HEAD"]);
	const sha = raw?.trim();
	return sha !== undefined && sha !== "" ? sha : undefined;
}

/** Files changed against `origin/main` (including deletions, renames, and untracked), or undefined for full scope. */
function changedFiles(): readonly string[] | undefined {
	const base = mergeBase();
	if (base === undefined) {
		return undefined;
	}
	const files = diffAgainstBase(base);
	return files !== undefined && files.length <= maxChanged ? files : undefined;
}

function optionalStep(name: string, command: string, args: readonly string[] | undefined): Promise<StepResult> {
	if (args === undefined) {
		return Promise.resolve({ name, code: 0, seconds: 0, output: "skipped (0 changed files)" });
	}
	return runCommand({ name, command, args });
}

function closeReason(code: number | null, signal: NodeJS.Signals | null, output: string): string {
	if (code !== null) {
		return output;
	}
	const detail = `terminated by ${signal ?? "unknown signal"}`;
	return output === "" ? detail : `${output}\n${detail}`;
}

function runCommand(step: Step): Promise<StepResult> {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = spawn(step.command, step.args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", (error) => {
			resolve({ name: step.name, code: 1, seconds: (performance.now() - started) / 1000, output: error.message });
		});
		child.on("close", (code, signal) => {
			const text = Buffer.concat(chunks).toString("utf8").trimEnd();
			resolve({
				name: step.name,
				code: code ?? 1,
				seconds: (performance.now() - started) / 1000,
				output: closeReason(code, signal, text),
			});
		});
	});
}

function buildInfoFile(config: string): string {
	return join(cacheDir, `${config.replaceAll("/", "_")}.tsbuildinfo`);
}

async function runPool<TItem, TResult>(
	items: readonly TItem[],
	limit: number,
	worker: (item: TItem) => Promise<TResult>,
): Promise<readonly TResult[]> {
	const results = Array.from<TResult>({ length: items.length });
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const current = next;
			next += 1;
			const item = items[current];
			if (item !== undefined) {
				results[current] = await worker(item);
			}
		}
	});
	await Promise.all(runners);
	return results;
}

async function runTypecheck(): Promise<StepResult> {
	mkdirSync(cacheDir, { recursive: true });
	const started = performance.now();
	const tsconfigs = discoverTsconfigs(root);
	const limit = Math.max(2, Math.min(8, availableParallelism()));
	const runs = await runPool(tsconfigs, limit, (config) =>
		runCommand({
			name: config,
			command: bin("tsc"),
			args: ["-p", config, "--incremental", "--tsBuildInfoFile", buildInfoFile(config)],
		}),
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

function parseArgs(argv: readonly string[]): { readonly all: boolean } {
	const unknown = argv.filter((arg) => arg !== "--all");
	if (unknown.length > 0) {
		throw new Error(`Unknown option(s): ${unknown.join(", ")}`);
	}
	return { all: argv.includes("--all") };
}

const fixedSteps: readonly Step[] = [
	{ name: "deps", command: process.execPath, args: ["scripts/check-entry-graphs.ts", "--with-rules"] },
	{ name: "api", command: process.execPath, args: ["scripts/check-api.ts"] },
	{ name: "knip", command: bin("knip"), args: [] },
	{ name: "markdownlint", command: bin("markdownlint-cli2"), args: [] },
];

/** The static check names executed by `scripts/check.ts`. */
export const staticCheckNames: readonly string[] = [
	"typecheck",
	"biome",
	"eslint",
	...fixedSteps.map((step) => step.name),
	"browser-smoke",
	"docs",
];

if (import.meta.main) {
	const { all } = parseArgs(process.argv.slice(2));
	const fullScope = Boolean(process.env.CI) || all;
	const changed = fullScope ? undefined : changedFiles();

	const started = performance.now();
	const tasks = [
		runTypecheck(),
		optionalStep("biome", bin("biome"), biomeArgs(changed)),
		optionalStep("eslint", bin("eslint"), eslintArgs(changed)),
		...fixedSteps.map(runCommand),
		optionalStep("browser-smoke", process.execPath, browserSmokeArgs(changed)),
		runCommand({ name: "docs", command: process.execPath, args: docsArgs(changed) }),
	].map(async (task) => {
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
}
