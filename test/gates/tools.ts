import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { parseJson } from "../../scripts/json.ts";

export const repoRoot = join(import.meta.dirname, "..", "..");

/** Built-in pnpm commands that `pnpm <name>` intercepts instead of running a package.json script. */
export const pnpmBuiltins: ReadonlySet<string> = new Set([
	"ci",
	"install",
	"add",
	"remove",
	"update",
	"audit",
	"publish",
	"pack",
	"exec",
	"dlx",
]);

export type ToolRun = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

/** Runs a tool from the repository's node_modules and returns its exit code and output. It never throws on exit code. */
export function runTool(tool: string, args: readonly string[], cwd: string): Promise<ToolRun> {
	return runFile(join(repoRoot, "node_modules", ".bin", tool), args, cwd);
}

/** Runs a repository script (`scripts/x.ts`) with Node from `cwd`. It never throws on exit code. */
export function runScript(
	script: string,
	args: readonly string[],
	cwd: string,
	extraEnv?: Readonly<Record<string, string | undefined>>,
): Promise<ToolRun> {
	return runFile(process.execPath, [join(repoRoot, script), ...args], cwd, extraEnv);
}

/** Env for a child process; strips repo-scoped git and Fallow base variables when running in a sandbox. */
export function childEnv(cwd: string): NodeJS.ProcessEnv {
	if (cwd === repoRoot) {
		return process.env;
	}
	const filtered = Object.entries(process.env).filter(
		([key]) => key !== "FALLOW_AUDIT_BASE" && !key.startsWith("GIT_"),
	);
	return {
		...Object.fromEntries(filtered),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
}

function mergeEnv(base: NodeJS.ProcessEnv, extraEnv?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
	if (extraEnv === undefined) {
		return base;
	}
	const kept = Object.entries(base).filter(([key]) => !Object.hasOwn(extraEnv, key));
	const added = Object.entries(extraEnv).filter((entry): entry is [string, string] => entry[1] !== undefined);
	return Object.fromEntries([...kept, ...added]);
}

function runFile(
	file: string,
	args: readonly string[],
	cwd: string,
	extraEnv?: Readonly<Record<string, string | undefined>>,
): Promise<ToolRun> {
	return new Promise((resolve) => {
		execFile(
			file,
			args,
			{ cwd, env: mergeEnv(childEnv(cwd), extraEnv), maxBuffer: 32 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
				resolve({ exitCode, stdout, stderr });
			},
		);
	});
}

/** The rule names listed on a fixture's first line: `// expect: a b c`. */
export function expectedRules(path: string): ReadonlySet<string> {
	const firstLine = readFileSync(path, "utf8").split("\n")[0] ?? "";
	const listed = firstLine.replace(/^\/\/ expect:/, "").trim();
	return new Set(listed === "" ? [] : listed.split(/\s+/));
}

/**
 * Copies real repository files and fixture files into a new temporary folder, so a tool that skips
 * `fixtures/` sees the planted defect at a path its real config covers. `files` maps target path to source path.
 * Symlinks are copied as they are, so a package's `node_modules/@petrus/*` link stays inside the sandbox.
 */
export function sandbox(files: Readonly<Record<string, string>>): string {
	const root = mkdtempSync(join(tmpdir(), "petrus-gate-"));
	symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
	plant(root, files);
	return root;
}

/** Copies repository files into an existing sandbox. `files` maps target path to source path. */
export function plant(root: string, files: Readonly<Record<string, string>>): void {
	for (const [target, source] of Object.entries(files)) {
		cpSync(join(repoRoot, source), join(root, target), { recursive: true, verbatimSymlinks: true });
	}
}

/**
 * Makes the sandbox a git repository on `main` with one commit of its current files, so a tool that
 * compares changes with a base (`fallow audit`) sees later planted files as the change. User hooks and signing are off.
 */
export function commitBaseline(root: string): void {
	const git = (...args: readonly string[]): void => {
		execFileSync("git", args, { cwd: root, env: childEnv(root), stdio: "ignore" });
	};
	git("init", "--quiet", "--initial-branch=main");
	git("add", "--all");
	git(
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
		"--message=baseline",
	);
}

/** Reads a JSON file and checks its shape. Parsed input is untrusted until a schema accepts it. */
export function readJson<TShape extends Schema>(path: string, schema: TShape): Static<TShape> {
	return parseJson(readFileSync(path, "utf8"), schema);
}
