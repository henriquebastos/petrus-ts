/**
 * Diff-scoped Stryker mutation testing and report validation.
 * Usage:
 *   node scripts/mutate-changed.ts                      (working tree against origin/main, fallback main)
 *   node scripts/mutate-changed.ts <base>               (working tree against merge-base(<base>, HEAD), no fallback)
 *   node scripts/mutate-changed.ts <base> <head>        (strict commit range; requires clean HEAD === <head>)
 *   node scripts/mutate-changed.ts --validate-report <htmlPath> <jsonPath>
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { Static } from "@earendil-works/pi-schema";
import { arr, bool, map, num, obj, opt, str } from "@earendil-works/pi-schema";
import { Stryker } from "@stryker-mutator/core";
import { parseJson } from "./json.ts";
import { rootInputs } from "./mutation-inputs.ts";

/** Each core package in `stryker.config.json` and the transitive lower core packages its tests can cover. */
export const coreLowerDependencies: Readonly<Record<string, readonly string[]>> = {
	"petri-net": ["petri-net"],
	"net-analysis": ["net-analysis", "petri-net"],
	"net-text": ["net-text", "petri-net"],
	"net-play": ["net-play", "net-text", "petri-net"],
	"net-check": ["net-check", "net-analysis", "net-play", "net-text", "petri-net"],
	runtime: ["runtime", "petri-net"],
};

const changedHtmlPath = "reports/mutation/changed.html";
const changedJsonPath = "reports/mutation/changed.json";
const fullRunHint =
	"Run `pnpm periodic --force` followed by `node scripts/mutate-changed.ts --validate-report reports/mutation/mutation.html reports/mutation/mutation.json`.";

const allowedStatuses = new Set(["Killed", "Timeout", "CompileError", "Ignored"]);
const timeoutKilledPattern = /\b(?:Test|Hook) timed out\b/i;
const checkoutGlobPattern = /[*?[\]{}!+@()]/;
const widenPattern = /[{}!]/;
const escapeGlobPattern = /[[\]*?()+@]/g;
const commitShaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const coreSourcePattern = /^packages\/([^/]+)\/src\/[\s\S]*\.ts$/;
const packageTestPattern = /^packages\/([^/]+)\/test\//;
const packageConfigPattern = /^packages\/([^/]+)\/(?:package\.json|tsconfig[^/]*\.json)$/;

const allowedNodeModulesPattern = /^(?:(?:packages|examples|fixtures)\/[^/]+\/)?node_modules\/?$/;
const allowedGeneratedDirPattern =
	/^(?:(?:coverage|reports|\.stryker-tmp|\.fallow|\.amp\/portals|\.petrus)|examples\/[^/]+\/\.petrus|(?:examples\/classics\/viewer|examples\/markdown-chat\/viewer|packages\/antigravity)\/dist)\/$/;
const allowedDsStorePattern = /^(?:.+\/)?\.DS_Store$/;
const allowedViewerPublicFilePattern =
	/^examples\/classics\/viewer\/public\/(?:run\.json|dining\.json|pr-[^/]*\.json)$/;

const positionSchema = obj({ line: num(), column: opt(num()) }, { open: true });
const mutantSchema = obj(
	{
		id: str(),
		mutatorName: str(),
		status: str(),
		replacement: opt(str()),
		statusReason: opt(str()),
		static: opt(bool()),
		coveredBy: opt(arr(str())),
		location: obj({ start: positionSchema }, { open: true }),
	},
	{ open: true },
);
const mutationReportSchema = obj(
	{
		schemaVersion: str(),
		files: map(obj({ mutants: arr(mutantSchema) }, { open: true })),
	},
	{ open: true },
);

export type DiskPathState = "exact" | "missing" | { readonly kind: "case-mismatch"; readonly actual: string };

export type SelectMutationTargetsOptions = {
	readonly repoRoot: string;
	readonly trackedCoreSources?: readonly string[];
	readonly deletedPaths?: ReadonlySet<string>;
	readonly fileState?: (repoRelativePath: string) => DiskPathState;
};

export type MutationTargetSelection = {
	readonly mutate: readonly string[];
	readonly warnings: readonly string[];
	readonly skipped: boolean;
};

export type ChangedPathsResult = {
	readonly changedPaths: readonly string[];
	readonly deletedPaths: ReadonlySet<string>;
};

export type ReportValidationSummary = {
	readonly totalMutants: number;
	readonly killed: number;
	readonly timeout: number;
	readonly timeoutKilled: number;
	readonly compileError: number;
	readonly ignored: number;
};

export type InMemoryMutantResult = {
	readonly id: string;
	readonly fileName: string;
	readonly mutatorName: string;
	readonly status: string;
	readonly static?: boolean | undefined;
	readonly coveredBy?: readonly string[] | undefined;
	readonly location: { readonly start: { readonly line: number } };
};

export type MutationRunnerResult = {
	readonly mutantResults: readonly InMemoryMutantResult[];
	readonly exitCode: number;
};

export type MutationRunner = (options: {
	readonly mutate: readonly string[];
	readonly htmlFileName: string;
	readonly jsonFileName: string;
}) => Promise<MutationRunnerResult>;

export type CliMode =
	| { readonly kind: "validate-report"; readonly htmlPath: string; readonly jsonPath: string }
	| { readonly kind: "working-tree"; readonly base?: string }
	| { readonly kind: "commit-range"; readonly base: string; readonly head: string };

function isCorePackage(name: string): boolean {
	return Object.hasOwn(coreLowerDependencies, name);
}

function isStrykerIgnoredSegment(segment: string): boolean {
	const lower = segment.toLowerCase();
	return segment.startsWith(".") || lower === "node_modules" || lower.endsWith(".tsbuildinfo");
}

function findIgnoredSegment(pathValue: string): string | undefined {
	return pathValue.split("/").find(isStrykerIgnoredSegment);
}

function validateCheckoutPath(repoRoot: string): void {
	if (repoRoot.includes("\\")) {
		throw new Error(`Checkout path cannot contain literal backslashes: ${repoRoot}`);
	}
	if (checkoutGlobPattern.test(repoRoot)) {
		throw new Error(`Checkout path cannot contain glob metacharacters: ${repoRoot}`);
	}
	const ignored = findIgnoredSegment(repoRoot);
	if (ignored !== undefined) {
		throw new Error(`Checkout path contains Stryker-ignored segment "${ignored}": ${repoRoot}`);
	}
}

function validateCoreSourcePath(repoRelativePath: string): void {
	if (repoRelativePath.includes("\\")) {
		throw new Error(`Core source path cannot contain literal backslashes: ${repoRelativePath}`);
	}
	const ignored = findIgnoredSegment(repoRelativePath);
	if (ignored !== undefined) {
		throw new Error(`Core source path contains Stryker-ignored segment "${ignored}": ${repoRelativePath}`);
	}
}

function isMissingFsError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return false;
	}
	return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function readDirEntrySet(
	dir: string,
	cache: Map<string, ReadonlySet<string> | undefined>,
): ReadonlySet<string> | undefined {
	if (cache.has(dir)) {
		return cache.get(dir);
	}
	try {
		const entries = new Set(readdirSync(dir));
		cache.set(dir, entries);
		return entries;
	} catch (error) {
		if (isMissingFsError(error)) {
			cache.set(dir, undefined);
			return undefined;
		}
		throw error;
	}
}

function findCaseInsensitiveMatch(entries: ReadonlySet<string>, segment: string): string | undefined {
	const target = segment.normalize("NFC").toLowerCase();
	for (const entry of entries) {
		if (entry.normalize("NFC").toLowerCase() === target) {
			return entry;
		}
	}
	return undefined;
}

/** Checks whether a repo-relative path exists on disk with exact case across every path segment. */
export function createDiskPathChecker(repoRoot: string): (repoRelativePath: string) => DiskPathState {
	const cache = new Map<string, ReadonlySet<string> | undefined>();
	return (repoRelativePath: string): DiskPathState => {
		let currentDir = repoRoot;
		const matchedSegments: string[] = [];
		for (const segment of repoRelativePath.split("/")) {
			const entries = readDirEntrySet(currentDir, cache);
			if (entries === undefined) {
				return "missing";
			}
			if (!entries.has(segment)) {
				const actual = findCaseInsensitiveMatch(entries, segment);
				return actual === undefined
					? "missing"
					: { kind: "case-mismatch", actual: [...matchedSegments, actual].join("/") };
			}
			matchedSegments.push(segment);
			currentDir = join(currentDir, segment);
		}
		return "exact";
	};
}

function assertValidExistingCoreSource(path: string, state: DiskPathState): boolean {
	if (state === "missing") {
		return false;
	}
	if (typeof state === "object") {
		throw new Error(
			`On-disk path spelling mismatch (case or Unicode normalization) for "${path}": found "${state.actual}" on disk.`,
		);
	}
	validateCoreSourcePath(path);
	return true;
}

function validateTrackedCoreSources(
	trackedCoreSources: readonly string[] | undefined,
	checkState: (path: string) => DiskPathState,
	deletedPaths: ReadonlySet<string> | undefined,
): void {
	for (const path of trackedCoreSources ?? []) {
		if (deletedPaths?.has(path) !== true) {
			assertValidExistingCoreSource(path, checkState(path));
		}
	}
}

type ClassificationState = {
	readonly widenedPackages: Set<string>;
	readonly fileTargets: { readonly core: string; readonly pattern: string }[];
	readonly higherLayerTests: string[];
};

function addLowerCoreDependencies(widenedPackages: Set<string>, corePackage: string): void {
	for (const dep of coreLowerDependencies[corePackage] ?? []) {
		widenedPackages.add(dep);
	}
}

function classifyTestPath(path: string, state: ClassificationState): boolean {
	const pkg = packageTestPattern.exec(path)?.[1];
	if (pkg === undefined) {
		return false;
	}
	if (isCorePackage(pkg)) {
		addLowerCoreDependencies(state.widenedPackages, pkg);
	} else {
		state.higherLayerTests.push(path);
	}
	return true;
}

function classifyPackageConfigPath(path: string, state: ClassificationState): boolean {
	const pkg = packageConfigPattern.exec(path)?.[1];
	if (pkg === undefined || !isCorePackage(pkg)) {
		return false;
	}
	state.widenedPackages.add(pkg);
	return true;
}

function extractCoreSourcePackage(candidate: string): string | undefined {
	const core = coreSourcePattern.exec(candidate)?.[1];
	return core !== undefined && isCorePackage(core) ? core : undefined;
}

function matchCoreSourcePackage(path: string): string | undefined {
	return extractCoreSourcePackage(path) ?? extractCoreSourcePackage(posix.normalize(path.replaceAll("\\", "/")));
}

function recordCoreSourceTarget(core: string, path: string, state: ClassificationState): void {
	if (widenPattern.test(path)) {
		state.widenedPackages.add(core);
	} else {
		state.fileTargets.push({ core, pattern: path.replace(escapeGlobPattern, (ch) => `[${ch}]`) });
	}
}

function classifyCoreSourcePath(
	path: string,
	state: ClassificationState,
	checkState: (repoRelativePath: string) => DiskPathState,
	deletedPaths: ReadonlySet<string> | undefined,
): boolean {
	const core = matchCoreSourcePackage(path);
	if (core === undefined) {
		return false;
	}
	if (deletedPaths?.has(path) !== true && assertValidExistingCoreSource(path, checkState(path))) {
		recordCoreSourceTarget(core, path, state);
	}
	return true;
}

function classifyChangedPaths(
	changedPaths: readonly string[],
	checkState: (repoRelativePath: string) => DiskPathState,
	deletedPaths: ReadonlySet<string> | undefined,
): ClassificationState {
	const state: ClassificationState = { widenedPackages: new Set(), fileTargets: [], higherLayerTests: [] };
	for (const path of changedPaths) {
		if (!classifyCoreSourcePath(path, state, checkState, deletedPaths) && !classifyTestPath(path, state)) {
			classifyPackageConfigPath(path, state);
		}
	}
	return state;
}

function buildMutateList(state: ClassificationState): readonly string[] {
	const patterns = new Set<string>();
	for (const pkg of state.widenedPackages) {
		patterns.add(`packages/${pkg}/src/**/*.ts`);
	}
	for (const target of state.fileTargets) {
		if (!state.widenedPackages.has(target.core)) {
			patterns.add(target.pattern);
		}
	}
	return [...patterns].sort();
}

/** Purely maps changed repository paths to Stryker `mutate` globs, warnings, or a skip decision. */
export function selectMutationTargets(
	changedPaths: readonly string[],
	options: SelectMutationTargetsOptions,
): MutationTargetSelection {
	validateCheckoutPath(options.repoRoot);
	const checkState = options.fileState ?? createDiskPathChecker(options.repoRoot);
	validateTrackedCoreSources(options.trackedCoreSources, checkState, options.deletedPaths);
	const state = classifyChangedPaths(changedPaths, checkState, options.deletedPaths);

	const rootChanges = changedPaths.filter((path) => rootInputs.test(path));
	if (rootChanges.length > 0) {
		return {
			mutate: [],
			warnings: [`Skipping diff-scoped mutation: root inputs changed (${rootChanges.join(", ")}). ${fullRunHint}`],
			skipped: true,
		};
	}

	const mutate = buildMutateList(state);
	if (state.higherLayerTests.length === 0) {
		return { mutate, warnings: [], skipped: false };
	}
	const warning = `Higher-layer test files changed (${state.higherLayerTests.join(", ")}); diff-scoped mutation does not infer their core targets. ${fullRunHint}`;
	return { mutate, warnings: [warning], skipped: mutate.length === 0 };
}

function parseValidateReportArgs(argv: readonly string[]): CliMode {
	const htmlPath = argv[1];
	const jsonPath = argv[2];
	if (argv.length !== 3 || !htmlPath || !jsonPath) {
		throw new Error("Usage: node scripts/mutate-changed.ts --validate-report <htmlPath> <jsonPath>");
	}
	return { kind: "validate-report", htmlPath, jsonPath };
}

function hasInvalidPositionalArgs(argv: readonly string[]): boolean {
	return argv.length > 2 || argv.some((arg) => arg === "" || arg.startsWith("-"));
}

/** Parses CLI arguments into report validation, working-tree diff, or strict commit-range mode. */
export function parseCliArgs(argv: readonly string[]): CliMode {
	if (argv[0] === "--validate-report") {
		return parseValidateReportArgs(argv);
	}
	if (hasInvalidPositionalArgs(argv)) {
		throw new Error(
			"Usage: node scripts/mutate-changed.ts [<base> [<head>]] | --validate-report <htmlPath> <jsonPath>",
		);
	}
	const [base, head] = argv;
	if (base === undefined) {
		return { kind: "working-tree" };
	}
	return head === undefined ? { kind: "working-tree", base } : { kind: "commit-range", base, head };
}

function cleanGitEnv(): NodeJS.ProcessEnv {
	const kept = Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"));
	return {
		...Object.fromEntries(kept),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
}

function runGit(repoRoot: string, args: readonly string[]): string {
	try {
		return execFileSync("git", args, {
			cwd: repoRoot,
			env: cleanGitEnv(),
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`git ${args.join(" ")} failed: ${message}`, { cause: error });
	}
}

function splitNul(output: string): readonly string[] {
	return output.split("\0").filter((entry) => entry !== "");
}

function parseNameStatusNul(output: string): {
	readonly paths: readonly string[];
	readonly deleted: ReadonlySet<string>;
} {
	const tokens = splitNul(output);
	const paths: string[] = [];
	const deleted = new Set<string>();
	for (let index = 0; index + 1 < tokens.length; index += 2) {
		const status = tokens[index];
		const filePath = tokens[index + 1];
		if (filePath === undefined) {
			continue;
		}
		paths.push(filePath);
		if (status === "D") {
			deleted.add(filePath);
		}
	}
	return { paths, deleted };
}

function assertWorktreeRoot(repoRoot: string): void {
	const toplevel = runGit(repoRoot, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
	if (realpathSync(toplevel) !== realpathSync(repoRoot)) {
		throw new Error(`Must run from the git worktree root (${toplevel}), not ${repoRoot}.`);
	}
}

function resolveCommit(repoRoot: string, ref: string): string {
	const sha = runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).replace(/\r?\n$/, "");
	if (!commitShaPattern.test(sha)) {
		throw new Error(`Revision "${ref}" did not resolve to a commit SHA: ${sha}`);
	}
	return sha;
}

function tryResolveCommit(repoRoot: string, ref: string): string | undefined {
	try {
		return resolveCommit(repoRoot, ref);
	} catch {
		return undefined;
	}
}

function resolveWorkingTreeBase(repoRoot: string, explicitBase: string | undefined): string {
	if (explicitBase !== undefined) {
		return resolveCommit(repoRoot, explicitBase);
	}
	const fallback = tryResolveCommit(repoRoot, "origin/main") ?? tryResolveCommit(repoRoot, "main");
	if (fallback === undefined) {
		throw new Error("Could not resolve default base revision `origin/main` or `main`.");
	}
	return fallback;
}

function isAllowedNodeModules(repoRoot: string, entry: string): boolean {
	if (!allowedNodeModulesPattern.test(entry)) {
		return false;
	}
	return entry.endsWith("/") || lstatSync(join(repoRoot, entry)).isSymbolicLink();
}

function isAllowedIgnoredFile(entry: string): boolean {
	return (
		entry.endsWith(".tsbuildinfo") || allowedDsStorePattern.test(entry) || allowedViewerPublicFilePattern.test(entry)
	);
}

function isAllowedIgnoredLeaf(repoRoot: string, entry: string): boolean {
	return (
		isAllowedNodeModules(repoRoot, entry) || allowedGeneratedDirPattern.test(entry) || isAllowedIgnoredFile(entry)
	);
}

function isTraversalParentDir(entry: string, allEntries: readonly string[]): boolean {
	return entry.endsWith("/") && allEntries.some((other) => other.length > entry.length && other.startsWith(entry));
}

function assertCleanIndexFlags(repoRoot: string): void {
	const flagged = splitNul(runGit(repoRoot, ["ls-files", "-v", "-z"])).filter((entry) => !entry.startsWith("H "));
	if (flagged.length > 0) {
		throw new Error(`Commit-range mode forbids skip-worktree or assume-unchanged entries: ${flagged.join(", ")}`);
	}
}

function assertCleanIgnoredFiles(repoRoot: string): void {
	const ignored = splitNul(
		runGit(repoRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]),
	);
	const disallowed = ignored.filter(
		(entry) => !isTraversalParentDir(entry, ignored) && !isAllowedIgnoredLeaf(repoRoot, entry),
	);
	if (disallowed.length > 0) {
		throw new Error(`Commit-range mode found unexpected git-ignored files: ${disallowed.join(", ")}`);
	}
}

function assertCleanCommitRange(repoRoot: string, headSha: string): void {
	const currentHead = resolveCommit(repoRoot, "HEAD");
	if (currentHead !== headSha) {
		throw new Error(`Commit-range mode requires HEAD (${currentHead}) to match <head> (${headSha}).`);
	}
	const status = runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
	if (status !== "") {
		throw new Error("Commit-range mode requires a completely clean working tree and index.");
	}
	assertCleanIndexFlags(repoRoot);
	assertCleanIgnoredFiles(repoRoot);
}

/** Collects repo-relative changed and deleted paths for working-tree or strict commit-range mode. */
export function collectChangedPaths(
	repoRoot: string,
	mode: Exclude<CliMode, { readonly kind: "validate-report" }>,
): ChangedPathsResult {
	assertWorktreeRoot(repoRoot);
	if (mode.kind === "commit-range") {
		const baseSha = resolveCommit(repoRoot, mode.base);
		const headSha = resolveCommit(repoRoot, mode.head);
		assertCleanCommitRange(repoRoot, headSha);
		const parsed = parseNameStatusNul(
			runGit(repoRoot, ["diff", "--name-status", "--no-renames", "-z", baseSha, headSha]),
		);
		return { changedPaths: parsed.paths, deletedPaths: parsed.deleted };
	}
	const baseSha = resolveWorkingTreeBase(repoRoot, mode.base);
	const mergeBase = runGit(repoRoot, ["merge-base", baseSha, "HEAD"]).replace(/\r?\n$/, "");
	const parsed = parseNameStatusNul(runGit(repoRoot, ["diff", "--name-status", "--no-renames", "-z", mergeBase]));
	const indexDeleted = parseNameStatusNul(runGit(repoRoot, ["diff", "--name-status", "--no-renames", "-z"])).deleted;
	const untracked = splitNul(runGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]));
	const untrackedSet = new Set(untracked);
	const deletedPaths = new Set([...parsed.deleted, ...indexDeleted].filter((path) => !untrackedSet.has(path)));
	return { changedPaths: [...new Set([...parsed.paths, ...untracked])], deletedPaths };
}

function collectTrackedCoreSources(repoRoot: string): readonly string[] {
	return splitNul(runGit(repoRoot, ["ls-files", "-z"])).filter((path) => matchCoreSourcePackage(path) !== undefined);
}

function validateHtmlReport(htmlPath: string): void {
	const html = readFileSync(htmlPath, "utf8");
	if (!html.trimEnd().toLowerCase().endsWith("</html>")) {
		throw new Error(`HTML mutation report is empty or truncated (missing closing </html>): ${htmlPath}`);
	}
}

type MutableCounts = { -readonly [K in keyof ReportValidationSummary]: ReportValidationSummary[K] };
type ParsedMutant = Static<typeof mutantSchema>;

function isUncoveredNonStaticTimeout(mutant: {
	readonly status: string;
	readonly static?: boolean | undefined;
	readonly coveredBy?: readonly string[] | undefined;
}): boolean {
	return mutant.status === "Timeout" && mutant.static !== true && (mutant.coveredBy?.length ?? 0) === 0;
}

function checkMutantFailure(
	file: string,
	mutant: {
		readonly id: string;
		readonly mutatorName: string;
		readonly status: string;
		readonly static?: boolean | undefined;
		readonly coveredBy?: readonly string[] | undefined;
		readonly location: { readonly start: { readonly line: number } };
	},
): string | undefined {
	const label = `${file}:${String(mutant.location.start.line)} [${mutant.id}] ${mutant.mutatorName}`;
	if (!allowedStatuses.has(mutant.status)) {
		return `${label}: disallowed status "${mutant.status}"`;
	}
	if (isUncoveredNonStaticTimeout(mutant)) {
		return `${label}: non-static Timeout has no coveredBy tests`;
	}
	return undefined;
}

function recordMutantOutcome(file: string, mutant: ParsedMutant, counts: MutableCounts, failures: string[]): void {
	counts.totalMutants += 1;
	const failure = checkMutantFailure(file, mutant);
	if (failure !== undefined) {
		failures.push(failure);
		return;
	}
	countAllowedStatus(mutant, counts);
}

function recordKilledStatus(mutant: ParsedMutant, counts: MutableCounts): void {
	counts.killed += 1;
	if (mutant.statusReason !== undefined && timeoutKilledPattern.test(mutant.statusReason)) {
		counts.timeoutKilled += 1;
	}
}

function countAllowedStatus(mutant: ParsedMutant, counts: MutableCounts): void {
	if (mutant.status === "Killed") {
		recordKilledStatus(mutant, counts);
	} else if (mutant.status === "Timeout") {
		counts.timeout += 1;
	} else if (mutant.status === "CompileError") {
		counts.compileError += 1;
	} else {
		counts.ignored += 1;
	}
}

/** Validates HTML and JSON Stryker reports against the strict allowlist and timeout-coverage rules. */
export function validateMutationReports(htmlPath: string, jsonPath: string): ReportValidationSummary {
	validateHtmlReport(htmlPath);
	const report = parseJson(readFileSync(jsonPath, "utf8"), mutationReportSchema);
	const counts: MutableCounts = {
		totalMutants: 0,
		killed: 0,
		timeout: 0,
		timeoutKilled: 0,
		compileError: 0,
		ignored: 0,
	};
	const failures: string[] = [];
	for (const [file, fileResult] of Object.entries(report.files)) {
		for (const mutant of fileResult.mutants) {
			recordMutantOutcome(file, mutant, counts, failures);
		}
	}
	if (failures.length > 0) {
		throw new Error(
			`Mutation report validation failed (${String(failures.length)} issue(s)):\n${failures.join("\n")}`,
		);
	}
	return counts;
}

function validateInMemoryResults(results: readonly InMemoryMutantResult[], expectedTotal: number): void {
	const failures = results
		.map((mutant) => checkMutantFailure(mutant.fileName, mutant))
		.filter((failure): failure is string => failure !== undefined);
	if (failures.length > 0) {
		throw new Error(
			`In-memory Stryker mutant validation failed (${String(failures.length)} issue(s)):\n${failures.join("\n")}`,
		);
	}
	if (results.length !== expectedTotal) {
		throw new Error(
			`In-memory Stryker mutant count (${String(results.length)}) does not match JSON report count (${String(expectedTotal)}).`,
		);
	}
}

/** Formats validated report counts, printing Timeout and timeout-killed mutants separately. */
export function formatReportSummary(summary: ReportValidationSummary): string {
	return `Mutation report valid: ${String(summary.totalMutants)} mutants (${String(summary.killed)} Killed, ${String(summary.timeout)} Timeout, ${String(summary.timeoutKilled)} timeout-killed, ${String(summary.compileError)} CompileError, ${String(summary.ignored)} Ignored).`;
}

function isExistError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function acquirePublishLock(lockDir: string): void {
	const waitArray = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; attempt < 200; attempt += 1) {
		try {
			mkdirSync(lockDir);
			return;
		} catch (error) {
			if (!isExistError(error)) {
				throw error;
			}
			Atomics.wait(waitArray, 0, 0, 25);
		}
	}
	throw new Error(`Timed out waiting for mutation report publish lock: ${lockDir}`);
}

function withPublishLock(reportDir: string, fn: () => void): void {
	mkdirSync(reportDir, { recursive: true });
	const lockDir = join(reportDir, ".changed-publish.lock");
	acquirePublishLock(lockDir);
	try {
		fn();
	} finally {
		rmSync(lockDir, { recursive: true, force: true });
	}
}

function publishValidatedReports(
	runHtmlPath: string,
	runJsonPath: string,
	finalHtmlPath: string,
	finalJsonPath: string,
	rename: (from: string, to: string) => void = renameSync,
): void {
	const reportDir = dirname(finalHtmlPath);
	mkdirSync(reportDir, { recursive: true });
	const runToken = randomUUID();
	const stagedHtmlPath = `${finalHtmlPath}.${runToken}.tmp`;
	const stagedJsonPath = `${finalJsonPath}.${runToken}.tmp`;
	copyFileSync(runHtmlPath, stagedHtmlPath);
	copyFileSync(runJsonPath, stagedJsonPath);
	try {
		withPublishLock(reportDir, () => {
			try {
				rename(stagedHtmlPath, finalHtmlPath);
				rename(stagedJsonPath, finalJsonPath);
			} catch (error) {
				rmSync(finalHtmlPath, { force: true });
				rmSync(finalJsonPath, { force: true });
				throw error;
			}
		});
	} finally {
		rmSync(stagedHtmlPath, { force: true });
		rmSync(stagedJsonPath, { force: true });
	}
}

async function defaultStrykerRunner(options: {
	readonly mutate: readonly string[];
	readonly htmlFileName: string;
	readonly jsonFileName: string;
}): Promise<MutationRunnerResult> {
	process.exitCode = 0;
	const stryker = new Stryker({
		configFile: "stryker.config.json",
		mutate: [...options.mutate],
		incremental: false,
		vitest: { configFile: "vitest.mutation.config.ts", related: false },
		htmlReporter: { fileName: options.htmlFileName },
		jsonReporter: { fileName: options.jsonFileName },
	});
	const mutantResults = await stryker.runMutationTest();
	return { mutantResults, exitCode: typeof process.exitCode === "number" ? process.exitCode : 0 };
}

/** Runs Stryker into an exclusive per-run temp directory, validates reports and results, then publishes outputs. */
export async function executeMutationRun(
	repoRoot: string,
	mutate: readonly string[],
	runner: MutationRunner = defaultStrykerRunner,
	rename: (from: string, to: string) => void = renameSync,
): Promise<ReportValidationSummary> {
	const finalHtmlPath = join(repoRoot, changedHtmlPath);
	const finalJsonPath = join(repoRoot, changedJsonPath);
	withPublishLock(dirname(finalHtmlPath), () => {
		rmSync(finalHtmlPath, { force: true });
		rmSync(finalJsonPath, { force: true });
	});

	const runDir = mkdtempSync(join(tmpdir(), "petrus-mutate-"));
	const runHtmlPath = join(runDir, "changed.html");
	const runJsonPath = join(runDir, "changed.json");
	try {
		const runResult = await runner({ mutate, htmlFileName: runHtmlPath, jsonFileName: runJsonPath });
		const summary = validateMutationReports(runHtmlPath, runJsonPath);
		validateInMemoryResults(runResult.mutantResults, summary.totalMutants);
		if (runResult.exitCode !== 0) {
			throw new Error(`Stryker exited with non-zero exit code ${String(runResult.exitCode)}.`);
		}
		publishValidatedReports(runHtmlPath, runJsonPath, finalHtmlPath, finalJsonPath, rename);
		return summary;
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
}

async function main(argv: readonly string[], repoRoot: string): Promise<void> {
	const mode = parseCliArgs(argv);
	if (mode.kind === "validate-report") {
		console.log(formatReportSummary(validateMutationReports(mode.htmlPath, mode.jsonPath)));
		return;
	}
	const { changedPaths, deletedPaths } = collectChangedPaths(repoRoot, mode);
	const trackedCoreSources = collectTrackedCoreSources(repoRoot);
	const selection = selectMutationTargets(changedPaths, { repoRoot, trackedCoreSources, deletedPaths });
	for (const warning of selection.warnings) {
		console.warn(warning);
	}
	if (selection.mutate.length === 0) {
		console.log(selection.skipped ? "Skipped diff-scoped mutation testing." : "No core mutation targets changed.");
		return;
	}
	console.log(
		`Running diff-scoped Stryker on ${String(selection.mutate.length)} target pattern(s): ${selection.mutate.join(", ")}`,
	);
	const summary = await executeMutationRun(repoRoot, selection.mutate);
	console.log(formatReportSummary(summary));
}

if (import.meta.main) {
	main(process.argv.slice(2), process.cwd()).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
