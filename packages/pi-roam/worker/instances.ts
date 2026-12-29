import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import type { ConversationId, Harness, RegistrySnapshot } from "@earendil-works/pi-roam/v1/worker";
import { defineDoc } from "@earendil-works/pi-roam/v1/worker";
import type { NetInstance } from "@petrus/runtime";
import { tokenKey, transitionId } from "@petrus/petri-net";
import type { Version } from "./definitions.ts";
import { registered } from "./definitions.ts";
import { EXECUTION_VERSION, storedVersion } from "./execution-version.ts";
type Receipt = { id: ConversationId; definition: string };
type Runs = { runs: Record<string, Receipt>; requests: Record<string, Receipt> };
const catalog = defineDoc<Runs>({
	kind: "petrus.roam.catalog",
	version: 1,
	scope: "session",
	initial: () => ({ runs: {}, requests: {} }),
	checkpointWhen: () => true,
});
const arrivals = defineDoc<{ events: Record<string, string> }>({
	kind: "petrus.roam.arrivals",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ events: {} }),
	checkpointWhen: () => true,
});

type Started = { readonly run: string; readonly repeated: boolean };
function match(receipt: Receipt, definition: string): Started {
	if (receipt.definition !== definition) throw new Error("Conflicting start request");
	return { run: String(receipt.id), repeated: true };
}

type Launch = {
	readonly version: Version;
	readonly request: string;
	readonly registry: RegistrySnapshot;
	readonly validate: () => Promise<void>;
};
/** Create the run and its receipt in the same transaction as the first scheduling request. */
export async function start(h: Harness, launch: Launch, ctx: Context): Promise<Started> {
	const { version, request } = launch;
	const prior = (await h.snapshot(catalog, ctx))?.requests[request];
	if (prior) return match(prior, version.definition);
	registered(version, launch.registry);
	await launch.validate();
	const result = await h.commit(async (tx) => {
		const doc = await tx.doc(catalog);
		const existing = doc.requests[request];
		if (existing) return match(existing, version.definition);
		const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await version.runtime.instance(h, id).initializeInTx(tx, version.lowered.initial);
		const receipt = { id, definition: version.definition };
		doc.runs[`run:${String(id)}`] = receipt;
		doc.requests[request] = { ...receipt };
		return { run: String(id), repeated: false };
	}, ctx);
	h.resume();
	return result;
}

type Listing = {
	readonly run: string;
	readonly title: string;
	readonly definition: string;
	readonly executionVersion: number;
	readonly status: "compatible" | "incompatible";
};
/** List all runs in this session but open only compatible ones. */
export type Instances = {
	readonly list: (ctx: Context) => Promise<Listing[]>;
	readonly lookup: (run: string, ctx: Context) => Promise<Run>;
};
/** Resolve only IDs created as runs, never arbitrary session conversations. */
export function instances(h: Harness, get: (definition: string) => Version): Instances {
	return {
		async list(ctx: Context) {
			const stored = await h.snapshot(catalog, ctx);
			return Object.values(stored?.runs ?? {}).map(({ id, definition }): Listing => {
				const executionVersion = storedVersion(definition);
				const row = { run: String(id), definition, executionVersion };
				if (executionVersion !== EXECUTION_VERSION)
					return { ...row, status: "incompatible", title: "Incompatible workflow" };
				return { ...row, status: "compatible", title: get(definition).lowered.name };
			});
		},
		async lookup(run: string, ctx: Context) {
			const stored = await h.snapshot(catalog, ctx);
			const receipt = stored?.runs[`run:${run}`];
			if (!receipt) throw new Error("Unknown workflow run");
			const version = get(receipt.definition);
			return { h, id: receipt.id, version, instance: version.runtime.instance(h, receipt.id) };
		},
	};
}
/** All operations carry the pinned definition and the matching instance handle. */
export type Run = {
	readonly h: Harness;
	readonly id: ConversationId;
	readonly version: Version;
	readonly instance: NetInstance;
};
/** A source occurrence is idempotent within one run and integration. */
export async function deliver(
	run: Run,
	request: string,
	transition: string,
	variant: string,
	value: JsonValue,
	ctx: Context,
): Promise<{ status: string }> {
	const event = { transition: transitionId(transition), result: { variant, value } };
	const encoded = tokenKey(event);
	const result = await run.h.commit(async (tx) => {
		const doc = await tx.doc(arrivals, run.id);
		const prior = doc.events[request];
		if (prior !== undefined && prior !== encoded) throw new Error("Conflicting delivery request");
		if (prior !== undefined) return { status: "repeated" };
		await run.instance.deliverInTx(tx, [event]);
		doc.events[request] = encoded;
		return { status: "applied" };
	}, ctx);
	run.h.resume();
	return result;
}
