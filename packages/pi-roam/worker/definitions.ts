import type { Context } from "@earendil-works/pi-roam/v1";
import type { Extension, Harness, RegistrySnapshot } from "@earendil-works/pi-roam/v1/worker";
import { defineDoc, uuidv7 } from "@earendil-works/pi-roam/v1/worker";
import type { BindDriverEnv, DriverExtension, BoundNet } from "@petrus/drivers";
import { attachDriverValidators } from "@petrus/drivers";
import type { LoweredNet } from "@petrus/net-text";
import { definitionOrder } from "@petrus/petri-net";
import type { Runtime } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { analyze, readCaptured } from "../src/analysis.ts";
import type { Bundle } from "../src/manifest.ts";
import { bindBundle, parseBundle } from "../src/manifest.ts";
import { EXECUTION_VERSION, executionVersion, storedVersion } from "./execution-version.ts";

type Versions = { versions: Record<string, string> };
const definitions = defineDoc<Versions>({
	kind: "petrus.roam.definitions",
	scope: "session",
	version: 1,
	initial: () => ({ versions: {} }),
	checkpointWhen: () => true,
});
type Host = {
	readonly harness: Harness;
	readonly env: BindDriverEnv;
	readonly native: readonly DriverExtension[];
	readonly publish: (extensions: readonly Extension[]) => void;
};

function build(host: Host, definition: string, bundle: Bundle, lowered: LoweredNet): Version {
	const name = `roam.${definition}`;
	const bound = bindBundle(bundle, lowered, { ...host.env, namespace: name }, host.native);
	const runtime = createRuntime({
		name,
		graphVersion: definition,
		nonce: uuidv7(),
		requireInitialization: true,
		clock: host.env.clock,
		policy: definitionOrder,
		startLimit: bundle.startLimit ?? 500,
		net: bound.net,
		executions: bound.executions,
	});
	return { bundle, lowered, runtime, bound, definition };
}
/** The execution graph and workers are scoped to one immutable version, not to the authored net name. */
export type Version = {
	readonly bundle: Bundle;
	readonly lowered: LoweredNet;
	readonly runtime: Runtime;
	readonly bound: BoundNet;
	readonly definition: string;
};
type Admission = ReturnType<typeof analyze>["report"] & {
	readonly bindingError?: string;
	readonly requiresAcknowledgment?: boolean;
	readonly definition?: string;
};
/** Session lookup never substitutes another definition. */
export type Definitions = {
	readonly check: (input: unknown, save: boolean, acknowledge: boolean, ctx: Context) => Promise<Admission>;
	readonly get: (definition: string) => Version;
};

function publish(host: Host, versions: Map<string, Version>): void {
	for (const version of versions.values()) attachDriverValidators(host.harness, version.bound.executions);
	host.publish([...versions.values()].flatMap((v) => [v.runtime.extension, ...v.bound.extensions]));
}

async function key(encoded: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded));
	return `v${String(EXECUTION_VERSION)}-${Buffer.from(digest).toString("hex")}`;
}

function compiled(
	host: Host,
	definition: string,
	bundle: Bundle,
	lowered: LoweredNet,
): { readonly version: Version } | { readonly bindingError: string } {
	try {
		return { version: build(host, definition, bundle, lowered) };
	} catch (error) {
		return { bindingError: error instanceof Error ? error.message : "Invalid binding" };
	}
}

async function admit(
	host: Host,
	versions: Map<string, Version>,
	bundle: Bundle,
	save: boolean,
	acknowledge: boolean,
	ctx: Context,
): Promise<Admission> {
	const { lowered, report } = analyze(bundle);
	if (!lowered) return report;
	const encoded = JSON.stringify(bundle);
	const definition = await key(encoded);
	const built = compiled(host, definition, bundle, lowered);
	if ("bindingError" in built) return { ...report, passed: false, bindingError: built.bindingError };
	if (!save || !report.passed) return report;
	return persist(host, versions, built.version, encoded, report, acknowledge, ctx);
}
async function persist(
	host: Host,
	versions: Map<string, Version>,
	version: Version,
	encoded: string,
	report: Admission,
	acknowledge: boolean,
	ctx: Context,
): Promise<Admission> {
	const { definition } = version;
	if (report.inconclusive && !acknowledge) return { ...report, requiresAcknowledgment: true };
	await host.harness.commit(async (tx) => {
		const catalog = await tx.doc(definitions);
		catalog.versions[definition] = encoded;
	}, ctx);
	if (!versions.has(definition)) {
		versions.set(definition, version);
		publish(host, versions);
	}
	return { ...report, definition };
}

/** Restore only compatible workers. Other versions may use a different bundle format. */
export async function openDefinitions(host: Host, ctx: Context): Promise<Definitions> {
	const versions = new Map<string, Version>();
	const stored = await host.harness.snapshot(definitions, ctx);
	if (stored) {
		for (const [definition, encoded] of Object.entries(stored.versions)) {
			if (storedVersion(definition) !== EXECUTION_VERSION) continue;
			if ((await key(encoded)) !== definition) throw new Error("Damaged workflow definition");
			const bundle = parseBundle(JSON.parse(encoded));
			versions.set(definition, build(host, definition, bundle, readCaptured(bundle)));
		}
	}
	publish(host, versions);
	return {
		check: (input: unknown, save: boolean, acknowledge: boolean, context: Context) =>
			admit(host, versions, parseBundle(input), save, acknowledge, context),
		get(definition: string) {
			const version = versions.get(definition);
			if (version) return version;
			const required = executionVersion(definition);
			if (required !== undefined && required !== EXECUTION_VERSION)
				throw new Error(
					`Incompatible workflow execution version ${String(required)}. This plugin supports version ${String(EXECUTION_VERSION)}.`,
				);
			throw new Error("Unknown workflow definition");
		},
	};
}

/** A tool invocation sees one registry snapshot. Require the exact latest task objects before launch. */
export function registered(version: Version, registry: RegistrySnapshot): void {
	for (const extension of [version.runtime.extension, ...version.bound.extensions]) {
		for (const task of extension.tasks ?? []) {
			if (registry.task(task.definition.name) !== task)
				throw new Error("Workflow workers are unavailable. Retry start after registration.");
		}
	}
}
