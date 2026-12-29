import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, map, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { parse as parseYaml } from "yaml";
import { childEnv, commitBaseline, pnpmBuiltins, readJson, repoRoot, sandbox } from "./tools.ts";

const manifest = obj(
	{
		name: str(),
		packageManager: opt(str()),
		scripts: opt(map(str())),
		dependencies: opt(map(str())),
		devDependencies: opt(map(str())),
		peerDependencies: opt(map(str())),
	},
	{ open: true },
);

/** Closed schema so unknown supply-chain weakening keys such as `trustLockfile: true` fail closed. */
const workspaceManifestSchema = obj({
	packages: arr(str()),
	allowBuilds: map(bool()),
	minimumReleaseAge: num(),
	minimumReleaseAgeExclude: arr(str()),
});

const defaultsSchema = obj(
	{
		run: opt(obj({ shell: opt(str()) }, { open: true })),
	},
	{ open: true },
);

const ciStepSchema = obj(
	{
		name: opt(str()),
		id: opt(str()),
		if: opt(str()),
		uses: opt(str()),
		shell: opt(str()),
		run: opt(str()),
		"continue-on-error": opt(union([bool(), str()])),
		with: opt(map(union([str(), num(), bool()]))),
		env: opt(map(str())),
	},
	{ open: true },
);

const ciJobSchema = obj(
	{
		"runs-on": str(),
		if: opt(str()),
		"timeout-minutes": opt(num()),
		"continue-on-error": opt(union([bool(), str()])),
		permissions: opt(map(str())),
		defaults: opt(defaultsSchema),
		strategy: opt(obj({}, { open: true })),
		steps: arr(ciStepSchema),
	},
	{ open: true },
);

/** Closed `on` schema requiring both `push` and `pull_request` while rejecting extra triggers like `pull_request_target`. */
const ciWorkflowSchema = obj(
	{
		name: str(),
		on: obj({
			push: obj({ branches: arr(str()) }),
			pull_request: obj({ branches: arr(str()) }),
		}),
		concurrency: obj(
			{
				group: str(),
				"cancel-in-progress": union([bool(), str()]),
			},
			{ open: true },
		),
		permissions: map(str()),
		defaults: opt(defaultsSchema),
		jobs: map(ciJobSchema),
	},
	{ open: true },
);

type CiStep = Static<typeof ciStepSchema>;
type CiJob = Static<typeof ciJobSchema>;

/** An exact version, a workspace link, or an npm alias of an exact version. */
const pinned = /^(?:workspace:\*|(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?\d+\.\d+\.\d+(?:-[\w.]+)?)$/;
const exactExcludeEntry = /^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const shaPinnedAction = /^[^@\s]+@[0-9a-f]{40}$/;
const minReleaseAgeMinutes = 2880;
const deferredCiScripts = new Set(["periodic", "verify:e2e"]);
const posixShells = new Set(["bash", "sh"]);
const expectedReleaseAgeExclusions = [
	"@fallow-cli/darwin-arm64@3.35.0",
	"@fallow-cli/darwin-x64@3.35.0",
	"@fallow-cli/linux-arm64-gnu@3.35.0",
	"@fallow-cli/linux-arm64-musl@3.35.0",
	"@fallow-cli/linux-x64-gnu@3.35.0",
	"@fallow-cli/linux-x64-musl@3.35.0",
	"@fallow-cli/win32-arm64-msvc@3.35.0",
	"@fallow-cli/win32-x64-msvc@3.35.0",
	"fallow-type-aware@3.35.0",
	"fallow@3.35.0",
];

function parseYamlSchema<TShape extends Schema>(text: string, schema: TShape): Static<TShape> {
	const parsed = compile(schema).validate(parseYaml(text));
	if (parsed.ok) {
		return parsed.value;
	}
	const problems = parsed.errors.map((error) => `"${error.path}" ${error.message}`);
	throw new TypeError(`YAML does not match the schema: ${problems.join("; ")}`);
}

function unpinned(versions: Readonly<Record<string, string>>): readonly string[] {
	return Object.entries(versions)
		.filter(([, version]) => !pinned.test(version))
		.map(([name, version]) => `${name}@${version}`);
}

/**
 * Each peer dependency is also a dev dependency at the same version, so the package's own tests run against what
 * it asks its hosts to install. The peers that break this rule, as `name@peer version`.
 */
function peersNotTested(
	peers: Readonly<Record<string, string>>,
	dev: Readonly<Record<string, string>>,
): readonly string[] {
	return Object.entries(peers)
		.filter(([name, version]) => dev[name] !== version)
		.map(([name, version]) => `${name}@${version}`);
}

/**
 * The root manifest and that of each package folder under `root`. A file beside the folders, such as Finder's
 * `.DS_Store`, is no package. Nor is a folder without a manifest, such as the `node_modules` that a removed package
 * leaves in an updated checkout; pnpm skips it too.
 */
function manifestPaths(root: string): readonly string[] {
	return [
		"package.json",
		...["packages", "examples"].flatMap((folder) =>
			readdirSync(join(root, folder), { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(folder, entry.name, "package.json"))
				.filter((path) => existsSync(join(root, path))),
		),
	];
}

function isValidReleaseAge(value: number): boolean {
	return Number.isInteger(value) && value >= minReleaseAgeMinutes;
}

function findUnpinnedExclusions(exclusions: readonly string[]): readonly string[] {
	return exclusions.filter((entry) => !exactExcludeEntry.test(entry));
}

function checkWorkspaceExclusions(exclusions: readonly string[], errors: string[]): void {
	if (exclusions.length === 0) {
		errors.push("minimumReleaseAgeExclude must be preserved");
		return;
	}
	for (const bad of findUnpinnedExclusions(exclusions)) {
		errors.push(`minimumReleaseAgeExclude entry "${bad}" must be exact-version pinned`);
	}
}

function validateWorkspaceManifest(text: string): readonly string[] {
	const workspace = parseYamlSchema(text, workspaceManifestSchema);
	const errors: string[] = [];
	if (!isValidReleaseAge(workspace.minimumReleaseAge)) {
		errors.push(
			`minimumReleaseAge must be an integer >= ${String(minReleaseAgeMinutes)}, got ${String(workspace.minimumReleaseAge)}`,
		);
	}
	if (workspace.packages.length === 0) {
		errors.push("packages must be non-empty");
	}
	if (Object.keys(workspace.allowBuilds).length === 0) {
		errors.push("allowBuilds must be preserved");
	}
	checkWorkspaceExclusions(workspace.minimumReleaseAgeExclude, errors);
	return errors;
}

type ShellWord = { readonly value: string; readonly quoted: boolean };
type ShellToken = { readonly kind: "word"; readonly word: ShellWord } | { readonly kind: "sep" };

type LexState = {
	readonly source: string;
	index: number;
	current: string;
	inWord: boolean;
	quoted: boolean;
	quote: "'" | '"' | undefined;
	readonly tokens: ShellToken[];
	readonly embeddedScripts: string[];
};

const shellSeparatorChars = new Set(["\n", ";", "|", "&", "(", ")", "`"]);

function flushWord(state: LexState): void {
	if (state.inWord) {
		state.tokens.push({ kind: "word", word: { value: state.current, quoted: state.quoted } });
		state.current = "";
		state.inWord = false;
		state.quoted = false;
	}
}

function skipCommentLine(state: LexState): void {
	while (state.index < state.source.length && state.source[state.index] !== "\n") {
		state.index += 1;
	}
}

function skipLineContinuation(state: LexState): boolean {
	const next = state.source[state.index + 1];
	if (next === "\n") {
		state.index += 2;
		return true;
	}
	if (next === "\r" && state.source[state.index + 2] === "\n") {
		state.index += 3;
		return true;
	}
	return false;
}

function consumeEscapedChar(state: LexState): void {
	if (skipLineContinuation(state)) {
		return;
	}
	state.inWord = true;
	const next = state.source[state.index + 1];
	if (next !== undefined) {
		state.current += next;
		state.index += 2;
	} else {
		state.index += 1;
	}
}

type SubshellScan = { cursor: number; depth: number; quote: "'" | '"' | undefined };

function advanceDoubleQuotedSubshellSpecial(source: string, scan: SubshellScan): boolean {
	const ch = source[scan.cursor];
	if (ch === "\\") {
		scan.cursor += Math.min(2, source.length - scan.cursor);
		return true;
	}
	if (ch === "$" && source[scan.cursor + 1] === "(") {
		scan.cursor = scanDollarSubshellEnd(source, scan.cursor + 2);
		return true;
	}
	return false;
}

function advanceQuotedSubshellChar(source: string, scan: SubshellScan): void {
	if (scan.quote === '"' && advanceDoubleQuotedSubshellSpecial(source, scan)) {
		return;
	}
	if (source[scan.cursor] === scan.quote) {
		scan.quote = undefined;
	}
	scan.cursor += 1;
}

function updateSubshellDepth(ch: string | undefined, scan: SubshellScan): void {
	if (ch === "(") {
		scan.depth += 1;
	} else if (ch === ")") {
		scan.depth -= 1;
	}
}

function isCommentStartInSubshell(source: string, cursor: number): boolean {
	if (source[cursor] !== "#") {
		return false;
	}
	const prev = source[cursor - 1];
	return prev === undefined || prev === " " || prev === "\t" || shellSeparatorChars.has(prev);
}

function skipSubshellComment(source: string, scan: SubshellScan): void {
	while (scan.cursor < source.length && source[scan.cursor] !== "\n") {
		scan.cursor += 1;
	}
}

function advanceUnquotedSubshellChar(source: string, scan: SubshellScan): void {
	const ch = source[scan.cursor];
	if (ch === "\\") {
		scan.cursor += Math.min(2, source.length - scan.cursor);
		return;
	}
	if (isCommentStartInSubshell(source, scan.cursor)) {
		skipSubshellComment(source, scan);
		return;
	}
	if (ch === "'" || ch === '"') {
		scan.quote = ch;
	} else {
		updateSubshellDepth(ch, scan);
	}
	scan.cursor += 1;
}

function scanDollarSubshellEnd(source: string, start: number): number {
	const scan: SubshellScan = { cursor: start, depth: 1, quote: undefined };
	while (scan.cursor < source.length && scan.depth > 0) {
		if (scan.quote !== undefined) {
			advanceQuotedSubshellChar(source, scan);
		} else {
			advanceUnquotedSubshellChar(source, scan);
		}
	}
	return scan.cursor;
}

function consumeDollarSubshell(state: LexState): void {
	const start = state.index + 2;
	const end = scanDollarSubshellEnd(state.source, start);
	state.embeddedScripts.push(state.source.slice(start, Math.max(start, end - 1)));
	state.current += state.source.slice(state.index, end);
	state.index = end;
}

function consumeBacktickSubshell(state: LexState): void {
	const start = state.index + 1;
	const close = state.source.indexOf("`", start);
	const end = close === -1 ? state.source.length : close;
	state.embeddedScripts.push(state.source.slice(start, end));
	state.index = close === -1 ? end : end + 1;
}

function consumeDoubleQuotedSpecial(state: LexState, ch: string): boolean {
	if (ch === "\\") {
		consumeEscapedChar(state);
		return true;
	}
	if (ch === "$" && state.source[state.index + 1] === "(") {
		consumeDollarSubshell(state);
		return true;
	}
	if (ch === "`") {
		consumeBacktickSubshell(state);
		return true;
	}
	return false;
}

function consumeQuotedChar(state: LexState, ch: string): void {
	if (ch === state.quote) {
		state.quote = undefined;
		state.index += 1;
		return;
	}
	if (state.quote === '"' && consumeDoubleQuotedSpecial(state, ch)) {
		return;
	}
	state.current += ch;
	state.index += 1;
}

function consumeUnquotedWhitespaceOrSep(state: LexState, ch: string): boolean {
	if (ch === " " || ch === "\t" || ch === "\r") {
		flushWord(state);
		state.index += 1;
		return true;
	}
	if (shellSeparatorChars.has(ch)) {
		flushWord(state);
		state.tokens.push({ kind: "sep" });
		state.index += 1;
		return true;
	}
	return false;
}

function startQuoteOrEscape(state: LexState, ch: string): boolean {
	if (ch === "'" || ch === '"') {
		state.quote = ch;
		state.inWord = true;
		state.quoted = true;
		state.index += 1;
		return true;
	}
	if (ch === "\\") {
		consumeEscapedChar(state);
		return true;
	}
	return false;
}

function consumeUnquotedChar(state: LexState, ch: string): void {
	if (consumeUnquotedWhitespaceOrSep(state, ch) || startQuoteOrEscape(state, ch)) {
		return;
	}
	if (ch === "#" && !state.inWord) {
		skipCommentLine(state);
		return;
	}
	state.inWord = true;
	state.current += ch;
	state.index += 1;
}

function splitTokenSegments(tokens: readonly ShellToken[]): readonly (readonly ShellWord[])[] {
	const segments: ShellWord[][] = [];
	let current: ShellWord[] = [];
	for (const token of tokens) {
		if (token.kind === "sep") {
			if (current.length > 0) {
				segments.push(current);
				current = [];
			}
		} else {
			current.push(token.word);
		}
	}
	if (current.length > 0) {
		segments.push(current);
	}
	return segments;
}

type TokenizedShell = {
	readonly segments: readonly (readonly ShellWord[])[];
	readonly embeddedScripts: readonly string[];
};

function tokenizeShell(script: string): TokenizedShell {
	const state: LexState = {
		source: script,
		index: 0,
		current: "",
		inWord: false,
		quoted: false,
		quote: undefined,
		tokens: [],
		embeddedScripts: [],
	};
	while (state.index < state.source.length) {
		const ch = state.source[state.index] ?? "";
		if (state.quote !== undefined) {
			consumeQuotedChar(state, ch);
		} else {
			consumeUnquotedChar(state, ch);
		}
	}
	flushWord(state);
	return { segments: splitTokenSegments(state.tokens), embeddedScripts: state.embeddedScripts };
}

function isPnpmExecutable(token: string): boolean {
	return token === "pnpm" || token.endsWith("/pnpm");
}

function isShellBinary(token: string): boolean {
	return token === "sh" || token === "bash" || token === "zsh" || /\/(?:sh|bash|zsh)$/.test(token);
}

function findInlineScriptsAfterShell(segment: readonly ShellWord[], shellIndex: number): readonly string[] {
	const flagIndex = segment.findIndex((arg, pos) => pos > shellIndex && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg.value));
	if (flagIndex === -1) {
		return [];
	}
	return segment.slice(flagIndex + 1).map((word) => word.value);
}

function extractInlineShellScripts(segment: readonly ShellWord[]): readonly string[] {
	const scripts: string[] = [];
	for (const [index, word] of segment.entries()) {
		if (isShellBinary(word.value)) {
			scripts.push(...findInlineScriptsAfterShell(segment, index));
		}
	}
	return scripts;
}

type PnpmInvocation =
	| { readonly kind: "command"; readonly name: string; readonly viaRun: boolean }
	| { readonly kind: "invalid"; readonly reason: string };

function isFlagOrEmpty(token: string): boolean {
	return token === "" || token.startsWith("-");
}

function wordAt(segment: readonly ShellWord[], index: number): string {
	return segment[index]?.value ?? "";
}

function readPnpmRunScript(name: string): PnpmInvocation {
	if (isFlagOrEmpty(name)) {
		return { kind: "invalid", reason: `unsupported pnpm run flag or missing script "${name}"` };
	}
	return { kind: "command", name, viaRun: true };
}

function isRunAlias(cmd: string): boolean {
	return cmd === "run" || cmd === "run-script";
}

function readPnpmInvocation(segment: readonly ShellWord[], pnpmIndex: number): PnpmInvocation {
	const first = wordAt(segment, pnpmIndex + 1);
	if (isFlagOrEmpty(first)) {
		return { kind: "invalid", reason: `unsupported pnpm flag or missing subcommand "${first}"` };
	}
	return isRunAlias(first)
		? readPnpmRunScript(wordAt(segment, pnpmIndex + 2))
		: { kind: "command", name: first, viaRun: false };
}

function collectSegmentPnpmInvocations(segment: readonly ShellWord[], found: PnpmInvocation[]): void {
	for (const [index, word] of segment.entries()) {
		if (isPnpmExecutable(word.value)) {
			found.push(readPnpmInvocation(segment, index));
		}
	}
	for (const nestedScript of extractInlineShellScripts(segment)) {
		found.push(...extractPnpmInvocations(nestedScript));
	}
}

function extractPnpmInvocations(runScript: string): readonly PnpmInvocation[] {
	const found: PnpmInvocation[] = [];
	const tokenized = tokenizeShell(runScript);
	for (const segment of tokenized.segments) {
		collectSegmentPnpmInvocations(segment, found);
	}
	for (const embedded of tokenized.embeddedScripts) {
		found.push(...extractPnpmInvocations(embedded));
	}
	return found;
}

function isAllowedPnpmCommand(cmd: string, viaRun: boolean, validScripts: ReadonlySet<string>): boolean {
	return validScripts.has(cmd) || (!viaRun && pnpmBuiltins.has(cmd));
}

function checkPnpmCommandName(
	cmd: string,
	viaRun: boolean,
	step: CiStep,
	validScripts: ReadonlySet<string>,
	errors: string[],
): void {
	if (!isAllowedPnpmCommand(cmd, viaRun, validScripts)) {
		errors.push(`unknown pnpm command "${cmd}"`);
	}
	if (deferredCiScripts.has(cmd)) {
		errors.push(`CI must not run manual/deferred script "pnpm ${cmd}"`);
	}
	if (cmd === "mutate:changed" && !isValidPrMutateStep(step)) {
		errors.push('every "pnpm mutate:changed" step must be PR-only with env SHAs');
	}
}

function checkPnpmInvocation(
	invocation: PnpmInvocation,
	step: CiStep,
	validScripts: ReadonlySet<string>,
	errors: string[],
): void {
	if (invocation.kind === "invalid") {
		errors.push(invocation.reason);
		return;
	}
	checkPnpmCommandName(invocation.name, invocation.viaRun, step, validScripts, errors);
}

function checkStepPnpmCommands(step: CiStep, validScripts: ReadonlySet<string>, errors: string[]): void {
	if (step.run === undefined) {
		return;
	}
	for (const invocation of extractPnpmInvocations(step.run)) {
		checkPnpmInvocation(invocation, step, validScripts, errors);
	}
}

const actionStepValidators: readonly {
	readonly prefix: string;
	readonly valid: (step: CiStep) => boolean;
	readonly message: string;
}[] = [
	{
		prefix: "actions/checkout@",
		valid: isValidCheckoutStep,
		message: "every actions/checkout step must be unconditional with fetch-depth: 0 and no ref override",
	},
	{
		prefix: "pnpm/action-setup@",
		valid: isValidPnpmSetupStep,
		message: "every pnpm/action-setup step must be unconditional with no version override",
	},
	{
		prefix: "actions/setup-node@",
		valid: isValidSetupNodeStep,
		message:
			"every actions/setup-node step must be unconditional with .node-version, pnpm cache, and no node-version override",
	},
];

function checkStepActionOverrides(step: CiStep, errors: string[]): void {
	const uses = step.uses;
	if (uses === undefined) {
		return;
	}
	for (const rule of actionStepValidators) {
		if (uses.startsWith(rule.prefix) && !rule.valid(step)) {
			errors.push(rule.message);
		}
	}
}

function checkStepUses(step: CiStep, errors: string[]): void {
	if (step.uses !== undefined && !shaPinnedAction.test(step.uses)) {
		errors.push(`action "${step.uses}" is not SHA-pinned`);
	}
	checkStepActionOverrides(step, errors);
}

function hasDisallowedContinueOnError(value: boolean | string | undefined): boolean {
	return value !== undefined && value !== false;
}

function hasNonPosixShell(step: CiStep): boolean {
	return step.run !== undefined && step.shell !== undefined && !posixShells.has(step.shell);
}

function checkStepShellAndErrorPolicy(step: CiStep, errors: string[]): void {
	const label = step.name ?? "<unnamed>";
	if (hasDisallowedContinueOnError(step["continue-on-error"])) {
		errors.push(`step "${label}" must not set continue-on-error`);
	}
	if (hasNonPosixShell(step)) {
		errors.push(`step "${label}" uses non-POSIX shell "${step.shell ?? ""}"`);
	}
}

function checkStepSafety(step: CiStep, validScripts: ReadonlySet<string>, errors: string[]): void {
	checkStepUses(step, errors);
	checkStepShellAndErrorPolicy(step, errors);
	if (step.run?.includes("${{") === true) {
		errors.push(`step "${step.name ?? "<unnamed>"}" interpolates \${{ }} directly in run`);
	}
	checkStepPnpmCommands(step, validScripts, errors);
}

function isUnconditionalRun(step: CiStep, command: string): boolean {
	return step.if === undefined && step.run?.trim() === command;
}

function isUnconditionalAction(step: CiStep, prefix: string): boolean {
	return step.if === undefined && step.uses?.startsWith(prefix) === true;
}

function readActionInput(
	inputs: Readonly<Record<string, string | number | boolean>> | undefined,
	key: string,
): string | number | boolean | undefined {
	if (inputs === undefined) {
		return undefined;
	}
	const lower = key.toLowerCase();
	return Object.entries(inputs).find(([name]) => name.toLowerCase() === lower)?.[1];
}

function isValidCheckoutStep(step: CiStep): boolean {
	return (
		isUnconditionalAction(step, "actions/checkout@") &&
		readActionInput(step.with, "fetch-depth") === 0 &&
		readActionInput(step.with, "ref") === undefined
	);
}

function isValidPnpmSetupStep(step: CiStep): boolean {
	return isUnconditionalAction(step, "pnpm/action-setup@") && readActionInput(step.with, "version") === undefined;
}

function isValidSetupNodeStep(step: CiStep): boolean {
	return (
		isUnconditionalAction(step, "actions/setup-node@") &&
		readActionInput(step.with, "node-version-file") === ".node-version" &&
		readActionInput(step.with, "cache") === "pnpm" &&
		readActionInput(step.with, "node-version") === undefined
	);
}

function findEnvVarForExpression(env: Readonly<Record<string, string>>, expr: string): string | undefined {
	return Object.entries(env).find(([, value]) => value.trim() === expr)?.[0];
}

function resolveFallowEnvVars(
	env: Readonly<Record<string, string>> | undefined,
): { readonly eventVar: string; readonly prBaseVar: string; readonly pushBeforeVar: string } | undefined {
	if (env === undefined) {
		return undefined;
	}
	const eventVar = findEnvVarForExpression(env, "${{ github.event_name }}");
	const prBaseVar = findEnvVarForExpression(env, "${{ github.event.pull_request.base.sha }}");
	const pushBeforeVar = findEnvVarForExpression(env, "${{ github.event.before }}");
	if (eventVar === undefined || prBaseVar === undefined || pushBeforeVar === undefined) {
		return undefined;
	}
	return { eventVar, prBaseVar, pushBeforeVar };
}

function isGitCatFileCommand(segment: readonly ShellWord[]): boolean {
	const head = segment.slice(0, 3).map((word) => word.value);
	return head[0] === "git" && head[1] === "cat-file" && head[2] === "-e";
}

function redirectTargetAfterAppend(segment: readonly ShellWord[]): string | undefined {
	const redirectIndex = segment.findIndex((word) => !word.quoted && word.value === ">>");
	return redirectIndex === -1 ? undefined : segment[redirectIndex + 1]?.value;
}

function isGithubEnvAppend(segment: readonly ShellWord[]): boolean {
	return (
		segment[0]?.value === "echo" &&
		segment.some((word) => word.value.startsWith("FALLOW_AUDIT_BASE=")) &&
		redirectTargetAfterAppend(segment) === "$GITHUB_ENV"
	);
}

function runReferencesEnvVars(run: string, vars: readonly string[]): boolean {
	return vars.every((name) => run.includes(`$${name}`) || run.includes(`\${${name}}`));
}

function hasFallowResolverCommands(run: string, vars: readonly string[]): boolean {
	const { segments } = tokenizeShell(run);
	return runReferencesEnvVars(run, vars) && segments.some(isGitCatFileCommand) && segments.some(isGithubEnvAppend);
}

function isValidFallowBaseStep(step: CiStep): boolean {
	const vars = resolveFallowEnvVars(step.env);
	if (step.if !== undefined || step.shell !== "bash" || step.run === undefined || vars === undefined) {
		return false;
	}
	return hasFallowResolverCommands(step.run, [vars.eventVar, vars.prBaseVar, vars.pushBeforeVar]);
}

function prMutateEnvVars(
	env: Readonly<Record<string, string>> | undefined,
): { readonly baseVar: string; readonly headVar: string } | undefined {
	if (env === undefined) {
		return undefined;
	}
	const baseVar = findEnvVarForExpression(env, "${{ github.event.pull_request.base.sha }}");
	const headVar = findEnvVarForExpression(env, "${{ github.sha }}");
	return baseVar !== undefined && headVar !== undefined ? { baseVar, headVar } : undefined;
}

function isValidPrMutateStep(step: CiStep): boolean {
	if (step.if?.trim() !== "github.event_name == 'pull_request'") {
		return false;
	}
	const vars = prMutateEnvVars(step.env);
	return vars !== undefined && step.run?.trim() === `pnpm mutate:changed "$${vars.baseVar}" "$${vars.headVar}"`;
}

type RequiredStepIndices = {
	readonly checkout: number;
	readonly pnpmSetup: number;
	readonly setupNode: number;
	readonly install: number;
	readonly fallowBase: number;
	readonly verify: number;
	readonly roam: number;
	readonly evicting: number;
	readonly prMutate: number;
};

function locateRequiredSteps(steps: readonly CiStep[]): RequiredStepIndices {
	return {
		checkout: steps.findIndex(isValidCheckoutStep),
		pnpmSetup: steps.findIndex(isValidPnpmSetupStep),
		setupNode: steps.findIndex(isValidSetupNodeStep),
		install: steps.findIndex((step) => isUnconditionalRun(step, "pnpm install --frozen-lockfile")),
		fallowBase: steps.findIndex(isValidFallowBaseStep),
		verify: steps.findIndex((step) => isUnconditionalRun(step, "scripts/run-isolated.sh pnpm verify")),
		roam: steps.findIndex((step) => isUnconditionalRun(step, "scripts/run-isolated.sh pnpm roam:verify")),
		evicting: steps.findIndex((step) => isUnconditionalRun(step, "scripts/run-isolated.sh pnpm test:evicting")),
		prMutate: steps.findIndex(isValidPrMutateStep),
	};
}

function checkRequiredStepPresence(indices: RequiredStepIndices, errors: string[]): boolean {
	const missing: readonly { readonly ok: boolean; readonly message: string }[] = [
		{ ok: indices.checkout !== -1, message: "missing actions/checkout with fetch-depth: 0" },
		{ ok: indices.pnpmSetup !== -1, message: "missing pnpm/action-setup" },
		{ ok: indices.setupNode !== -1, message: "missing actions/setup-node with .node-version and pnpm cache" },
		{ ok: indices.install !== -1, message: "missing pnpm install --frozen-lockfile" },
		{ ok: indices.fallowBase !== -1, message: "missing FALLOW_AUDIT_BASE commit-existence step" },
		{ ok: indices.verify !== -1, message: "missing scripts/run-isolated.sh pnpm verify" },
		{ ok: indices.roam !== -1, message: "missing scripts/run-isolated.sh pnpm roam:verify" },
		{ ok: indices.evicting !== -1, message: "missing scripts/run-isolated.sh pnpm test:evicting" },
		{ ok: indices.prMutate !== -1, message: "missing PR-only pnpm mutate:changed step with env SHAs" },
	];
	let allPresent = true;
	for (const item of missing) {
		if (!item.ok) {
			errors.push(item.message);
			allPresent = false;
		}
	}
	return allPresent;
}

function checkRequiredStepOrder(indices: RequiredStepIndices, errors: string[]): void {
	const orderedPairs: readonly { readonly before: number; readonly after: number; readonly label: string }[] = [
		{ before: indices.checkout, after: indices.pnpmSetup, label: "checkout must precede pnpm/action-setup" },
		{ before: indices.checkout, after: indices.setupNode, label: "checkout must precede setup-node" },
		{ before: indices.checkout, after: indices.install, label: "checkout must precede install" },
		{ before: indices.pnpmSetup, after: indices.install, label: "pnpm/action-setup must precede install" },
		{ before: indices.setupNode, after: indices.install, label: "setup-node must precede install" },
		{ before: indices.checkout, after: indices.fallowBase, label: "checkout must precede FALLOW_AUDIT_BASE" },
		{ before: indices.install, after: indices.verify, label: "install must precede verify" },
		{ before: indices.fallowBase, after: indices.verify, label: "FALLOW_AUDIT_BASE must precede verify" },
		{ before: indices.install, after: indices.roam, label: "install must precede roam:verify" },
		{ before: indices.install, after: indices.evicting, label: "install must precede test:evicting" },
		{ before: indices.install, after: indices.prMutate, label: "install must precede mutate:changed" },
	];
	for (const pair of orderedPairs) {
		if (pair.before >= pair.after) {
			errors.push(pair.label);
		}
	}
}

function checkRequiredJobSteps(steps: readonly CiStep[], errors: string[]): void {
	const indices = locateRequiredSteps(steps);
	if (checkRequiredStepPresence(indices, errors)) {
		checkRequiredStepOrder(indices, errors);
	}
}

function checkDefaultsShell(
	label: string,
	defaults: Static<typeof defaultsSchema> | undefined,
	errors: string[],
): void {
	const shell = defaults?.run?.shell;
	if (shell !== undefined && !posixShells.has(shell)) {
		errors.push(`${label} sets non-POSIX default shell "${shell}"`);
	}
}

function checkJobHeader(jobName: string, job: CiJob, errors: string[]): void {
	if (job["runs-on"] !== "ubuntu-latest") {
		errors.push(`job "${jobName}" must run on ubuntu-latest only, got "${job["runs-on"]}"`);
	}
	if (job.if !== undefined) {
		errors.push(`job "${jobName}" must not define a job-level if condition`);
	}
	if (job.strategy !== undefined) {
		errors.push(`job "${jobName}" must not define a strategy matrix`);
	}
	if (hasDisallowedContinueOnError(job["continue-on-error"])) {
		errors.push(`job "${jobName}" must not set continue-on-error`);
	}
}

function checkJob(jobName: string, job: CiJob, validScripts: ReadonlySet<string>, errors: string[]): void {
	checkJobHeader(jobName, job, errors);
	checkDefaultsShell(`job "${jobName}"`, job.defaults, errors);
	if (job.permissions !== undefined) {
		checkWorkflowPermissions(job.permissions, errors);
	}
	for (const step of job.steps) {
		checkStepSafety(step, validScripts, errors);
	}
	checkRequiredJobSteps(job.steps, errors);
}

function checkWorkflowPermissions(permissions: Readonly<Record<string, string>>, errors: string[]): void {
	if (permissions.contents !== "read") {
		errors.push('workflow permissions must set contents: "read"');
	}
	for (const [scope, level] of Object.entries(permissions)) {
		if (level !== "read" && level !== "none") {
			errors.push(`workflow permission "${scope}" must not exceed read, got "${level}"`);
		}
	}
}

function isValidMainBranches(branches: readonly string[]): boolean {
	return branches.includes("main") && branches.every((branch) => !branch.startsWith("!"));
}

function checkWorkflowTopLevel(workflow: Static<typeof ciWorkflowSchema>, errors: string[]): void {
	if (!isValidMainBranches(workflow.on.push.branches) || !isValidMainBranches(workflow.on.pull_request.branches)) {
		errors.push("workflow must trigger on push and pull_request to main without negations");
	}
	checkWorkflowPermissions(workflow.permissions, errors);
	checkDefaultsShell("workflow", workflow.defaults, errors);
}

function validateCiWorkflow(text: string, validScripts: ReadonlySet<string>): readonly string[] {
	const workflow = parseYamlSchema(text, ciWorkflowSchema);
	const errors: string[] = [];
	checkWorkflowTopLevel(workflow, errors);
	const entries = Object.entries(workflow.jobs);
	if (entries.length === 0) {
		errors.push("workflow must define at least one job");
	}
	for (const [jobName, job] of entries) {
		checkJob(jobName, job, validScripts, errors);
	}
	return errors;
}

const repoManifests = manifestPaths(repoRoot);
const rootPackage = readJson(join(repoRoot, "package.json"), manifest);
const rootScriptSet = new Set(Object.keys(rootPackage.scripts ?? {}));

test("every dependency of every package is pinned to one version", () => {
	for (const path of repoManifests) {
		const {
			dependencies = {},
			devDependencies = {},
			peerDependencies = {},
		} = readJson(join(repoRoot, path), manifest);
		expect({ path, unpinned: unpinned({ ...dependencies, ...devDependencies, ...peerDependencies }) }).toStrictEqual({
			path,
			unpinned: [],
		});
	}
});

test("every peer dependency of every package is also its dev dependency at the same version", () => {
	for (const path of repoManifests) {
		const { devDependencies = {}, peerDependencies = {} } = readJson(join(repoRoot, path), manifest);
		expect({ path, untested: peersNotTested(peerDependencies, devDependencies) }).toStrictEqual({
			path,
			untested: [],
		});
	}
});

test("the peer check finds a peer with no dev dependency and one at another version", () => {
	const { devDependencies = {}, peerDependencies = {} } = readJson(
		join(repoRoot, "fixtures", "manifests", "peer-not-dev.json"),
		manifest,
	);
	expect(peersNotTested(peerDependencies, devDependencies)).toStrictEqual(["chord@1.4.0", "context@1.4.0"]);
});

test("the pinned check rejects ranges and tags", () => {
	expect(
		unpinned({ a: "^1.2.3", b: "~1.2.3", c: "latest", d: "npm:typescript@^7.0.0", e: "1.2.3", f: "workspace:*" }),
	).toStrictEqual(["a@^1.2.3", "b@~1.2.3", "c@latest", "d@npm:typescript@^7.0.0"]);
});

test("a package folder that holds only node_modules has no manifest to check", () => {
	const root = sandbox({
		"package.json": "package.json",
		"packages/petri-net/package.json": "packages/petri-net/package.json",
		"examples/classics/package.json": "examples/classics/package.json",
	});
	mkdirSync(join(root, "packages", "net-view", "node_modules"), { recursive: true });
	expect(manifestPaths(root)).toStrictEqual([
		"package.json",
		"packages/petri-net/package.json",
		"examples/classics/package.json",
	]);
});

test("pnpm-workspace.yaml enforces minimumReleaseAge >= 2880 while preserving allowBuilds and minimumReleaseAgeExclude, and rejects policy-weakening overrides", () => {
	const realText = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
	expect(validateWorkspaceManifest(realText)).toStrictEqual([]);
	const parsed = parseYamlSchema(realText, workspaceManifestSchema);
	expect(parsed.minimumReleaseAge).toBeGreaterThanOrEqual(2880);
	expect(parsed.allowBuilds).toStrictEqual({
		"@google/genai": false,
		esbuild: false,
		protobufjs: false,
	});
	expect([...parsed.minimumReleaseAgeExclude].sort()).toStrictEqual([...expectedReleaseAgeExclusions].sort());

	const plantedText = readFileSync(join(repoRoot, "fixtures", "manifests", "workspace-low-release-age.yaml"), "utf8");
	expect(validateWorkspaceManifest(plantedText)).toStrictEqual([
		"minimumReleaseAge must be an integer >= 2880, got 1440",
	]);
	expect(
		validateWorkspaceManifest(realText.replace(/minimumReleaseAge:\s*\d+/, "minimumReleaseAge: 2880.5")),
	).toStrictEqual(["minimumReleaseAge must be an integer >= 2880, got 2880.5"]);
	expect(() => validateWorkspaceManifest(realText.replace(/minimumReleaseAge:.*\n/, ""))).toThrow(
		/"\/minimumReleaseAge"/,
	);
	expect(() => validateWorkspaceManifest(`${realText}\ntrustLockfile: true\n`)).toThrow(/"\/trustLockfile"/);
	expect(
		validateWorkspaceManifest(
			"packages:\n  - packages/*\nallowBuilds:\n  esbuild: false\nminimumReleaseAge: 2880\nminimumReleaseAgeExclude:\n  - yaml\n  - fallow@1.2.3-..\n  - fallow@1.2.3-rc-1\n",
		),
	).toStrictEqual([
		'minimumReleaseAgeExclude entry "yaml" must be exact-version pinned',
		'minimumReleaseAgeExclude entry "fallow@1.2.3-.." must be exact-version pinned',
	]);
});

function appendStep(workflowText: string, name: string, runBody: string): string {
	const indented = runBody.replace(/\n/g, "\n              ");
	return `${workflowText}\n         - name: ${name}\n           run: |\n              ${indented}\n`;
}

function assertShellBypassCases(realCi: string): void {
	const cases: readonly { readonly snippet: string; readonly expected: readonly string[] }[] = [
		{
			snippet: "(pnpm nonexistent:script)",
			expected: ['unknown pnpm command "nonexistent:script"'],
		},
		{ snippet: "$(pnpm periodic)", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: "`pnpm periodic`", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{
			snippet: 'result="$(pnpm mutate:changed)"',
			expected: ['every "pnpm mutate:changed" step must be PR-only with env SHAs'],
		},
		{
			snippet: "result=\"$(echo ')'; pnpm periodic)\"",
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{
			snippet: "result=\"$(echo ')'; # print )\n  pnpm periodic)\"",
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{
			snippet: 'result="$(echo "$( # print ")"\n  echo ok)"; pnpm periodic)"',
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{ snippet: 'echo "a #b" && pnpm periodic', expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{
			snippet: "pnpm check & pnpm verify:e2e",
			expected: ['CI must not run manual/deferred script "pnpm verify:e2e"'],
		},
		{ snippet: "pnpm exec pnpm periodic", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{
			snippet: "pnpm exec bash -c 'pnpm periodic'",
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{ snippet: "env bash -c 'pnpm periodic'", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: "env bash -ce 'pnpm periodic'", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{
			snippet: "env bash -ce -u 'pnpm periodic'",
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{
			snippet: "env bash -ce -o pipefail 'pnpm periodic'",
			expected: ['CI must not run manual/deferred script "pnpm periodic"'],
		},
		{ snippet: "# manual \\\npnpm periodic", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: "/usr/bin/pnpm periodic", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: "pnpm --dir test periodic", expected: ['unsupported pnpm flag or missing subcommand "--dir"'] },
		{
			snippet: "pnpm -C packages/host run nonexistent:script",
			expected: ['unsupported pnpm flag or missing subcommand "-C"'],
		},
		{ snippet: "pnpm run --silent periodic", expected: ['unsupported pnpm run flag or missing script "--silent"'] },
		{ snippet: "pnpm run install", expected: ['unknown pnpm command "install"'] },
		{ snippet: "pn\\\npm periodic", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: "pnpm \\\n  periodic", expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
		{ snippet: 'pnpm "periodic"', expected: ['CI must not run manual/deferred script "pnpm periodic"'] },
	];
	for (const item of cases) {
		expect(validateCiWorkflow(appendStep(realCi, "Sneaky", item.snippet), rootScriptSet), item.snippet).toStrictEqual(
			item.expected,
		);
	}
}

function assertWorkflowOverrideRejections(realCi: string): void {
	expect(validateCiWorkflow(realCi.replace(/runs-on:\s*\S+/, "runs-on: macos-latest"), rootScriptSet)).toStrictEqual([
		'job "ci" must run on ubuntu-latest only, got "macos-latest"',
	]);
	expect(
		validateCiWorkflow(realCi.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v7"), rootScriptSet),
	).toStrictEqual(['action "actions/checkout@v7" is not SHA-pinned']);
	expect(
		validateCiWorkflow(
			realCi.replace(
				/(\s+run:\s*scripts\/run-isolated\.sh pnpm test:evicting)/,
				"\n           continue-on-error: true$1",
			),
			rootScriptSet,
		),
	).toStrictEqual(['step "Run cache eviction pass" must not set continue-on-error']);
	expect(
		validateCiWorkflow(realCi.replace("fetch-depth: 0", "fetch-depth: 0\n              Ref: main"), rootScriptSet),
	).toStrictEqual([
		"every actions/checkout step must be unconditional with fetch-depth: 0 and no ref override",
		"missing actions/checkout with fetch-depth: 0",
	]);
	expect(
		validateCiWorkflow(
			realCi.replace(
				"node-version-file: .node-version",
				"node-version-file: .node-version\n              Node-Version: '20'",
			),
			rootScriptSet,
		),
	).toStrictEqual([
		"every actions/setup-node step must be unconditional with .node-version, pnpm cache, and no node-version override",
		"missing actions/setup-node with .node-version and pnpm cache",
	]);
	expect(
		validateCiWorkflow(
			realCi.replace(/(pnpm\/action-setup@[0-9a-f]{40}.*)/, "$1\n           with:\n              Version: '9.15.4'"),
			rootScriptSet,
		),
	).toStrictEqual([
		"every pnpm/action-setup step must be unconditional with no version override",
		"missing pnpm/action-setup",
	]);
	expect(
		validateCiWorkflow(
			`${realCi}\n         - name: Extra mutate\n           run: pnpm mutate:changed\n`,
			rootScriptSet,
		),
	).toStrictEqual(['every "pnpm mutate:changed" step must be PR-only with env SHAs']);
	expect(
		validateCiWorkflow(
			realCi.replace("runs-on: ubuntu-latest", "runs-on: ubuntu-latest\n      if: github.event_name == 'push'"),
			rootScriptSet,
		),
	).toStrictEqual(['job "ci" must not define a job-level if condition']);
	expect(
		validateCiWorkflow(
			realCi.replace(
				"runs-on: ubuntu-latest",
				"runs-on: ubuntu-latest\n      permissions:\n         contents: write",
			),
			rootScriptSet,
		),
	).toStrictEqual([
		'workflow permissions must set contents: "read"',
		'workflow permission "contents" must not exceed read, got "write"',
	]);
	expect(validateCiWorkflow(`${realCi}\ndefaults:\n   run:\n      shell: pwsh\n`, rootScriptSet)).toStrictEqual([
		'workflow sets non-POSIX default shell "pwsh"',
	]);
	expect(
		validateCiWorkflow(realCi.replace("branches: [main]", "branches: [main, '!main']"), rootScriptSet),
	).toStrictEqual(["workflow must trigger on push and pull_request to main without negations"]);
	expect(validateCiWorkflow(realCi.replace("git cat-file -e", "echo git cat-file -e"), rootScriptSet)).toStrictEqual([
		"missing FALLOW_AUDIT_BASE commit-existence step",
	]);
	expect(validateCiWorkflow(realCi.replace("shell: bash", "shell: sh"), rootScriptSet)).toStrictEqual([
		"missing FALLOW_AUDIT_BASE commit-existence step",
	]);
	expect(() =>
		validateCiWorkflow(realCi.replace(/\n\s*pull_request:\n\s*branches:\s*\[main\]/, ""), rootScriptSet),
	).toThrow(/"\/on\/pull_request"/);
}

function runFallowBaseStep(stepRun: string, cwd: string, env: Readonly<Record<string, string>>): string {
	const githubEnv = join(cwd, ".github-env-out");
	writeFileSync(githubEnv, "", "utf8");
	execFileSync("bash", ["-e", "-c", stepRun], {
		cwd,
		env: { ...childEnv(cwd), ...env, GITHUB_ENV: githubEnv },
		encoding: "utf8",
	});
	return readFileSync(githubEnv, "utf8").trim();
}

function commitFileInSandbox(gitRoot: string, filename: string, content: string, message: string): string {
	writeFileSync(join(gitRoot, filename), content, "utf8");
	execFileSync("git", ["add", "--all"], { cwd: gitRoot, env: childEnv(gitRoot) });
	execFileSync(
		"git",
		[
			"-c",
			"user.name=gate",
			"-c",
			"user.email=gate@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			message,
		],
		{ cwd: gitRoot, env: childEnv(gitRoot) },
	);
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: gitRoot, env: childEnv(gitRoot), encoding: "utf8" }).trim();
}

function createThreeCommitGitSandbox(): {
	readonly gitRoot: string;
	readonly firstSha: string;
	readonly secondSha: string;
} {
	const gitRoot = sandbox({ "a.txt": ".node-version" });
	commitBaseline(gitRoot);
	const firstSha = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: gitRoot,
		env: childEnv(gitRoot),
		encoding: "utf8",
	}).trim();
	const secondSha = commitFileInSandbox(gitRoot, "b.txt", "2\n", "second");
	commitFileInSandbox(gitRoot, "c.txt", "3\n", "third");
	return { gitRoot, firstSha, secondSha };
}

function requireFallowStep(realCi: string): {
	readonly stepRun: string;
	readonly vars: { readonly eventVar: string; readonly prBaseVar: string; readonly pushBeforeVar: string };
} {
	const ciJob = parseYamlSchema(realCi, ciWorkflowSchema).jobs.ci;
	const fallowStep = ciJob?.steps.find((step) => step.id === "audit-base");
	if (fallowStep === undefined) {
		throw new Error("expected audit-base step");
	}
	const vars = resolveFallowEnvVars(fallowStep.env);
	if (fallowStep.run === undefined || vars === undefined) {
		throw new Error("expected audit-base step with run script and env bindings");
	}
	return { stepRun: fallowStep.run, vars };
}

function verifyFallowBaseStepBehavior(realCi: string): void {
	const { stepRun, vars } = requireFallowStep(realCi);
	const { gitRoot, firstSha, secondSha } = createThreeCommitGitSandbox();
	expect(
		runFallowBaseStep(stepRun, gitRoot, {
			[vars.eventVar]: "pull_request",
			[vars.prBaseVar]: firstSha,
			[vars.pushBeforeVar]: "0000000000000000000000000000000000000000",
		}),
	).toBe(`FALLOW_AUDIT_BASE=${firstSha}`);
	expect(
		runFallowBaseStep(stepRun, gitRoot, {
			[vars.eventVar]: "push",
			[vars.prBaseVar]: "",
			[vars.pushBeforeVar]: firstSha,
		}),
	).toBe(`FALLOW_AUDIT_BASE=${firstSha}`);
	expect(
		runFallowBaseStep(stepRun, gitRoot, {
			[vars.eventVar]: "push",
			[vars.prBaseVar]: "",
			[vars.pushBeforeVar]: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
		}),
	).toBe(`FALLOW_AUDIT_BASE=${secondSha}`);
}

test(".github/workflows/ci.yml runs isolated verify, roam:verify, test:evicting, and PR-only mutate:changed on ubuntu-latest with SHA-pinned actions and valid pnpm scripts, and rejects planted or bypassed workflows", () => {
	expect(readFileSync(join(repoRoot, ".node-version"), "utf8").trim()).toBe("26.15.1");
	expect(rootPackage.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);

	const realCi = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
	expect(validateCiWorkflow(realCi, rootScriptSet)).toStrictEqual([]);

	const plantedCi = readFileSync(join(repoRoot, "fixtures", "manifests", "ci-bad-script.yml"), "utf8");
	expect(validateCiWorkflow(plantedCi, rootScriptSet)).toStrictEqual([
		'unknown pnpm command "nonexistent:script"',
		"missing scripts/run-isolated.sh pnpm roam:verify",
	]);

	assertShellBypassCases(realCi);
	assertWorkflowOverrideRejections(realCi);
	verifyFallowBaseStepBehavior(realCi);
});
