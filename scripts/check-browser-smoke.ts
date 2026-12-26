/**
 * Browser portability smoke check (`esbuild`). Bundles all 11 browser-portable package entry points in a single
 * multi-entry ESM browser build (`write: false`, `metafile: true`, zero externals) so transitive `node_modules/`
 * imports of Node builtins — both unguarded and guarded (`try { require("node:fs") } catch {}`) — fail with
 * per-entry attribution. When the multi-entry build fails, each entry is built individually to attribute every
 * offending workspace entry point, dependency file, and Node builtin, preserving combined-build errors whenever
 * individual builds succeed.
 * Usage: node scripts/check-browser-smoke.ts
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";
import type { Static } from "@earendil-works/pi-schema";
import { arr, compile, nul, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import * as esbuild from "esbuild";

/** The 11 browser-portable workspace entry points barred from reaching Node builtins. */
export const browserPortableEntries: readonly string[] = [
	"packages/petri-net/src/index.ts",
	"packages/net-analysis/src/index.ts",
	"packages/net-text/src/index.ts",
	"packages/net-play/src/index.ts",
	"packages/net-check/src/index.ts",
	"packages/runtime/src/index.ts",
	"packages/drivers/src/index.ts",
	"packages/net-view-model/src/index.ts",
	"packages/net-layout/src/index.ts",
	"packages/runtime-replay/src/index.ts",
	"packages/net-viewer-react/src/index.ts",
];

const PROBE_PREFIX = "petrus-builtin-probe:";

const buildMessageSchema = obj(
	{
		text: str(),
		location: opt(
			union([
				nul(),
				obj(
					{
						file: str(),
						line: num(),
						column: num(),
					},
					{ open: true },
				),
			]),
		),
	},
	{ open: true },
);

type BuildMessage = Static<typeof buildMessageSchema>;

const validateBuildFailure = compile(obj({ errors: arr(buildMessageSchema) }, { open: true }));

type BuildOutcome =
	| { readonly ok: true; readonly metafile: esbuild.Metafile }
	| { readonly ok: false; readonly errors: readonly BuildMessage[] };

type InputBuiltinHit = {
	readonly inputFile: string;
	readonly emittedPath: string;
	readonly display: string;
};

async function bundleEntries(
	workingDir: string,
	entries: readonly string[],
	plugins: readonly esbuild.Plugin[] = [],
): Promise<BuildOutcome> {
	try {
		const result = await esbuild.build({
			absWorkingDir: workingDir,
			entryPoints: [...entries],
			bundle: true,
			platform: "browser",
			format: "esm",
			write: false,
			outdir: "out",
			metafile: true,
			logLevel: "silent",
			...(plugins.length > 0 ? { plugins: [...plugins] } : {}),
		});
		return { ok: true, metafile: result.metafile };
	} catch (error) {
		const parsed = validateBuildFailure.validate(error);
		if (parsed.ok) {
			return { ok: false, errors: parsed.value.errors };
		}
		throw error;
	}
}

function normalizeEntryPath(workingDir: string, entry: string): string {
	const resolved = resolve(workingDir, entry);
	const target = existsSync(resolved) ? realpathSync(resolved) : resolved;
	return relative(workingDir, target).replaceAll("\\", "/");
}

function emittedExternalBuiltins(output: esbuild.Metafile["outputs"][string]): ReadonlySet<string> {
	const builtins = new Set<string>();
	for (const imp of output.imports) {
		if (imp.external === true && isBuiltin(imp.path)) {
			builtins.add(imp.path);
		}
	}
	return builtins;
}

function matchingEmittedBuiltin(
	imp: esbuild.Metafile["inputs"][string]["imports"][number],
	emitted: ReadonlySet<string>,
): { readonly emittedPath: string; readonly display: string } | undefined {
	if (imp.external !== true) {
		return undefined;
	}
	const display = imp.original ?? imp.path;
	if (emitted.has(imp.path)) {
		return { emittedPath: imp.path, display };
	}
	if (emitted.has(display)) {
		return { emittedPath: display, display };
	}
	return undefined;
}

function collectFileCandidateHits(
	inputFile: string,
	imports: readonly esbuild.Metafile["inputs"][string]["imports"][number][],
	emitted: ReadonlySet<string>,
): readonly InputBuiltinHit[] {
	const hits: InputBuiltinHit[] = [];
	for (const imp of imports) {
		const hit = matchingEmittedBuiltin(imp, emitted);
		if (hit !== undefined) {
			hits.push({ inputFile, emittedPath: hit.emittedPath, display: hit.display });
		}
	}
	return hits;
}

function collectCandidateHits(
	output: esbuild.Metafile["outputs"][string],
	metafile: esbuild.Metafile,
	emitted: ReadonlySet<string>,
): readonly InputBuiltinHit[] {
	const hits: InputBuiltinHit[] = [];
	for (const inputFile of Object.keys(output.inputs)) {
		const imports = metafile.inputs[inputFile]?.imports;
		if (imports !== undefined) {
			hits.push(...collectFileCandidateHits(inputFile, imports, emitted));
		}
	}
	return hits;
}

type ProbeCandidate = {
	readonly inputFile: string;
	readonly builtins: ReadonlySet<string>;
};

function stripQueryHash(filePath: string): string {
	const cut = filePath.search(/[?#]/);
	return cut === -1 ? filePath : filePath.slice(0, cut);
}

function buildProbeCandidates(hits: readonly InputBuiltinHit[]): readonly ProbeCandidate[] {
	const byFile = new Map<string, Set<string>>();
	for (const hit of hits) {
		const set = byFile.get(hit.inputFile) ?? new Set<string>();
		set.add(hit.emittedPath);
		set.add(hit.display);
		byFile.set(hit.inputFile, set);
	}
	return [...byFile.entries()].map(([inputFile, builtins]) => ({ inputFile, builtins }));
}

function indexProbeCandidates(
	workingDir: string,
	candidates: readonly ProbeCandidate[],
): ReadonlyMap<string, readonly number[]> {
	const byPath = new Map<string, number[]>();
	candidates.forEach((candidate, index) => {
		const key = normalizeEntryPath(workingDir, stripQueryHash(candidate.inputFile));
		const list = byPath.get(key) ?? [];
		list.push(index);
		byPath.set(key, list);
	});
	return byPath;
}

function findMatchingCandidateId(
	ids: readonly number[] | undefined,
	candidates: readonly ProbeCandidate[],
	specifier: string,
): number | undefined {
	return ids?.find((id) => candidates[id]?.builtins.has(specifier) === true);
}

const loaderByExtension: Readonly<Record<string, esbuild.Loader>> = {
	".tsx": "tsx",
	".ts": "ts",
	".mts": "ts",
	".cts": "ts",
	".jsx": "jsx",
};

function loaderForPath(filePath: string): esbuild.Loader {
	return loaderByExtension[extname(filePath).toLowerCase()] ?? "js";
}

function fullCandidateKey(workingDir: string, filePath: string, suffix: string): string {
	return `${normalizeEntryPath(workingDir, filePath)}${suffix}`;
}

function indexCandidatesByFullKey(
	workingDir: string,
	candidates: readonly ProbeCandidate[],
): ReadonlyMap<string, number> {
	const map = new Map<string, number>();
	candidates.forEach((candidate, index) => {
		const cut = candidate.inputFile.search(/[?#]/);
		const base = cut === -1 ? candidate.inputFile : candidate.inputFile.slice(0, cut);
		const suffix = cut === -1 ? "" : candidate.inputFile.slice(cut);
		map.set(fullCandidateKey(workingDir, base, suffix), index);
	});
	return map;
}

function resolveCandidateId(
	args: esbuild.OnResolveArgs,
	workingDir: string,
	candidates: readonly ProbeCandidate[],
	indexByPath: ReadonlyMap<string, readonly number[]>,
): number | undefined {
	if (typeof args.pluginData === "number") {
		return candidates[args.pluginData]?.builtins.has(args.path) === true ? args.pluginData : undefined;
	}
	const importerKey = normalizeEntryPath(workingDir, stripQueryHash(args.importer));
	return findMatchingCandidateId(indexByPath.get(importerKey), candidates, args.path);
}

function buildProbePlugin(
	workingDir: string,
	candidates: readonly ProbeCandidate[],
	indexByPath: ReadonlyMap<string, readonly number[]>,
): esbuild.Plugin {
	const byFullKey = indexCandidatesByFullKey(workingDir, candidates);
	return {
		name: "petrus-builtin-attribution-probe",
		setup: (build) => {
			build.onLoad({ filter: /.*/ }, (args) => {
				const id = byFullKey.get(fullCandidateKey(workingDir, args.path, args.suffix));
				if (id === undefined || !existsSync(args.path)) {
					return undefined;
				}
				return {
					contents: readFileSync(args.path, "utf8"),
					resolveDir: dirname(args.path),
					loader: loaderForPath(args.path),
					pluginData: id,
				};
			});
			build.onResolve({ filter: /.*/ }, (args) => {
				if (!isBuiltin(args.path) || args.importer === "") {
					return undefined;
				}
				const id = resolveCandidateId(args, workingDir, candidates, indexByPath);
				return id === undefined ? undefined : { path: `${PROBE_PREFIX}${String(id)}:${args.path}`, external: true };
			});
		},
	};
}

function parseProbeTag(specifier: string, candidates: readonly ProbeCandidate[]): InputBuiltinHit | undefined {
	if (!specifier.startsWith(PROBE_PREFIX)) {
		return undefined;
	}
	const rest = specifier.slice(PROBE_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep <= 0) {
		return undefined;
	}
	const candidate = candidates[Number(rest.slice(0, sep))];
	const builtin = rest.slice(sep + 1);
	return candidate !== undefined && builtin !== ""
		? { inputFile: candidate.inputFile, emittedPath: builtin, display: builtin }
		: undefined;
}

function extractProbedHits(
	metafile: esbuild.Metafile,
	candidates: readonly ProbeCandidate[],
): readonly InputBuiltinHit[] {
	const live: InputBuiltinHit[] = [];
	for (const output of Object.values(metafile.outputs)) {
		for (const imp of output.imports) {
			const hit = imp.external === true ? parseProbeTag(imp.path, candidates) : undefined;
			if (hit !== undefined) {
				live.push(hit);
			}
		}
	}
	return live;
}

async function refineHitsWithTreeShakeProbe(
	workingDir: string,
	entryPoint: string,
	candidates: readonly ProbeCandidate[],
	fallbackHits: readonly InputBuiltinHit[],
): Promise<readonly InputBuiltinHit[]> {
	const indexByPath = indexProbeCandidates(workingDir, candidates);
	const probed = await bundleEntries(
		workingDir,
		[entryPoint],
		[buildProbePlugin(workingDir, candidates, indexByPath)],
	);
	if (!probed.ok) {
		return fallbackHits;
	}
	const live = extractProbedHits(probed.metafile, candidates);
	return live.length > 0 ? live : fallbackHits;
}

function unattributedBuiltinViolations(
	entryPoint: string,
	emitted: ReadonlySet<string>,
	attributed: ReadonlySet<string>,
): readonly string[] {
	const findings: string[] = [];
	for (const builtin of emitted) {
		if (!attributed.has(builtin)) {
			findings.push(`${entryPoint}: emitted bundle imports Node builtin "${builtin}" (external)`);
		}
	}
	return findings;
}

async function collectOutputBuiltinViolations(
	workingDir: string,
	entryPoint: string,
	output: esbuild.Metafile["outputs"][string],
	metafile: esbuild.Metafile,
): Promise<readonly string[]> {
	const emitted = emittedExternalBuiltins(output);
	if (emitted.size === 0) {
		return [];
	}
	const rawHits = collectCandidateHits(output, metafile, emitted);
	const candidates = buildProbeCandidates(rawHits);
	const hits =
		candidates.length > 1 ? await refineHitsWithTreeShakeProbe(workingDir, entryPoint, candidates, rawHits) : rawHits;
	const attributed = new Set<string>();
	const findings = hits.map((hit) => {
		attributed.add(hit.emittedPath);
		attributed.add(hit.display);
		return `${entryPoint}: ${hit.inputFile} imports Node builtin "${hit.display}" (external)`;
	});
	findings.push(...unattributedBuiltinViolations(entryPoint, emitted, attributed));
	return findings;
}

async function collectMetafileViolations(
	workingDir: string,
	metafile: esbuild.Metafile,
	expectedEntries: readonly string[],
): Promise<readonly string[]> {
	const seenEntries = new Set<string>();
	const findings: string[] = [];
	for (const output of Object.values(metafile.outputs)) {
		if (output.entryPoint === undefined) {
			continue;
		}
		seenEntries.add(output.entryPoint);
		findings.push(...(await collectOutputBuiltinViolations(workingDir, output.entryPoint, output, metafile)));
	}
	for (const entry of expectedEntries) {
		if (!seenEntries.has(entry)) {
			findings.push(`${entry}: missing from esbuild browser bundle output`);
		}
	}
	return findings;
}

function formatBuildMessage(label: string, message: BuildMessage): string {
	const loc = message.location;
	if (loc === undefined || loc === null || loc.file === "") {
		return `${label}: ${message.text}`;
	}
	return `${label}: ${loc.file}:${String(loc.line)}:${String(loc.column)}: ${message.text}`;
}

function formatFallbackErrors(label: string, errors: readonly BuildMessage[]): readonly string[] {
	if (errors.length === 0) {
		return [`${label}: esbuild browser bundle failed`];
	}
	return errors.map((message) => formatBuildMessage(label, message));
}

async function inspectPerEntry(
	workingDir: string,
	entries: readonly string[],
	multiErrors: readonly BuildMessage[],
): Promise<readonly string[]> {
	const perEntry = await Promise.all(
		entries.map(async (entry) => {
			const outcome = await bundleEntries(workingDir, [entry]);
			if (!outcome.ok) {
				return { buildFailed: true, findings: formatFallbackErrors(entry, outcome.errors) };
			}
			return {
				buildFailed: false,
				findings: await collectMetafileViolations(workingDir, outcome.metafile, [entry]),
			};
		}),
	);
	const findings = perEntry.flatMap((item) => item.findings);
	if (!perEntry.some((item) => item.buildFailed)) {
		findings.push(...formatFallbackErrors("browser-smoke", multiErrors));
	}
	return findings;
}

/** Runs the browser portability smoke check from `repoRoot` and returns sorted violation lines. */
export async function checkBrowserSmoke(
	repoRoot: string,
	entries: readonly string[] = browserPortableEntries,
): Promise<readonly string[]> {
	const workingDir = realpathSync(repoRoot);
	const normalized = entries.map((entry) => normalizeEntryPath(workingDir, entry));
	const multi = await bundleEntries(workingDir, normalized);
	const findings = multi.ok
		? await collectMetafileViolations(workingDir, multi.metafile, normalized)
		: await inspectPerEntry(workingDir, normalized, multi.errors);
	return [...new Set(findings)].sort();
}

function parseArgs(argv: readonly string[]): void {
	if (argv.length > 0) {
		throw new Error(`Unknown option(s): ${argv.join(", ")}`);
	}
}

if (import.meta.main) {
	parseArgs(process.argv.slice(2));
	const violations = await checkBrowserSmoke(process.cwd());
	for (const violation of violations) {
		console.error(violation);
	}
	if (violations.length > 0) {
		console.error(`${String(violations.length)} browser-portability smoke violation(s).`);
		process.exitCode = 1;
	}
}
