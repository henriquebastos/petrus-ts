/**
 * Entry points are cost contracts (Pi scripts/check-entry-graphs.mjs). Each package root states how many
 * workspace files its value-import graph may reach and which targets it must never reach, so one stray
 * re-export that drags a storage adapter into `petri-net` fails here. `import type` and `export type` edges are
 * erased before Node runs the code, so they do not count. dependency-cruiser resolves the imports; this
 * script only walks its JSON graph. Run from the repository root (the gate test runs it from a sandbox copy).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { parseJson } from "./json.ts";

type Budget = { readonly maxFiles: number; readonly forbid: readonly RegExp[] };

/** Any npm package but cel-js, the pure expression language of net-text. */
const notCel = /^node_modules\/(?!\.pnpm\/@marcbachmann\+cel-js@[^/]+\/node_modules\/@marcbachmann\/cel-js\/)/;

/** Budgets are the current graph sizes. Raise one on purpose, in the same change that grows the graph. */
const budgets: Readonly<Record<string, Budget>> = {
	"packages/petri-net/src/index.ts": {
		// Both engines use step-order for serializable steps. Its module counts in each root that imports petri-net.
		maxFiles: 16,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!petri-net\/)/],
	},
	// The petri-net root, the state space and one module for each of the four checks.
	// The structural invariant and Farkas' semiflows add two.
	"packages/net-analysis/src/index.ts": {
		maxFiles: 24,
		forbid: [/^node:/, /node_modules\//, /^packages\/(?!(petri-net|net-analysis)\/)/],
	},
	// The petri-net root, and the lexer, parser, document, lowering, printer, reader and diagnostics.
	// CEL and the lowering of expressions add two modules; cel-js is the one npm package (its root counts as a file).
	// The line reader, which net-play shares, adds one. The colour sets, with records, add one.
	"packages/net-text/src/index.ts": {
		maxFiles: 28,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text)\/)/],
	},
	// The net-text root, and the parser, resolver, runner, printer and command of plays.
	"packages/net-play/src/index.ts": {
		maxFiles: 34,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-text|net-play)\/)/],
	},
	// The roots of petri-net, net-analysis, net-text and net-play, the check, the command and the counterexample lines.
	"packages/net-check/src/index.ts": {
		maxFiles: 46,
		forbid: [/^node:/, notCel, /^packages\/(?!(petri-net|net-analysis|net-text|net-play|net-check)\/)/],
	},
	// Native coordination replaces operation-run; execution and the pure adapter add two value modules.
	"packages/runtime/src/index.ts": { maxFiles: 31, forbid: [/^node:/] },
	// Display roots reach the six indexed-engine modules through the public petri-net root.
	// The live messages and the marking change add two value modules to the view model, and so to the roots above it.
	"packages/net-view-model/src/index.ts": { maxFiles: 22, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-layout/src/index.ts": { maxFiles: 2, forbid: [/^node:/, /^packages\/runtime\//] },
	// The follower of a running instance adds one value module.
	"packages/runtime-replay/src/index.ts": { maxFiles: 25, forbid: [/^node:/, /^packages\/runtime\//] },
	"packages/net-viewer-react/src/index.ts": {
		// The rail (history, step inspector, log), the transport, navigation, keys and the theme are one module each.
		// The clock text has its own module too, so that the log and the step inspector do not import the history.
		maxFiles: 35,
		forbid: [/^node:/, /^packages\/(runtime|runtime-replay|net-layout)\//],
	},
};

const cruiseOutput = obj(
	{
		modules: arr(
			obj(
				{
					source: str(),
					dependencies: arr(obj({ resolved: str(), dependencyTypes: arr(str()) }, { open: true })),
				},
				{ open: true },
			),
		),
	},
	{ open: true },
);

type Graph = ReadonlyMap<string, readonly string[]>;

const erasedEdge = new Set(["type-only", "pre-compilation-only"]);

function valueGraph(): Graph {
	const depcruise = join(import.meta.dirname, "..", "node_modules", ".bin", "depcruise");
	const run = spawnSync(depcruise, ["packages", "--config", ".dependency-cruiser.cjs", "--output-type", "json"], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	const { modules } = parseJson(run.stdout, cruiseOutput);
	return new Map(
		modules.map((module) => [
			module.source,
			module.dependencies
				.filter((dependency) => !dependency.dependencyTypes.some((type) => erasedEdge.has(type)))
				.map((dependency) => dependency.resolved),
		]),
	);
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

const graph = valueGraph();
const failures = Object.entries(budgets).flatMap(([entry, budget]) => violations(graph, entry, budget));
for (const failure of failures) {
	console.error(failure);
}
if (failures.length > 0) {
	console.error(`${String(failures.length)} entry-graph budget violation(s).`);
	process.exitCode = 1;
}
