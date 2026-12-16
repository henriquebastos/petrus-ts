import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DeclarativeIngressBinding, DeployWorkflowInput } from "@petrus/host";
import { parseWorkflowManifest } from "@petrus/host";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";

const exampleRoot = resolve(import.meta.dirname, "..");

/** Canonical file paths for the `pr-readiness` example nets, plays, and manifest. */
export const readinessPaths = {
	root: exampleRoot,
	workflowToml: join(exampleRoot, "workflow.toml"),
	workflowNet: join(exampleRoot, "nets", "workflow.pnet"),
	readinessNet: join(exampleRoot, "nets", "readiness.pnet"),
	reviewNet: join(exampleRoot, "nets", "review.pnet"),
	ciFixNet: join(exampleRoot, "nets", "ci-fix.pnet"),
	humanGateNet: join(exampleRoot, "nets", "human-gate.pnet"),
	playsDir: join(exampleRoot, "plays"),
} as const;

const moduleFiles = ["modules/review.pnet", "modules/ci-fix.pnet", "modules/human-gate.pnet"] as const;

/** Optional overrides applied when loading `workflow.toml` for local runs or tests. */
export type ReadinessManifestOptions = {
	readonly workflowId?: string;
	readonly repoPath?: string;
	readonly ref?: string;
	readonly pollIntervalMs?: number;
	readonly emitInitial?: boolean;
	readonly includeGitIngress?: boolean;
	readonly startLimit?: number;
};

/** Parses `workflow.toml` and bundles `nets/workflow.pnet` with its `use`d sub-nets for `host.deploy`. */
export function loadReadinessManifest(options: ReadinessManifestOptions = {}): DeployWorkflowInput {
	const manifest = readParsedManifest();
	const pnetSource = readFileSync(readinessPaths.workflowNet, "utf8");
	const subFiles = loadReadinessSubFiles();
	return {
		workflowId: options.workflowId ?? manifest.workflowId,
		pnetSource,
		subFiles,
		bindings: manifest.bindings,
		...optionalManifestExtras(manifest, options),
	};
}

function optionalManifestExtras(
	manifest: ReturnType<typeof readParsedManifest>,
	options: ReadinessManifestOptions,
): Pick<DeployWorkflowInput, "ingress" | "startLimit"> {
	const ingress = buildIngressBindings(manifest.ingress, options);
	const startLimit = options.startLimit ?? manifest.startLimit;
	return {
		...(ingress !== undefined ? { ingress } : {}),
		...(startLimit !== undefined ? { startLimit } : {}),
	};
}

function readParsedManifest(): ReturnType<typeof parseWorkflowManifest> extends infer R
	? R extends { readonly ok: true; readonly value: infer V }
		? V
		: never
	: never {
	const rawManifest = readFileSync(readinessPaths.workflowToml, "utf8");
	const parsed = parseWorkflowManifest(rawManifest, "toml");
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

/** Reads and lowers one `.pnet` file of `examples/pr-readiness`, resolving relative `use` modules from disk. */
export function loadReadinessLoweredNet(netPath: string = readinessPaths.workflowNet): LoweredNet {
	const source = readFileSync(netPath, "utf8");
	const read = readNet(source, {
		file: netPath,
		readFile: (target) => readFileSync(resolve(dirname(netPath), target), "utf8"),
	});
	if (!read.ok) {
		throw new Error(read.error.map((diagnostic) => diagnostic.message).join("; "));
	}
	return read.value;
}

function loadReadinessSubFiles(): Record<string, string> {
	const netsDir = join(exampleRoot, "nets");
	return Object.fromEntries(moduleFiles.map((file) => [file, readFileSync(join(netsDir, file), "utf8")]));
}

function buildIngressBindings(
	base: readonly DeclarativeIngressBinding[] | undefined,
	options: ReadinessManifestOptions,
): readonly DeclarativeIngressBinding[] | undefined {
	if (options.includeGitIngress === false || base === undefined) {
		return undefined;
	}
	return base.map((binding) => (binding.kind === "git.local" ? overrideGitBinding(binding, options) : binding));
}

function overrideGitBinding(
	binding: DeclarativeIngressBinding,
	options: ReadinessManifestOptions,
): DeclarativeIngressBinding {
	return {
		...binding,
		config: {
			...binding.config,
			...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
			...(options.ref !== undefined ? { ref: options.ref } : {}),
			...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
			...(options.emitInitial !== undefined ? { emitInitial: options.emitInitial } : {}),
		},
	};
}
