/**
 * Compares the public API of each consumed package with its committed report in `packages/<name>/api/`.
 * The packages export `src/index.ts` and emit nothing, so `tsc` first writes declarations to a temp folder
 * and API Extractor reads them. `--update` rewrites the reports after an intended API change.
 * `--package <name>` (or `--package=<name>`) checks only the named package(s).
 * Run from the repository root (the gate test runs it from a sandbox copy).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Extractor, ExtractorConfig, ExtractorLogLevel } from "@microsoft/api-extractor";

const reportedPackages = [
	"petri-net",
	"net-analysis",
	"net-text",
	"net-play",
	"net-check",
	"runtime",
	"drivers",
	"net-view-model",
	"net-layout",
	"runtime-replay",
	"net-viewer-react",
	"host",
	"antigravity",
];

type CliOptions = { readonly update: boolean; readonly packages: readonly string[] };
type CheckOutcome = "ok" | "tsc-failed" | "api-failed";

const root = process.cwd();
const tsc = join(import.meta.dirname, "..", "node_modules", ".bin", "tsc");

function packageFlagValue(argv: readonly string[], index: number): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new Error("--package requires a package name");
	}
	return value;
}

function packageEqualsValue(arg: string): string {
	const value = arg.slice("--package=".length);
	if (value === "") {
		throw new Error("--package requires a package name");
	}
	return value;
}

function parseFlag(
	argv: readonly string[],
	index: number,
	update: boolean,
	chosen: string[],
): { readonly update: boolean; readonly step: number } {
	const arg = argv[index] ?? "";
	if (arg === "--update") {
		return { update: true, step: 1 };
	}
	if (arg === "--package") {
		chosen.push(packageFlagValue(argv, index));
		return { update, step: 2 };
	}
	if (arg.startsWith("--package=")) {
		chosen.push(packageEqualsValue(arg));
		return { update, step: 1 };
	}
	throw new Error(`Unknown option: ${arg}`);
}

function parseOptions(argv: readonly string[]): CliOptions {
	let update = false;
	const chosen: string[] = [];
	for (let index = 0; index < argv.length; ) {
		const parsed = parseFlag(argv, index, update, chosen);
		update = parsed.update;
		index += parsed.step;
	}
	const unique = [...new Set(chosen)];
	const unknown = unique.filter((name) => !reportedPackages.includes(name));
	if (unknown.length > 0) {
		throw new Error(`Unknown package(s) for --package: ${unknown.join(", ")}`);
	}
	return { update, packages: unique.length === 0 ? reportedPackages : unique };
}

function writeEmitTsconfig(outDir: string, packageFolder: string, tsconfig: string): string {
	mkdirSync(outDir, { recursive: true });
	const pkgNodeModules = join(packageFolder, "node_modules");
	if (existsSync(pkgNodeModules)) {
		symlinkSync(pkgNodeModules, join(outDir, "node_modules"));
	}
	const emitConfig = join(outDir, "tsconfig.api.json");
	writeFileSync(
		emitConfig,
		JSON.stringify({
			extends: tsconfig,
			compilerOptions: { rootDir: packageFolder },
			include: [join(packageFolder, "src", "**", "*")],
		}),
		"utf8",
	);
	return emitConfig;
}

function checkPackage(name: string, declarations: string, update: boolean): CheckOutcome {
	const packageFolder = join(root, "packages", name);
	const outDir = join(declarations, name);
	const tsconfig = join(packageFolder, "tsconfig.json");
	const emitConfig = writeEmitTsconfig(outDir, packageFolder, tsconfig);
	const reportFolder = join(packageFolder, "api");
	if (update) {
		mkdirSync(reportFolder, { recursive: true });
	}
	const emit = spawnSync(
		tsc,
		["-p", emitConfig, "--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--outDir", outDir],
		{ stdio: "inherit" },
	);
	if (emit.error !== undefined || emit.status !== 0) {
		return "tsc-failed";
	}
	const config = ExtractorConfig.prepare({
		configObject: {
			projectFolder: packageFolder,
			newlineKind: "lf",
			mainEntryPointFilePath: join(outDir, "src", "index.d.ts"),
			compiler: { tsconfigFilePath: tsconfig },
			apiReport: { enabled: true, reportFolder, reportTempFolder: join(outDir, "report") },
			docModel: { enabled: false },
			dtsRollup: { enabled: false },
			tsdocMetadata: { enabled: false },
			messages: {
				extractorMessageReporting: {
					"ae-missing-release-tag": { logLevel: ExtractorLogLevel.None },
					// The style guide asks for a JSDoc line on each exported name; this makes it a check.
					"ae-undocumented": { logLevel: ExtractorLogLevel.Error, addToApiReportFile: false },
				},
			},
		},
		configObjectFullPath: undefined,
		packageJsonFullPath: join(packageFolder, "package.json"),
	});
	return Extractor.invoke(config, { localBuild: update }).succeeded ? "ok" : "api-failed";
}

function reportFailures(outcomes: readonly { readonly name: string; readonly outcome: CheckOutcome }[]): void {
	const tscFailed = outcomes.filter((entry) => entry.outcome === "tsc-failed").map((entry) => entry.name);
	const apiFailed = outcomes.filter((entry) => entry.outcome === "api-failed").map((entry) => entry.name);
	if (tscFailed.length > 0) {
		console.error(`Declaration emit failed for: ${tscFailed.join(", ")}.`);
	}
	if (apiFailed.length > 0) {
		console.error(
			`API check failed for: ${apiFailed.join(", ")}. If the API change is intended, run: pnpm lint:api --update`,
		);
	}
	if (tscFailed.length > 0 || apiFailed.length > 0) {
		process.exitCode = 1;
	}
}

const options = parseOptions(process.argv.slice(2));
const declarations = mkdtempSync(join(tmpdir(), "petrus-api-"));
try {
	const rootNodeModules = join(root, "node_modules");
	if (existsSync(rootNodeModules)) {
		symlinkSync(rootNodeModules, join(declarations, "node_modules"));
	}
	const outcomes = options.packages.map((name) => ({
		name,
		outcome: checkPackage(name, declarations, options.update),
	}));
	reportFailures(outcomes);
} finally {
	rmSync(declarations, { recursive: true, force: true });
}
