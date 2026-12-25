/**
 * Entry points are cost contracts (Pi scripts/check-entry-graphs.mjs). Each package root states how many
 * workspace files its value-import graph may reach and which targets it must never reach, so one stray
 * re-export that drags a storage adapter into `petri-net` fails here. `import type` and `export type` edges are
 * erased before Node runs the code, so they do not count. dependency-cruiser resolves the imports; this
 * script only walks its JSON graph. Run from the repository root (the gate test runs it from a sandbox copy).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { parseJson } from "./json.ts";

type Budget = { readonly maxFiles: number; readonly forbid: readonly RegExp[] };

/** Any npm package but cel-js, the pure expression language of net-text. */
const notCel = /^node_modules\/(?!\.pnpm\/@marcbachmann\+cel-js@[^/]+\/node_modules\/@marcbachmann\/cel-js\/)/;

/** Budgets are the current graph sizes. Raise one on purpose, in the same change that grows the graph. */
const budgets: Readonly<Record<string, Budget>> = {
	"packages/petri-net/src/index.ts": {
		// The indexed engine adds six value modules beside the unchanged pure oracle.
		maxFiles: 15,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!petri-net\/)/],
	},
	// The petri-net root, the state space and one module for each of the four checks.
	// The structural invariant and Farkas' semiflows add two; the composable analysis pipeline adds one.
	"packages/net-analysis/src/index.ts": {
		maxFiles: 24,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!(petri-net|net-analysis)\/)/],
	},
	// The petri-net root, and the lexer, parser, document, lowering, printer, reader and diagnostics.
	// CEL and the lowering of expressions add two modules; cel-js is the one npm package (its root counts as a file).
	// The line reader, which net-play shares, adds one. The colour sets, with records, add one.
	// Declarative handlers (`handlers.ts`) and port fusion (`fusion.ts`) add two.
	"packages/net-text/src/index.ts": {
		maxFiles: 29,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text)\/)/],
	},
	// The net-text root, and the parser, resolver, runner, printer and command of plays.
	"packages/net-play/src/index.ts": {
		maxFiles: 35,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text|net-play)\/)/],
	},
	// The roots of petri-net, net-analysis, net-text and net-play, the check, rules, command and counterexample lines.
	"packages/net-check/src/index.ts": {
		maxFiles: 49,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-analysis|net-text|net-play|net-check)\/)/],
	},
	// Native coordination replaces operation-run; execution and the pure adapter add two value modules.
	"packages/runtime/src/index.ts": { maxFiles: 30, forbid: [/^node:/] },
	// Extensible drivers on Pi Durable (contract, pending-ops, artifacts, signals, template, variants, 4 built-ins).
	// @petrus/net-text is type-only (never value-imported at runtime).
	"packages/drivers/src/index.ts": {
		maxFiles: 42,
		forbid: [
			/^node:/,
			/^packages\/net-text\//,
			/^packages\/(net-view-model|net-layout|runtime-replay|net-viewer-react)\//,
		],
	},
	// Display roots reach the six indexed-engine modules through the public petri-net root.
	// The live messages and the marking change add two value modules to the view model, and so to the roots above it.
	"packages/net-view-model/src/index.ts": { maxFiles: 21, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-layout/src/index.ts": { maxFiles: 2, forbid: [/^node:/, /^packages\/runtime\//] },
	// The follower of a running instance adds one value module.
	"packages/runtime-replay/src/index.ts": { maxFiles: 24, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-viewer-react/src/index.ts": {
		// The rail (history, step inspector, log), the transport, navigation, keys and the theme are one module each.
		// The clock text has its own module too, so that the log and the step inspector do not import the history.
		// Interactive action slots and pending-operation badges (`actions.tsx`) add one module.
		maxFiles: 35,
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
		summary: opt(obj({ violations: arr(cruiseViolation) }, { open: true })),
	},
	{ open: true },
);

type Graph = ReadonlyMap<string, readonly string[]>;
type CruiseResult = { readonly graph: Graph; readonly ruleViolations: readonly string[] };

const erasedEdge = new Set(["type-only", "pre-compilation-only"]);

function formatRuleViolations(
	includeRules: boolean,
	summary:
		| {
				readonly violations: readonly {
					readonly from: string;
					readonly to: string;
					readonly rule: { readonly name: string; readonly severity: string };
				}[];
		  }
		| undefined,
): readonly string[] {
	if (!includeRules) {
		return [];
	}
	return (summary?.violations ?? []).map((v) => `${v.rule.severity} ${v.rule.name}: ${v.from} -> ${v.to}`);
}

function cruiseTargets(includeRules: boolean): readonly string[] {
	return includeRules && existsSync("examples") ? ["packages", "examples"] : ["packages"];
}

function cruise(includeRules: boolean): CruiseResult {
	const depcruise = join(import.meta.dirname, "..", "node_modules", ".bin", "depcruise");
	const run = spawnSync(
		depcruise,
		[...cruiseTargets(includeRules), "--config", ".dependency-cruiser.cjs", "--output-type", "json"],
		{
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	const { modules, summary } = parseJson(run.stdout, cruiseOutput);
	const graph = new Map(
		modules.map((module) => [
			module.source,
			module.dependencies
				.filter((dependency) => !dependency.dependencyTypes.some((type) => erasedEdge.has(type)))
				.map(resolvedTarget),
		]),
	);
	return { graph, ruleViolations: formatRuleViolations(includeRules, summary) };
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

const withRules = process.argv.includes("--with-rules");
const { graph, ruleViolations } = cruise(withRules);
const budgetFailures = Object.entries(budgets).flatMap(([entry, budget]) => violations(graph, entry, budget));
const failures = [...ruleViolations, ...budgetFailures];
for (const failure of failures) {
	console.error(failure);
}
if (failures.length > 0) {
	console.error(`${String(failures.length)} dependency / entry-graph violation(s).`);
	process.exitCode = 1;
}
