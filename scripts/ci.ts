/**
 * The full verification suite run by GitHub Actions (`.github/workflows/ci.yml`) and locally via `pnpm ci`:
 * 1. Full parallel static checks (`scripts/check.ts --all`)
 * 2. Full unit and property tests with coverage (`vitest run --coverage`)
 * 3. Fallow CRAP and duplication audit reusing the coverage file written in step 2
 * 4. Gate tests (`vitest.gates.config.ts`) reusing the same coverage file
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const binDir = join(import.meta.dirname, "..", "node_modules", ".bin");
const compileCache = join(root, "node_modules", ".cache", "node-compile");
const coverageFile = join(root, "coverage", "coverage-final.json");

type Stage = {
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
};

function bin(name: string): string {
	return join(binDir, name);
}

function runStage(stage: Stage): boolean {
	const started = performance.now();
	console.log(`\n==> ${stage.name}`);
	const result = spawnSync(stage.command, stage.args, {
		cwd: root,
		stdio: "inherit",
		env: { ...process.env, ...stage.env },
	});
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	if (result.status !== 0) {
		console.error(`==> ${stage.name} failed (${seconds}s, exit ${String(result.status ?? 1)})`);
		return false;
	}
	console.log(`==> ${stage.name} passed (${seconds}s)`);
	return true;
}

mkdirSync(compileCache, { recursive: true });
const nodeEnv = { NODE_COMPILE_CACHE: compileCache };
const stages: readonly Stage[] = [
	{ name: "check:all", command: process.execPath, args: ["scripts/check.ts", "--all"] },
	{ name: "test", command: bin("vitest"), args: ["run", "--coverage"], env: nodeEnv },
	{ name: "fallow audit", command: bin("fallow"), args: ["audit"] },
	{
		name: "test:gates",
		command: bin("vitest"),
		args: ["run", "--config", "vitest.gates.config.ts"],
		env: { ...nodeEnv, PETRUS_COVERAGE_FILE: coverageFile },
	},
];

const started = performance.now();
const failed = stages.some((stage) => !runStage(stage));
const total = ((performance.now() - started) / 1000).toFixed(1);
if (failed) {
	console.error(`\nci failed (${total}s)`);
	process.exitCode = 1;
} else {
	console.log(`\nci passed (${total}s)`);
}
