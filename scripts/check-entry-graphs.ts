/**
 * Entry points are cost contracts (Pi scripts/check-entry-graphs.mjs). Each package root states how many
 * workspace files its value-import graph may reach and which targets it must never reach, so one stray
 * re-export that drags a storage adapter into `petri-net` fails here. `import type` and `export type` edges are
 * erased before Node runs the code, so they do not count. dependency-cruiser resolves the imports; this
 * script only walks its JSON graph. With `--with-rules`, it also enforces dependency-cruiser's own error
 * rules over `packages` and `examples` in the same pass.
 * Run from the repository root (the gate tests run it from sandbox copies).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { parseJson } from "./json.ts";

type Budget = { readonly maxFiles: number; readonly forbid: readonly RegExp[] };
type CliOptions = { readonly withRules: boolean; readonly config: string; readonly budgets: boolean };

/** Any npm package but cel-js, the pure expression language of net-text. */
const notCel = /^node_modules\/(?!\.pnpm\/@marcbachmann\+cel-js@[^/]+\/node_modules\/@marcbachmann\/cel-js\/)/;

/** Budgets are the current graph sizes. Raise one on purpose, in the same change that grows the graph. */
const budgets: Readonly<Record<string, Budget>> = {
	"packages/petri-net/src/index.ts": {
		// The indexed engine adds six value modules beside the unchanged pure oracle; handlers.ts adds one.
		maxFiles: 16,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!petri-net\/)/],
	},
	// The petri-net root, the state space and one module for each of the four checks.
	// The structural invariant and Farkas' semiflows add two; the composable analysis pipeline adds one; boundary.ts adds one.
	"packages/net-analysis/src/index.ts": {
		maxFiles: 26,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!(petri-net|net-analysis)\/)/],
	},
	// The petri-net root, and the lexer, parser, document, lowering, printer, reader and diagnostics.
	// CEL and the lowering of expressions add two modules; cel-js is the one npm package (its root counts as a file).
	// The line reader, which net-play shares, adds one. The colour sets, with records, add one.
	// Declarative handlers (`handlers.ts`) and port fusion (`fusion.ts`) add two.
	"packages/net-text/src/index.ts": {
		maxFiles: 30,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text)\/)/],
	},
	// The net-text root, and the parser, resolver, runner, printer and command of plays.
	"packages/net-play/src/index.ts": {
		maxFiles: 36,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text|net-play)\/)/],
	},
	// The roots of petri-net, net-analysis, net-text and net-play, the check, rules, command and counterexample lines.
	"packages/net-check/src/index.ts": {
		maxFiles: 51,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-analysis|net-text|net-play|net-check)\/)/],
	},
	// The scheduled runtime reaches petri-net and ten runtime modules. Selection and consistent reads replace the log and admission path.
	"packages/runtime/src/index.ts": { maxFiles: 26, forbid: [/^node:/] },
	// Extensible drivers on Pi Durable (contract, pending-ops, artifacts, signals, template, variants, 4 built-ins).
	// @petrus/net-text is type-only (never value-imported at runtime).
	"packages/drivers/src/index.ts": {
		maxFiles: 38,
		forbid: [
			/^node:/,
			/^packages\/net-text\//,
			/^packages\/(net-view-model|net-layout|runtime-replay|net-viewer-react)\//,
		],
	},
	// Display roots reach the six indexed-engine modules through the public petri-net root.
	// The live messages and the marking change add two value modules to the view model, and so to the roots above it.
	"packages/net-view-model/src/index.ts": { maxFiles: 22, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-layout/src/index.ts": { maxFiles: 2, forbid: [/^node:/, /^packages\/runtime\//] },
	// The follower of a running instance adds one value module.
	"packages/runtime-replay/src/index.ts": { maxFiles: 25, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-viewer-react/src/index.ts": {
		// The rail (history, step inspector, log), the transport, navigation, keys and the theme are one module each.
		// The clock text has its own module too, so that the log and the step inspector do not import the history.
		// Interactive action slots and pending-operation badges (`actions.tsx`) add one module.
		maxFiles: 36,
		forbid: [/^node:/, /^packages\/(runtime|runtime-replay|net-layout)\//],
	},
	// Portable host over Chord v2 + Pi Durable StoreStorage, ingress sensors, Pi adapter, and petrus CLI.
	// Includes per-instance ingress lifecycle (`instance-ingress.ts`), Node adapters (`node-adapters.ts`),
	// Chord Unix socket Link framing (`socket-link.ts`), and external subcommand dispatch (`cli-dispatch.ts`).
	// Never pulls browser React UI or ELK layout.
	"packages/host/src/index.ts": {
		maxFiles: 107,
		forbid: [/^packages\/(net-layout|net-viewer-react)\//],
	},
	// Antigravity plugin bundle, AgentPort, thin MCP server, Stop hook, sidecar server, and local fallback host.
	// Kept pure `.ts` so Node 26 can import `@petrus/antigravity` directly without loading browser `.tsx` modules.
	"packages/antigravity/src/index.ts": {
		maxFiles: 130,
		forbid: [/^examples\//, /^packages\/(net-layout|net-viewer-react)\//],
	},
};

const cruiseViolation = obj(
	{
		from: str(),
		to: str(),
		rule: obj({ name: str(), severity: str() }, { open: true }),
	},
	{ open: true },
);

const cruiseOutput = obj(
	{
		modules: arr(
			obj(
				{
					source: str(),
					dependencies: arr(
						obj({ resolved: str(), coreModule: opt(bool()), dependencyTypes: arr(str()) }, { open: true }),
					),
				},
				{ open: true },
			),
		),
		summary: obj({ violations: arr(cruiseViolation) }, { open: true }),
	},
	{ open: true },
);

type Graph = ReadonlyMap<string, readonly string[]>;
type Violation = {
	readonly from: string;
	readonly to: string;
	readonly rule: { readonly name: string; readonly severity: string };
};
type CruiseResult = { readonly graph: Graph; readonly ruleViolations: readonly string[] };

const erasedEdge = new Set(["type-only", "pre-compilation-only"]);

function requireArgValue(argv: readonly string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new Error(`${flag} requires a value`);
	}
	return value;
}

function parseConfigFlag(
	argv: readonly string[],
	index: number,
	current: CliOptions,
): { readonly next: CliOptions; readonly step: number } | undefined {
	const arg = argv[index] ?? "";
	if (arg === "--config") {
		return { next: { ...current, config: requireArgValue(argv, index, "--config") }, step: 2 };
	}
	if (arg.startsWith("--config=")) {
		const config = arg.slice("--config=".length);
		if (config === "") {
			throw new Error("--config requires a value");
		}
		return { next: { ...current, config }, step: 1 };
	}
	return undefined;
}

function parseFlag(
	argv: readonly string[],
	index: number,
	current: CliOptions,
): { readonly next: CliOptions; readonly step: number } {
	const arg = argv[index] ?? "";
	if (arg === "--with-rules") {
		return { next: { ...current, withRules: true }, step: 1 };
	}
	if (arg === "--rules-only") {
		return { next: { ...current, withRules: true, budgets: false }, step: 1 };
	}
	const configFlag = parseConfigFlag(argv, index, current);
	if (configFlag !== undefined) {
		return configFlag;
	}
	throw new Error(`Unknown option: ${arg}`);
}

function parseOptions(argv: readonly string[]): CliOptions {
	let options: CliOptions = { withRules: false, config: ".dependency-cruiser.cjs", budgets: true };
	for (let index = 0; index < argv.length; ) {
		const { next, step } = parseFlag(argv, index, options);
		options = next;
		index += step;
	}
	if (options.config === "") {
		throw new Error("--config requires a value");
	}
	return options;
}

function formatRuleViolations(includeRules: boolean, list: readonly Violation[]): readonly string[] {
	if (!includeRules) {
		return [];
	}
	return list
		.filter((v) => v.rule.severity === "error")
		.map((v) => `${v.rule.severity} ${v.rule.name}: ${v.from} -> ${v.to}`);
}

function describeSpawnFailure(
	error: Error | undefined,
	signal: NodeJS.Signals | null,
	status: number | null,
	stderr: string,
): string {
	const cause = error !== undefined ? error.message : signal !== null ? `signal ${signal}` : `exit ${String(status)}`;
	const detail = stderr.trim();
	return detail === "" ? `depcruise failed (${cause})` : `depcruise failed (${cause}):\n${detail}`;
}

function cruise(options: CliOptions): CruiseResult {
	const depcruise = join(import.meta.dirname, "..", "node_modules", ".bin", "depcruise");
	const targets = options.withRules ? ["packages", "examples"] : ["packages"];
	const run = spawnSync(depcruise, [...targets, "--config", options.config, "--output-type", "json"], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	if (run.error !== undefined || run.status !== 0) {
		throw new Error(describeSpawnFailure(run.error, run.signal, run.status, run.stderr));
	}
	const { modules, summary } = parseJson(run.stdout, cruiseOutput);
	const graph = new Map(
		modules.map((module) => [
			module.source,
			module.dependencies
				.filter((dependency) => !dependency.dependencyTypes.some((type) => erasedEdge.has(type)))
				.map(resolvedTarget),
		]),
	);
	return { graph, ruleViolations: formatRuleViolations(options.withRules, summary.violations) };
}

function resolvedTarget(dependency: {
	readonly resolved: string;
	readonly coreModule?: boolean;
	readonly dependencyTypes: readonly string[];
}): string {
	const isCore = dependency.coreModule === true || dependency.dependencyTypes.includes("core");
	return isCore && !dependency.resolved.startsWith("node:") ? `node:${dependency.resolved}` : dependency.resolved;
}

function reachable(graph: Graph, entry: string): ReadonlySet<string> {
	const seen = new Set<string>();
	const queue = [entry];
	for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
		if (!seen.has(next)) {
			seen.add(next);
			queue.push(...(graph.get(next) ?? []));
		}
	}
	return seen;
}

function violations(graph: Graph, entry: string, budget: Budget): readonly string[] {
	if (!graph.has(entry)) {
		return [`${entry} has a budget but dependency-cruiser did not see it`];
	}
	const reached = [...reachable(graph, entry)].sort();
	return [
		...fileBudgetViolations(entry, reached, budget.maxFiles),
		...forbiddenTargets(entry, reached, budget.forbid),
	];
}

function fileBudgetViolations(entry: string, reached: readonly string[], maxFiles: number): readonly string[] {
	const files = reached.filter((target) => target.startsWith("packages/"));
	if (files.length <= maxFiles) {
		return [];
	}
	return [`${entry} reaches ${String(files.length)} files, budget ${String(maxFiles)}:\n    ${files.join("\n    ")}`];
}

function forbiddenTargets(entry: string, reached: readonly string[], forbid: readonly RegExp[]): readonly string[] {
	return forbid.flatMap((pattern) => {
		const hits = reached.filter((target) => pattern.test(target));
		return hits.length === 0 ? [] : [`${entry} must not reach ${String(pattern)}:\n    ${hits.join("\n    ")}`];
	});
}

const options = parseOptions(process.argv.slice(2));
const { graph, ruleViolations } = cruise(options);
const budgetFailures = options.budgets
	? Object.entries(budgets).flatMap(([entry, budget]) => violations(graph, entry, budget))
	: [];
const failures = [...ruleViolations, ...budgetFailures];
for (const failure of failures) {
	console.error(failure);
}
if (failures.length > 0) {
	console.error(`${String(failures.length)} dependency / entry-graph violation(s).`);
	process.exitCode = 1;
}
