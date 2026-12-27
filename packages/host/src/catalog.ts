import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationDocToken, ConversationId, Tx } from "@earendil-works/pi-durable";
import { defineDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { DeclarativeDriverBinding, DeclarativeIngressBinding } from "./manifest.ts";
import type { WorkflowVersionId } from "./seams.ts";
import { formatWorkflowVersionId, workflowVersionId } from "./seams.ts";

type StoredDriverBinding = {
	readonly driver: string;
	readonly config: Record<string, JsonValue>;
};

type StoredIngressBinding = {
	readonly id: string;
	readonly kind: string;
	readonly source: string;
	readonly config: Record<string, JsonValue>;
	readonly instanceId?: string;
};

/** One immutable deployed workflow version stored in `WorkflowCatalogDoc`. */
export type StoredWorkflowVersion = {
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly hash: string;
	readonly pnetSource: string;
	readonly subFiles?: Record<string, string>;
	readonly bindings: Record<string, StoredDriverBinding>;
	readonly ingress?: StoredIngressBinding[];
	readonly startLimit?: number;
	readonly deployedAt: number;
	readonly archivedAt?: number;
};

/** One workflow instance tracked in `WorkflowCatalogDoc`. Finished instances set `archivedAt` (tombstone). */
export type StoredInstanceRecord = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly metadata?: Record<string, JsonValue>;
	/** `false` until initial tokens have been durably admitted; omitted/`true` once initialized. */
	readonly initialized?: boolean;
	/** Deterministic request id used for initial token admission so crash recovery replays idempotently. */
	readonly initRequestId?: string;
	/** Pending initial marking stored until `initialized` becomes `true`. */
	readonly pendingInitialTokens?: Record<string, JsonValue[]>;
};

/** Root-conversation durable catalog of immutable workflow versions and instance records. */
export type WorkflowCatalogState = {
	readonly versions: Record<string, StoredWorkflowVersion>;
	readonly latest: Record<string, WorkflowVersionId>;
	readonly instances: Record<string, StoredInstanceRecord>;
};

/** Durable root-conversation document storing immutable workflow versions and instance tombstones. */
export const WorkflowCatalogDoc: ConversationDocToken<WorkflowCatalogState> = defineDoc<WorkflowCatalogState>({
	kind: "petrus.host.workflow-catalog",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ versions: {}, latest: {}, instances: {} }),
	checkpointWhen: () => false,
});

/** One persisted delivery receipt scoped to `(instance, integration, deliveryKey)`. */
export type DeliveryReceipt = {
	fingerprint: string;
	at: number;
	firingIds: string[];
};

/** Conversation-scoped durable delivery receipts keyed by `<integration>\0<deliveryKey>`. */
export type DeliveryReceiptsState = {
	initialized: boolean;
	receipts: Record<string, DeliveryReceipt>;
};

/** Durable per-instance document storing integration-scoped delivery receipts for idempotent host delivery. */
export const DeliveryReceiptsDoc: ConversationDocToken<DeliveryReceiptsState> = defineDoc<DeliveryReceiptsState>({
	kind: "petrus.host.delivery-receipts",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ initialized: false, receipts: {} }),
	checkpointWhen: () => false,
});

/** Conversation-scoped durable sensor cursors keyed by sensor cursor key (e.g. `git.local:<scope>`). */
export type SensorCursorsState = {
	readonly cursors: Record<string, JsonValue>;
};

/** Durable per-instance document storing ingress sensor cursors so restarts preserve monotonic sequences. */
export const SensorCursorsDoc: ConversationDocToken<SensorCursorsState> = defineDoc<SensorCursorsState>({
	kind: "petrus.host.sensor-cursors",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ cursors: {} }),
	checkpointWhen: () => false,
});

/** Root-conversation durable bindings mapping external CLI agent operations (`instanceId::opId`) to conversation ids. */
export type ExternalAgentBindingsState = {
	readonly bindings: Record<string, string>;
};

/** Durable root-conversation document persisting external CLI agent (`cmd`/`antigravity`) dispatch handles across restarts. */
export const ExternalAgentBindingsDoc: ConversationDocToken<ExternalAgentBindingsState> =
	defineDoc<ExternalAgentBindingsState>({
		kind: "petrus.host.external-agent-bindings",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ bindings: {} }),
		checkpointWhen: () => false,
	});

/** Input payload hashed to derive a workflow version's immutable SHA-256 identity. */
export type WorkflowHashInput = {
	readonly workflowId: string;
	readonly pnetSource: string;
	readonly subFiles?: Readonly<Record<string, string>>;
	readonly bindings: Readonly<Record<string, DeclarativeDriverBinding>>;
	readonly ingress?: readonly DeclarativeIngressBinding[];
	readonly startLimit?: number;
};

/** Computes a deterministic SHA-256 hex digest over a workflow's canonical definition. */
export function computeWorkflowHash(input: WorkflowHashInput): string {
	const canonical = canonicalJson({
		workflowId: input.workflowId,
		pnetSource: input.pnetSource,
		subFiles: input.subFiles ?? null,
		bindings: input.bindings,
		ingress: input.ingress ?? null,
		startLimit: input.startLimit ?? null,
	});
	return createHash("sha256").update(canonical).digest("hex");
}

/** Computes the canonical immutable version id and SHA-256 hash for a workflow deployment. */
export function resolveWorkflowIdentity(input: WorkflowHashInput): {
	readonly hash: string;
	readonly versionId: WorkflowVersionId;
} {
	const hash = computeWorkflowHash(input);
	return { hash, versionId: formatWorkflowVersionId(input.workflowId, hash) };
}

/** Inserts an immutable workflow version (idempotent on identical hash) and updates `latest[workflowId]`. */
export async function upsertWorkflowVersion(
	tx: Tx,
	input: WorkflowHashInput,
	deployedAt: number,
): Promise<{ readonly version: StoredWorkflowVersion; readonly created: boolean }> {
	const draft = await tx.doc(WorkflowCatalogDoc, ROOT_CONVERSATION_ID);
	const { hash, versionId } = resolveWorkflowIdentity(input);
	const existing = Object.hasOwn(draft.versions, versionId) ? draft.versions[versionId] : undefined;
	if (existing !== undefined) {
		draft.latest[input.workflowId] = versionId;
		return { version: cloneStoredVersion(existing), created: false };
	}
	const stored = buildStoredVersion(input, hash, versionId, deployedAt);
	draft.versions[versionId] = stored;
	draft.latest[input.workflowId] = versionId;
	return { version: cloneStoredVersion(stored), created: true };
}

/** Persists a new instance record in `WorkflowCatalogDoc`. */
export async function recordInstanceInTx(tx: Tx, record: StoredInstanceRecord): Promise<void> {
	const draft = await tx.doc(WorkflowCatalogDoc, ROOT_CONVERSATION_ID);
	draft.instances[String(record.instanceId)] = cloneInstanceRecord(record);
}

/** Removes an uninitialized instance record from `WorkflowCatalogDoc` when initial token admission fails. */
export async function removeInstanceInTx(tx: Tx, instanceId: ConversationId): Promise<void> {
	const draft = await tx.doc(WorkflowCatalogDoc, ROOT_CONVERSATION_ID);
	Reflect.deleteProperty(draft.instances, String(instanceId));
}

/** Marks an instance as initialized and clears `pendingInitialTokens` after initial admission commits. */
export function markInstanceInitializedInTx(
	tx: Tx,
	instanceId: ConversationId,
): Promise<StoredInstanceRecord | undefined> {
	return updateInstanceInTx(tx, instanceId, (existing) => ({
		instanceId: existing.instanceId,
		workflowId: existing.workflowId,
		versionId: workflowVersionId(existing.versionId),
		createdAt: existing.createdAt,
		initialized: true,
		...cloneInstanceMetaFields(existing),
	}));
}

/** Tombstones an instance by setting `archivedAt` without physically deleting its record. */
export function archiveInstanceInTx(
	tx: Tx,
	instanceId: ConversationId,
	archivedAt: number,
): Promise<StoredInstanceRecord | undefined> {
	return updateInstanceInTx(tx, instanceId, (existing) =>
		existing.archivedAt !== undefined
			? cloneInstanceRecord(existing)
			: { ...cloneInstanceRecord(existing), archivedAt },
	);
}

async function updateInstanceInTx(
	tx: Tx,
	instanceId: ConversationId,
	transform: (existing: Readonly<StoredInstanceRecord>) => StoredInstanceRecord,
): Promise<StoredInstanceRecord | undefined> {
	const draft = await tx.doc(WorkflowCatalogDoc, ROOT_CONVERSATION_ID);
	const key = String(instanceId);
	const existing = Object.hasOwn(draft.instances, key) ? draft.instances[key] : undefined;
	if (existing === undefined) {
		return undefined;
	}
	const updated = transform(existing);
	draft.instances[key] = updated;
	return cloneInstanceRecord(updated);
}

/** Returns every workflow version id referenced by at least one non-archived instance (or explicitly extra live ids). */
export function collectActiveVersionIds(
	catalog: Readonly<WorkflowCatalogState>,
	extraInstanceIds?: ReadonlySet<string>,
): readonly WorkflowVersionId[] {
	const active = new Set<WorkflowVersionId>();
	for (const instance of Object.values(catalog.instances)) {
		if (instance.archivedAt === undefined || extraInstanceIds?.has(String(instance.instanceId)) === true) {
			active.add(workflowVersionId(instance.versionId));
		}
	}
	return [...active].sort();
}

function buildStoredVersion(
	input: WorkflowHashInput,
	hash: string,
	versionId: WorkflowVersionId,
	deployedAt: number,
): StoredWorkflowVersion {
	return {
		workflowId: input.workflowId,
		versionId,
		hash,
		pnetSource: input.pnetSource,
		bindings: cloneBindings(input.bindings),
		deployedAt,
		...(input.subFiles !== undefined ? { subFiles: { ...input.subFiles } } : {}),
		...(input.ingress !== undefined ? { ingress: input.ingress.map(cloneIngress) } : {}),
		...(input.startLimit !== undefined ? { startLimit: input.startLimit } : {}),
	};
}

/** Returns a deeply detached copy of a stored workflow version so callers cannot mutate cached catalog state. */
export function cloneStoredVersion(version: Readonly<StoredWorkflowVersion>): StoredWorkflowVersion {
	return {
		workflowId: version.workflowId,
		versionId: workflowVersionId(version.versionId),
		hash: version.hash,
		pnetSource: version.pnetSource,
		bindings: cloneBindings(version.bindings),
		deployedAt: version.deployedAt,
		...(version.subFiles !== undefined ? { subFiles: { ...version.subFiles } } : {}),
		...(version.ingress !== undefined ? { ingress: version.ingress.map(cloneIngress) } : {}),
		...(version.startLimit !== undefined ? { startLimit: version.startLimit } : {}),
		...(version.archivedAt !== undefined ? { archivedAt: version.archivedAt } : {}),
	};
}

function cloneBindings(
	bindings: Readonly<Record<string, DeclarativeDriverBinding>>,
): Record<string, StoredDriverBinding> {
	return Object.fromEntries(
		Object.entries(bindings).map(([name, binding]) => [
			name,
			{ driver: binding.driver, config: cloneJsonRecord(binding.config) },
		]),
	);
}

function cloneIngress(binding: Readonly<DeclarativeIngressBinding>): StoredIngressBinding {
	return {
		id: binding.id,
		kind: binding.kind,
		source: binding.source,
		config: cloneJsonRecord(binding.config),
		...(binding.instanceId !== undefined ? { instanceId: binding.instanceId } : {}),
	};
}

function cloneInstanceRecord(record: Readonly<StoredInstanceRecord>): StoredInstanceRecord {
	return {
		instanceId: record.instanceId,
		workflowId: record.workflowId,
		versionId: workflowVersionId(record.versionId),
		createdAt: record.createdAt,
		...cloneInstanceMetaFields(record),
		...cloneInstanceInitFields(record),
	};
}

function cloneInstanceMetaFields(
	record: Readonly<StoredInstanceRecord>,
): Pick<StoredInstanceRecord, "archivedAt" | "metadata"> {
	return {
		...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
		...(record.metadata !== undefined ? { metadata: cloneJsonRecord(record.metadata) } : {}),
	};
}

function cloneInstanceInitFields(
	record: Readonly<StoredInstanceRecord>,
): Pick<StoredInstanceRecord, "initialized" | "initRequestId" | "pendingInitialTokens"> {
	return {
		...(record.initialized !== undefined ? { initialized: record.initialized } : {}),
		...(record.initRequestId !== undefined ? { initRequestId: record.initRequestId } : {}),
		...(record.pendingInitialTokens !== undefined
			? { pendingInitialTokens: cloneTokenMap(record.pendingInitialTokens) }
			: {}),
	};
}

function cloneTokenMap(tokens: Readonly<Record<string, readonly JsonValue[]>>): Record<string, JsonValue[]> {
	return Object.fromEntries(
		Object.entries(tokens).map(([place, list]) => [place, list.map((item) => copyJson(item))]),
	);
}

function cloneJsonRecord(record: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
	return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, copyJson(value)]));
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	}
	const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}
