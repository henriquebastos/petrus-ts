/**
 * Docs describe this repository as it is now, in small files that an agent can read whole. This script checks:
 * - each Markdown file (except active handoff.md) has at most `wordLimit` words;
 * - no text file names a place outside the repository (a home directory or the outside discussion notes);
 * - no inline path, Markdown link/image/definition (parsed with CommonMark via `mdast-util-from-markdown`),
 *   symlink target, or code `// path` reference resolves outside the repository root (both lexically and
 *   segment-by-segment physically via `realpathSync.native`);
 * - each repository path that a Markdown file names exists (skipped for handoff.md and `.agents/prompts/`);
 * - each quoted text that a Markdown file cites from a file, written `path` "text", is in that file. A citation
 *   may wrap to the next line of its paragraph, cross hard breaks, contain inline backticks, use multi-backtick
 *   spans, and list more texts: `path` "one", "two" and "three". Unresolved path-like tokens fail silently never;
 * - each fenced `ts` code block compiles independently against `tsconfig.base.json` with `noUnusedLocals: false`
 *   and `moduleDetection: Force`, resolving modules relative to its owning workspace directory (skipped on
 *   `ts excerpt` and when `--skip-ts` is passed).
 *
 * `docs/spec.md` and `docs/<feature>/spec.md` are ignored completely; `packages/<pkg>/docs/spec.md` remain checked.
 * `fixtures/` (planted defects) and the generated API reports are not checked. Run from the repository root
 * (the gate test runs it from a sandbox copy).
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import ts from "typescript";

const wordLimit = 1500;
const maxSymlinkHops = 16;
const skippedDirectories = new Set([
	"node_modules",
	".git",
	"coverage",
	"reports",
	".stryker-tmp",
	".fallow",
	"fixtures",
]);
const textFile = /\.(md|ts|js|cjs|mjs|json|jsonc|yaml|yml)$/;
const outsidePlaces = [/\bconduits?\b/i, /obsidian:\/\//i, /\/Users\//, /\/vault\//i];
const explicitRelativeStart = /^(?:\.\.(?:\/+|$)|\.\/+)/;
const parentSegment = /(?:^|\/)\.\.(?:\/|$)/;
const repoRelativePath =
	/^\.?[\p{L}\p{N}\p{M}_@-][\p{L}\p{N}\p{M}_.@+[\]()-]*?(?:\/+(?:\.\.?|[\p{L}\p{N}\p{M}_.@+[\]()-]+))*\/?$/u;
const fileName = /^\.?[^.]+.*\.(md|ts|tsx|js|jsx|cjs|mjs|json|jsonc|yaml|yml)$/;
const ignoredSpec = /^docs\/(?:[^/]+\/)?spec\.md$/;
const handoffDoc = /(?:^|\/)handoff\.md$/;
const promptPrefix = ".agents/prompts/";
const urlScheme = /^[a-z][a-z0-9+.-]*:/i;
const citationFollowing = /^(?:\\?\s)+("[^"]+"(?:,?(?:\\?\s)+(?:and(?:\\?\s)+)?"[^"]+")*)/;
const self = toPosix(relative(process.cwd(), import.meta.filename));
const repoRoot = resolve(".");
const realRepoRoot = realpathSync.native(repoRoot);

type MdRoot = ReturnType<typeof fromMarkdown>;
type MdChild<T> = T extends { readonly children: readonly (infer C)[] } ? C : never;
type MdLevel1 = MdChild<MdRoot>;
type MdLevel2 = MdChild<MdLevel1>;
type MdLevel3 = MdChild<MdLevel2>;
type MdLevel4 = MdChild<MdLevel3>;
type MdNode = MdRoot | MdLevel1 | MdLevel2 | MdLevel3 | MdLevel4;
type Ref = { readonly text: string; readonly link: boolean; readonly line: number };
type ResolvedRef =
	| { readonly kind: "none" }
	| { readonly kind: "outside" }
	| { readonly kind: "inside"; readonly target: string };
type TsSnippet = { readonly file: string; readonly startLine: number; readonly code: string };
type AssignedSnippet = TsSnippet & { readonly virtualPath: string };
type DocFlags = { readonly checkWords: boolean; readonly checkMissing: boolean; readonly checkTs: boolean };
type CheckResult = { readonly problems: readonly string[]; readonly snippets: readonly TsSnippet[] };
type ScanState = {
	readonly file: string;
	readonly source: string;
	readonly flags: DocFlags;
	readonly problems: string[];
	readonly snippets: TsSnippet[];
};

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function docFlags(file: string, skipTs: boolean): DocFlags {
	const handoff = handoffDoc.test(file);
	const prompt = file.startsWith(promptPrefix);
	return { checkWords: !handoff, checkMissing: !handoff && !prompt, checkTs: !skipTs };
}

/** Planted defects, tool output and the generated API reports are not docs. */
function checkedDirectory(path: string, name: string): boolean {
	return !skippedDirectories.has(name) && !toPosix(path).endsWith("/api");
}

function checkedFile(name: string): boolean {
	return textFile.test(name) && name !== "pnpm-lock.yaml";
}

/** Every regular text file under `directory` (symlinks excluded), as a path relative to the root. */
function textFiles(directory: string): readonly string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			return checkedDirectory(path, entry.name) ? textFiles(path) : [];
		}
		return entry.isFile() && checkedFile(entry.name) ? [path] : [];
	});
}

/** `packages/x/` or `examples/x/` for a file in a package, so a package doc can name `src/index.ts`. */
function packageRoot(file: string): string | undefined {
	return /^(packages|examples)\/[^/]+\//.exec(file)?.[0];
}

function isAbsolutePosixPath(text: string): boolean {
	if (!text.startsWith("/") || /^\/+$/.test(text)) {
		return false;
	}
	return !text.startsWith("// ") && !/^\/\^.*\$\/?$/.test(text);
}

function isRelativeOrParentPath(text: string): boolean {
	return explicitRelativeStart.test(text) || parentSegment.test(text);
}

/** A path with folders, or a bare file name. A scoped package name (`@petrus/x`) without `..` is not a path. */
function looksLikePath(text: string): boolean {
	if (isRelativeOrParentPath(text)) {
		return true;
	}
	if (text.startsWith("@")) {
		return false;
	}
	return repoRelativePath.test(text) && (text.includes("/") || fileName.test(text));
}

function isInsideRoot(root: string, absTarget: string): boolean {
	const rel = toPosix(relative(root, absTarget));
	return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function tryLstat(path: string): ReturnType<typeof lstatSync> | undefined {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function realOrSame(path: string): string {
	return existsSync(path) ? realpathSync.native(path) : path;
}

function stepSegment(current: string, segment: string, hops: number): { readonly path: string; readonly hops: number } {
	if (segment === "..") {
		return { path: dirname(realOrSame(current)), hops };
	}
	const next = join(current, segment);
	const stat = tryLstat(next);
	if (stat?.isSymbolicLink() === true) {
		if (hops >= maxSymlinkHops) {
			return { path: dirname(realRepoRoot), hops: hops + 1 };
		}
		return resolveSegments(dirname(next), readlinkSync(next), hops + 1);
	}
	return { path: realOrSame(next), hops };
}

function resolveSegments(
	baseDir: string,
	rawPath: string,
	hops: number,
): { readonly path: string; readonly hops: number } {
	const normalized = toPosix(rawPath);
	const start = normalized.startsWith("/") ? "/" : realOrSame(baseDir);
	const segments = normalized.split("/").filter((part) => part !== "" && part !== ".");
	let state = { path: start, hops };
	for (const segment of segments) {
		state = stepSegment(state.path, segment, state.hops);
		if (state.hops > maxSymlinkHops) {
			return state;
		}
	}
	return state;
}

function classifyFrom(baseDir: string, rawPath: string): ResolvedRef {
	if (!isInsideRoot(repoRoot, resolve(baseDir, rawPath))) {
		return { kind: "outside" };
	}
	const physical = resolveSegments(baseDir, rawPath, 0);
	if (physical.hops > maxSymlinkHops || !isInsideRoot(realRepoRoot, physical.path)) {
		return { kind: "outside" };
	}
	return { kind: "inside", target: physical.path };
}

/** The doc's package root or the repository root, whichever holds the path's first segment. */
function rootHolding(file: string, path: string): string | undefined {
	const first = path.split("/", 1)[0] ?? path;
	return [packageRoot(file), ""].find((root) => root !== undefined && existsSync(join(root, first)));
}

function resolveNonRelative(file: string, text: string): ResolvedRef {
	const root = rootHolding(file, text);
	if (root !== undefined) {
		return classifyFrom(resolve(repoRoot, root), text);
	}
	if (text.includes("/")) {
		const lexicalInside = isInsideRoot(repoRoot, resolve(repoRoot, text));
		const physicalInside = isInsideRoot(realRepoRoot, resolveSegments(repoRoot, text, 0).path);
		return lexicalInside && physicalInside ? { kind: "none" } : { kind: "outside" };
	}
	return classifyFrom(repoRoot, text);
}

function decodeAsciiPercent(run: string): string {
	return run.replaceAll(/%[0-7][0-9a-f]/gi, (hex) => String.fromCharCode(Number.parseInt(hex.slice(1), 16)));
}

function safeDecode(text: string): string {
	return text.replaceAll(/(?:%[0-9a-f]{2})+/gi, (run) => {
		try {
			return decodeURIComponent(run);
		} catch {
			return decodeAsciiPercent(run);
		}
	});
}

function resolveFileAuthority(rest: string): ResolvedRef {
	const slash = rest.indexOf("/");
	const authority = safeDecode(slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
	if (authority !== "" && authority !== "localhost") {
		return { kind: "outside" };
	}
	return classifyFrom("/", slash === -1 ? "/" : safeDecode(rest.slice(slash)));
}

function resolveFileUrl(file: string, afterScheme: string): ResolvedRef {
	const normalized = afterScheme.replaceAll("\\", "/");
	if (normalized.startsWith("//")) {
		return resolveFileAuthority(normalized.slice(2));
	}
	return classifyFrom(resolve(repoRoot, dirname(file)), safeDecode(normalized));
}

function resolvePathLink(file: string, pathOnly: string): ResolvedRef {
	if (/^file:/i.test(pathOnly)) {
		return resolveFileUrl(file, pathOnly.slice("file:".length));
	}
	if (urlScheme.test(pathOnly)) {
		return { kind: "none" };
	}
	return classifyFrom(resolve(repoRoot, dirname(file)), safeDecode(pathOnly));
}

function resolveLinkReference(file: string, raw: string): ResolvedRef {
	if (raw === "" || raw.startsWith("#")) {
		return { kind: "none" };
	}
	return resolvePathLink(file, raw.split(/[?#]/, 1)[0] ?? "");
}

function isSpaceRepoPathCandidate(text: string): boolean {
	return !text.startsWith("/") && text.includes("/") && text.includes(" ");
}

function shouldKeepSpaceClassification(
	root: string,
	text: string,
	classified: ResolvedRef,
	codeComment: boolean,
): boolean {
	return classified.kind === "outside" || codeComment || tryLstat(resolve(repoRoot, root, text)) !== undefined;
}

function resolveSpacePath(file: string, text: string, codeComment: boolean): ResolvedRef | undefined {
	if (!isSpaceRepoPathCandidate(text)) {
		return undefined;
	}
	const root = rootHolding(file, text);
	if (root === undefined) {
		return undefined;
	}
	const classified = classifyFrom(resolve(repoRoot, root), text);
	return shouldKeepSpaceClassification(root, text, classified, codeComment) ? classified : undefined;
}

function isExecutableCommandPath(base: string, firstToken: string): boolean {
	const full = resolve(base, firstToken);
	if (!existsSync(full) || !statSync(full).isFile()) {
		return false;
	}
	return firstToken.startsWith("./node_modules/.bin/") || classifyFrom(base, firstToken).kind === "inside";
}

function isRelativeShellCommand(file: string, text: string, codeComment: boolean): boolean {
	const space = text.indexOf(" ");
	if (codeComment || space === -1 || parentSegment.test(text)) {
		return false;
	}
	const base = resolve(repoRoot, dirname(file));
	return tryLstat(resolve(base, text)) === undefined && isExecutableCommandPath(base, text.slice(0, space));
}

function resolveRelativeInline(file: string, text: string, codeComment: boolean): ResolvedRef {
	return isRelativeShellCommand(file, text, codeComment)
		? { kind: "none" }
		: classifyFrom(resolve(repoRoot, dirname(file)), text);
}

function resolveInlineReference(file: string, text: string, codeComment: boolean): ResolvedRef {
	if (isAbsolutePosixPath(text)) {
		return classifyFrom("/", text);
	}
	if (explicitRelativeStart.test(text)) {
		return resolveRelativeInline(file, text, codeComment);
	}
	const spacePath = resolveSpacePath(file, text, codeComment);
	if (spacePath !== undefined) {
		return spacePath;
	}
	return looksLikePath(text) ? resolveNonRelative(file, text) : { kind: "none" };
}

function resolveReference(file: string, text: string, link: boolean, codeComment = false): ResolvedRef {
	return link ? resolveLinkReference(file, text) : resolveInlineReference(file, text, codeComment);
}

function wordProblems(file: string, content: string): readonly string[] {
	const words = content.split(/\s+/).filter((word) => word !== "").length;
	return words > wordLimit ? [`${file} has ${String(words)} words, limit ${String(wordLimit)}`] : [];
}

function outsideProblems(file: string, lines: readonly string[]): readonly string[] {
	return lines.flatMap((line, index) =>
		outsidePlaces.some((place) => place.test(line))
			? [`${file}:${String(index + 1)} names a place outside the repository`]
			: [],
	);
}

function isMissingInside(checkMissing: boolean, resolved: ResolvedRef): boolean {
	return checkMissing && resolved.kind === "inside" && !existsSync(resolved.target);
}

function checkRef(state: ScanState, ref: Ref, codeComment = false): void {
	const resolved = resolveReference(state.file, ref.text, ref.link, codeComment);
	if (resolved.kind === "outside") {
		state.problems.push(`${state.file}:${String(ref.line)} names ${ref.text}, which resolves outside the repository`);
		return;
	}
	if (isMissingInside(state.flags.checkMissing, resolved)) {
		state.problems.push(`${state.file}:${String(ref.line)} names ${ref.text}, which does not exist`);
	}
}

function insideCitationError(
	file: string,
	line: string,
	path: string,
	target: string,
	quote: string,
	checkMissing: boolean,
): string | undefined {
	if (!existsSync(target)) {
		return checkMissing ? undefined : `${file}:${line} cites "${quote}", but ${path} does not exist`;
	}
	if (!statSync(target).isFile()) {
		return `${file}:${line} cites "${quote}", but ${path} is not a file`;
	}
	return readFileSync(target, "utf8").includes(quote)
		? undefined
		: `${file}:${line} cites "${quote}", which ${path} does not contain`;
}

function citationTargetError(
	file: string,
	line: string,
	path: string,
	quote: string,
	checkMissing: boolean,
): string | undefined {
	const ref = resolveReference(file, path, false);
	if (ref.kind === "outside") {
		return undefined;
	}
	if (ref.kind === "none") {
		const isCitationPath = looksLikePath(path) || fileName.test(path);
		return isCitationPath ? `${file}:${line} cites "${quote}", but ${path} cannot be resolved` : undefined;
	}
	return insideCitationError(file, line, path, ref.target, quote, checkMissing);
}

function nodeStartLine(node: {
	readonly position?: { readonly start: { readonly line: number } } | undefined;
}): number {
	return node.position?.start.line ?? 1;
}

function checkQuotedRawMatch(
	state: ScanState,
	path: string,
	cleaned: string,
	endLine: number,
	offset: number,
	rawQuote: string,
): void {
	const quote = rawQuote.replaceAll(/\s+/g, " ");
	const lineOffset = cleaned.slice(0, offset).split("\n").length - 1;
	const error = citationTargetError(state.file, String(endLine + lineOffset), path, quote, state.flags.checkMissing);
	if (error !== undefined) {
		state.problems.push(error);
	}
}

function checkRawCitationTail(state: ScanState, path: string, rawTail: string, endLine: number): void {
	const cleaned = rawTail.replaceAll(/\n[ \t]*(?:>[ \t]?)+/g, "\n");
	const match = citationFollowing.exec(cleaned);
	if (match?.[1] === undefined) {
		return;
	}
	const list = match[1];
	const listOffset = match[0].length - list.length;
	for (const quoted of list.matchAll(/"([^"]+)"/g)) {
		checkQuotedRawMatch(state, path, cleaned, endLine, listOffset + quoted.index, quoted[1] ?? "");
	}
}

function checkCodeComments(state: ScanState, value: string, bodyStart: number): void {
	value.split("\n").forEach((bodyLine, index) => {
		const comment = /^\s*\/\/\s+(.+?)\s*$/.exec(bodyLine);
		if (comment?.[1] !== undefined) {
			checkRef(state, { text: comment[1], link: false, line: bodyStart + index }, true);
		}
	});
}

function codeBodyStartLine(source: string, startLine: number, startOffset: number | undefined): number {
	const startChar = startOffset === undefined ? undefined : source[startOffset];
	return startChar === "`" || startChar === "~" ? startLine + 1 : startLine;
}

function shouldCompileTs(checkTs: boolean, lang: string | null | undefined, meta: string | null | undefined): boolean {
	return checkTs && lang === "ts" && (meta ?? "").trim() !== "excerpt";
}

function checkCodeBlock(state: ScanState, node: Extract<MdNode, { readonly type: "code" }>): void {
	const startLine = nodeStartLine(node);
	const bodyStart = codeBodyStartLine(state.source, startLine, node.position?.start.offset);
	checkCodeComments(state, node.value, bodyStart);
	if (shouldCompileTs(state.flags.checkTs, node.lang, node.meta)) {
		state.snippets.push({ file: state.file, startLine, code: node.value });
	}
}

function checkInlineCodeCitation(
	state: ScanState,
	child: Extract<MdNode, { readonly type: "inlineCode" }>,
	parentEndOffset: number | undefined,
): void {
	const end = child.position?.end;
	if (end?.offset === undefined || parentEndOffset === undefined) {
		return;
	}
	checkRawCitationTail(state, child.value, state.source.slice(end.offset, parentEndOffset), end.line);
}

function visitChildren(state: ScanState, children: readonly MdNode[], parentEndOffset: number | undefined): void {
	for (const child of children) {
		if (child.type === "inlineCode") {
			checkInlineCodeCitation(state, child, parentEndOffset);
		}
		visitNode(state, child);
	}
}

function isUrlTargetNode(node: MdNode): node is Extract<MdNode, { readonly type: "link" | "image" | "definition" }> {
	return node.type === "link" || node.type === "image" || node.type === "definition";
}

function visitLeafNode(state: ScanState, node: MdNode): void {
	if (node.type === "inlineCode") {
		checkRef(state, { text: node.value, link: false, line: nodeStartLine(node) });
		return;
	}
	if (node.type === "code") {
		checkCodeBlock(state, node);
		return;
	}
	if (isUrlTargetNode(node)) {
		checkRef(state, { text: node.url, link: true, line: nodeStartLine(node) });
	}
}

function visitNode(state: ScanState, node: MdNode): void {
	visitLeafNode(state, node);
	if ("children" in node) {
		visitChildren(state, node.children, node.position?.end.offset);
	}
}

function formatTsDiagnostic(snippet: AssignedSnippet, diagnostic: ts.Diagnostic): string {
	const pos =
		diagnostic.file !== undefined && diagnostic.start !== undefined
			? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line
			: 0;
	const line = snippet.startLine + 1 + pos;
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
	return `${snippet.file}:${String(line)} TS${String(diagnostic.code)}: ${message}`;
}

function formatGlobalDiagnostic(diagnostic: ts.Diagnostic): string {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
	return `tsconfig.base.json:1 TS${String(diagnostic.code)}: ${message}`;
}

function loadBaseCompilerOptions(): ts.CompilerOptions {
	const configPath = join(repoRoot, "tsconfig.base.json");
	const configFile = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
	if (configFile.error !== undefined) {
		throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, " "));
	}
	const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, repoRoot);
	const fatal = parsed.errors.filter((error) => error.code !== 18003);
	if (fatal.length > 0) {
		throw new Error(fatal.map((error) => ts.flattenDiagnosticMessageText(error.messageText, " ")).join("\n"));
	}
	return { ...parsed.options, noEmit: true, noUnusedLocals: false, moduleDetection: ts.ModuleDetectionKind.Force };
}

function createSingleSnippetHost(options: ts.CompilerOptions, snippet: AssignedSnippet): ts.CompilerHost {
	const base = ts.createCompilerHost(options);
	const targetKey = base.getCanonicalFileName(snippet.virtualPath);
	const isTarget = (fileName: string): boolean => base.getCanonicalFileName(fileName) === targetKey;
	return {
		...base,
		fileExists: (fileName) => isTarget(fileName) || base.fileExists(fileName),
		readFile: (fileName) => (isTarget(fileName) ? snippet.code : base.readFile(fileName)),
		getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
			isTarget(fileName)
				? ts.createSourceFile(fileName, snippet.code, languageVersion, true)
				: base.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile),
	};
}

function checkOneSnippet(
	options: ts.CompilerOptions,
	snippet: AssignedSnippet,
): { readonly globals: readonly string[]; readonly file: readonly string[] } {
	const host = createSingleSnippetHost(options, snippet);
	const program = ts.createProgram([snippet.virtualPath], options, host);
	const sourceFile = program.getSourceFile(snippet.virtualPath);
	if (sourceFile === undefined) {
		return {
			globals: [],
			file: [`${snippet.file}:${String(snippet.startLine)} failed to load fenced TypeScript snippet`],
		};
	}
	const globals = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()].map(formatGlobalDiagnostic);
	const file = [
		...program.getSyntacticDiagnostics(sourceFile),
		...program.getSemanticDiagnostics(sourceFile),
		...program.getDeclarationDiagnostics(sourceFile),
	].map((diagnostic) => formatTsDiagnostic(snippet, diagnostic));
	return { globals, file };
}

function snippetProblems(snippets: readonly TsSnippet[]): readonly string[] {
	if (snippets.length === 0) {
		return [];
	}
	const options = loadBaseCompilerOptions();
	const globals = new Set<string>();
	const fileProblems: string[] = [];
	snippets.forEach((snippet, index) => {
		const assigned: AssignedSnippet = {
			...snippet,
			virtualPath: join(
				repoRoot,
				packageRoot(snippet.file) ?? "",
				`__doc_snippet_${String(index)}_${String(snippet.startLine)}.ts`,
			),
		};
		const result = checkOneSnippet(options, assigned);
		for (const item of result.globals) {
			globals.add(item);
		}
		fileProblems.push(...result.file);
	});
	return [...globals, ...fileProblems];
}

function checkMarkdown(file: string, content: string, normalized: string, skipTs: boolean): CheckResult {
	const flags = docFlags(file, skipTs);
	const state: ScanState = { file, source: normalized, flags, problems: [], snippets: [] };
	visitNode(state, fromMarkdown(normalized));
	const words = flags.checkWords ? wordProblems(file, content) : [];
	return { problems: [...words, ...state.problems], snippets: state.snippets };
}

function checkFile(file: string, skipTs: boolean): CheckResult {
	const markdown = file.endsWith(".md");
	if (markdown && ignoredSpec.test(file)) {
		return { problems: [], snippets: [] };
	}
	const content = readFileSync(file, "utf8");
	const normalized = content
		.replace(/^\uFEFF/, "")
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n");
	const outside = file === self ? [] : outsideProblems(file, normalized.split("\n"));
	if (!markdown) {
		return { problems: outside, snippets: [] };
	}
	const checkedDoc = checkMarkdown(file, content, normalized, skipTs);
	return { problems: [...outside, ...checkedDoc.problems], snippets: checkedDoc.snippets };
}

function parseArgs(argv: readonly string[]): { readonly skipTs: boolean } {
	const unknown = argv.filter((arg) => arg !== "--skip-ts");
	if (unknown.length > 0) {
		throw new Error(`Unknown option(s): ${unknown.join(", ")}`);
	}
	return { skipTs: argv.includes("--skip-ts") };
}

const { skipTs } = parseArgs(process.argv.slice(2));
const checked = textFiles(".")
	.map((file) => toPosix(relative(".", file)))
	.map((file) => checkFile(file, skipTs));
const found = [
	...checked.flatMap((entry) => entry.problems),
	...snippetProblems(checked.flatMap((entry) => entry.snippets)),
].sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
if (found.length > 0) {
	console.error(found.join("\n"));
	console.error(`${String(found.length)} docs problem(s).`);
	process.exitCode = 1;
}
