import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readdirSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, delimiter as defaultPathDelimiter, dirname, isAbsolute } from "node:path";

const PLUGIN_PREFIX = "petrus-";
const EXTERNAL_SUBCOMMAND_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const MAX_ANCESTOR_SEARCH_DEPTH = 3;

/** Canonical set of built-in `petrus` subcommands that always take precedence over external plugins. */
export const BUILTIN_CLI_COMMANDS: ReadonlySet<string> = new Set([
	"help",
	"check",
	"play",
	"run",
	"daemon",
	"ps",
	"deploy",
	"start",
	"emit",
	"decide",
	"inspect",
	"abort",
	"resolve",
	"ui",
	"doctor",
]);

/** A discovered external `petrus-<name>` executable plugin (POSIX executable contract). */
export type DiscoveredExternalPlugin = {
	readonly name: string;
	readonly executablePath: string;
};

/** Injected filesystem seams for deterministic POSIX external plugin (`petrus-*`) discovery. */
export type ExternalPluginDiscovery = {
	readonly searchDirs: readonly string[];
	readonly isExecutableFile: (filePath: string) => boolean;
	readonly listDir: (dirPath: string) => readonly string[];
};

/** Options passed to an external plugin command runner. */
export type ExternalCommandOptions = {
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
};

/** Result of executing an external `petrus-<cmd>` binary with inherited stdio. */
export type ExternalCommandResult = {
	readonly exitCode: number;
	readonly stderr: string;
};

/** Seam that spawns a resolved `petrus-<cmd>` executable without writing to stdout itself. */
export type ExternalCommandRunner = (
	executablePath: string,
	args: readonly string[],
	options: ExternalCommandOptions,
) => Promise<ExternalCommandResult>;

/** Signal listener registration seam (defaults to `process`) for deterministic signal-forwarding tests. */
export type SignalSource = {
	readonly on: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
	readonly off: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
};

/**
 * Options for creating the default Node.js external plugin discovery seam.
 * Targets POSIX executable `petrus-<cmd>` files (Windows `.exe`/`.cmd`/`.bat` shims are out of scope).
 */
export type NodePluginDiscoveryOptions = {
	readonly pathEnv?: string;
	readonly extraDirs?: readonly string[];
	readonly entryPaths?: readonly (string | undefined)[];
	readonly cwd?: string;
	readonly delimiter?: string;
};

/** Returns whether `command` is a safe external subcommand token (`/^[a-z0-9][a-z0-9-]*$/`). */
export function isValidExternalSubcommand(command: string): boolean {
	return EXTERNAL_SUBCOMMAND_PATTERN.test(command);
}

function isExternalCandidate(command: string): boolean {
	return isValidExternalSubcommand(command) && !BUILTIN_CLI_COMMANDS.has(command);
}

function stripTrailingSlashes(pathValue: string): string {
	let end = pathValue.length;
	while (end > 1 && pathValue[end - 1] === "/") {
		end -= 1;
	}
	return pathValue.slice(0, end);
}

function stripLeadingDotSlash(pathValue: string): string {
	let rest = pathValue;
	while (rest.startsWith("./")) {
		rest = rest.slice(2).replace(/^\/+/, "");
	}
	return rest;
}

/** Concatenates POSIX path segments without lexically collapsing `..` before OS symlink resolution. */
function joinRaw(base: string, segment: string): string {
	const cleanBase = stripTrailingSlashes(base);
	return cleanBase === "/" ? `/${segment}` : `${cleanBase}/${segment}`;
}

function isCurrentDirToken(value: string): boolean {
	return value === "" || value === ".";
}

function anchorRelativeDir(dir: string, cwd: string | undefined): string {
	const clean = stripTrailingSlashes(stripLeadingDotSlash(dir));
	if (cwd === undefined) {
		return isCurrentDirToken(clean) ? "." : clean;
	}
	return isCurrentDirToken(clean) ? stripTrailingSlashes(cwd) : joinRaw(cwd, clean);
}

function normalizeSearchDir(dir: string, cwd: string | undefined): string {
	return isAbsolute(dir) ? stripTrailingSlashes(dir) : anchorRelativeDir(dir, cwd);
}

function dedupeDirs(dirs: readonly string[], cwd?: string): readonly string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const dir of dirs) {
		if (dir === "") {
			continue;
		}
		const normalized = normalizeSearchDir(dir, cwd);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
}

/**
 * Collects deduplicated plugin search directories from `PATH` followed by any fallback `extraDirs`,
 * preserving POSIX symlink-before-`..` semantics (no lexical `..` collapse).
 */
export function collectPluginSearchDirs(
	pathEnv: string | undefined,
	extraDirs: readonly string[] = [],
	cwd?: string,
	delimiter: string = defaultPathDelimiter,
): readonly string[] {
	const fromPath = pathEnv === undefined ? [] : pathEnv.split(delimiter);
	return dedupeDirs([...fromPath, ...extraDirs], cwd);
}

function appendAncestorBinDirs(binDir: string, out: string[]): void {
	out.push(binDir);
	let current = binDir;
	for (let depth = 0; depth < MAX_ANCESTOR_SEARCH_DEPTH; depth += 1) {
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
		out.push(basename(current) === "node_modules" ? joinRaw(current, ".bin") : joinRaw(current, "node_modules/.bin"));
	}
}

/** Derives sibling bin and workspace `node_modules/.bin` directories relative to `petrus` entrypoint paths. */
export function deriveSiblingPluginDirs(entryPaths: readonly (string | undefined)[], cwd?: string): readonly string[] {
	const dirs: string[] = [];
	for (const entryPath of entryPaths) {
		if (entryPath !== undefined && entryPath !== "") {
			appendAncestorBinDirs(dirname(normalizeSearchDir(entryPath, cwd)), dirs);
		}
	}
	return dedupeDirs(dirs);
}

/**
 * Resolves a validated non-builtin external subcommand to the first executable POSIX `petrus-<cmd>` file,
 * or `undefined`. Preserves symlink-before-`..` paths without lexical collapse.
 */
export function resolveExternalSubcommand(command: string, discovery: ExternalPluginDiscovery): string | undefined {
	if (!isExternalCandidate(command)) {
		return undefined;
	}
	const binaryName = `${PLUGIN_PREFIX}${command}`;
	for (const dir of dedupeDirs(discovery.searchDirs)) {
		const candidate = joinRaw(dir, binaryName);
		if (discovery.isExecutableFile(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function extractPluginName(entry: string): string | undefined {
	if (!entry.startsWith(PLUGIN_PREFIX)) {
		return undefined;
	}
	const name = entry.slice(PLUGIN_PREFIX.length);
	return isExternalCandidate(name) ? name : undefined;
}

function recordPluginEntry(
	dir: string,
	entry: string,
	discovery: ExternalPluginDiscovery,
	seen: Map<string, string>,
): void {
	const name = extractPluginName(entry);
	if (name === undefined || seen.has(name)) {
		return;
	}
	const candidate = joinRaw(dir, entry);
	if (discovery.isExecutableFile(candidate)) {
		seen.set(name, candidate);
	}
}

function collectPluginsInDir(dir: string, discovery: ExternalPluginDiscovery, seen: Map<string, string>): void {
	for (const entry of discovery.listDir(dir)) {
		recordPluginEntry(dir, entry, discovery, seen);
	}
}

/** Discovers all executable POSIX `petrus-*` external plugins across `searchDirs`, deduplicated and sorted by name. */
export function discoverExternalPlugins(discovery: ExternalPluginDiscovery): readonly DiscoveredExternalPlugin[] {
	const seen = new Map<string, string>();
	for (const dir of dedupeDirs(discovery.searchDirs)) {
		collectPluginsInDir(dir, discovery, seen);
	}
	return [...seen.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, executablePath]) => ({ name, executablePath }));
}

/** Returns whether `filePath` is an existing regular file (following symlinks) with POSIX execute permission. */
export function nodeIsExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) {
			return false;
		}
		accessSync(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Lists entry names inside `dirPath`, returning an empty list when unreadable or absent. */
export function nodeListDir(dirPath: string): readonly string[] {
	try {
		return readdirSync(dirPath);
	} catch {
		return [];
	}
}

function tryRealpath(dirPath: string): string {
	try {
		// Use OS `realpath(3)` so POSIX symlink-before-`..` segments resolve via the kernel, not lexically.
		return realpathSync.native(dirPath);
	} catch {
		return dirPath;
	}
}

/** Builds the default Node.js `ExternalPluginDiscovery` combining `PATH` with sibling/workspace bin dirs. */
export function createNodePluginDiscovery(options: NodePluginDiscoveryOptions = {}): ExternalPluginDiscovery {
	const siblingDirs = options.entryPaths !== undefined ? deriveSiblingPluginDirs(options.entryPaths, options.cwd) : [];
	const anchored = collectPluginSearchDirs(
		options.pathEnv,
		[...siblingDirs, ...(options.extraDirs ?? [])],
		options.cwd,
		options.delimiter,
	);
	const searchDirs = dedupeDirs(anchored.map(tryRealpath));
	return {
		searchDirs,
		isExecutableFile: nodeIsExecutableFile,
		listDir: nodeListDir,
	};
}

/** Maps a POSIX termination signal to the standard `128 + signalNumber` shell exit code. */
export function exitCodeForSignal(signal: NodeJS.Signals): number {
	const signals: Readonly<Record<string, number>> = osConstants.signals;
	const code = Object.hasOwn(signals, signal) ? signals[signal] : undefined;
	return code !== undefined ? 128 + code : 128;
}

function isChildRunning(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null && child.pid !== undefined;
}

function tryKillProcessGroup(pid: number, signal: "SIGINT" | "SIGTERM"): boolean {
	if (process.platform === "win32") {
		return false;
	}
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

function tryKillDirect(child: ChildProcess, signal: "SIGINT" | "SIGTERM"): void {
	try {
		child.kill(signal);
	} catch {
		// Child exited concurrently before signal delivery.
	}
}

function forwardSignalToChild(child: ChildProcess, signal: "SIGINT" | "SIGTERM"): void {
	const pid = child.pid;
	if (!isChildRunning(child) || pid === undefined) {
		return;
	}
	if (!tryKillProcessGroup(pid, signal)) {
		tryKillDirect(child, signal);
	}
}

function resolveChildExit(code: number | null, signal: NodeJS.Signals | null): ExternalCommandResult {
	if (code !== null) {
		return { exitCode: code, stderr: "" };
	}
	return { exitCode: signal !== null ? exitCodeForSignal(signal) : 1, stderr: "" };
}

function attachChildLifecycle(
	child: ChildProcess,
	executablePath: string,
	signalSource: SignalSource,
): Promise<ExternalCommandResult> {
	return new Promise((resolveRun) => {
		let settled = false;
		const onSigint = (): void => {
			forwardSignalToChild(child, "SIGINT");
		};
		const onSigterm = (): void => {
			forwardSignalToChild(child, "SIGTERM");
		};
		const finish = (result: ExternalCommandResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			signalSource.off("SIGINT", onSigint);
			signalSource.off("SIGTERM", onSigterm);
			resolveRun(result);
		};
		signalSource.on("SIGINT", onSigint);
		signalSource.on("SIGTERM", onSigterm);
		child.once("error", (error) => {
			finish({ exitCode: 1, stderr: `failed to execute ${executablePath}: ${error.message}\n` });
		});
		child.once("exit", (code, signal) => {
			finish(resolveChildExit(code, signal));
		});
	});
}

/**
 * Spawns a resolved POSIX `petrus-<cmd>` executable in its own process group (`detached: true` on POSIX,
 * without `unref()`) with `stdio: "inherit"`, forwarding `SIGINT`/`SIGTERM` once to the child's process group
 * and cleaning up signal listeners on exit. Never writes to stdout.
 */
export function spawnExternalCommand(
	executablePath: string,
	args: readonly string[],
	options: ExternalCommandOptions,
	signalSource: SignalSource = process,
): Promise<ExternalCommandResult> {
	try {
		const child = spawn(executablePath, [...args], {
			cwd: options.cwd,
			...(options.env !== undefined ? { env: options.env } : {}),
			detached: process.platform !== "win32",
			stdio: "inherit",
		});
		return attachChildLifecycle(child, executablePath, signalSource);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return Promise.resolve({ exitCode: 1, stderr: `failed to execute ${executablePath}: ${message}\n` });
	}
}
