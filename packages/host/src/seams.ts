import type { Context } from "@earendil-works/chord/context";
import { processLock } from "@earendil-works/chord/workers/child";

/** Default maximum authored transition starts per workflow instance. */
export const DEFAULT_START_LIMIT = 500;

/** Default idle teardown delay (ms) before stopping an unobserved `followInstance` session. */
export const DEFAULT_LIVE_IDLE_MS = 30_000;

/** Default SQLite busy timeout (ms) used when opening the host database. */
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

/** Default Chord store owner name claimed by Pi Durable `StoreStorage`. */
export const DEFAULT_STORE_OWNER = "petrus.host";

/** Maximum single timer delay (ms) safe against 32-bit signed `setTimeout` overflow (~24.85 days). */
export const MAX_TIMER_SLICE_MS = 2_147_483_647;

/** Calls `callback` once after `delayMs`, unless the returned cancel function is called first. */
export type SetTimer = (callback: () => void, delayMs: number) => () => void;

/** Generates a unique nonce for a host or compiled workflow runtime instance. */
export type NonceSource = () => string;

/** Active single-writer lock held by one host process. */
export type HostLock = {
	readonly release: () => Promise<void>;
};

/** Seam that acquires a single-writer process lock for a host store. */
export type AcquireLock = (name: string, context: Context) => Promise<HostLock>;

/** Immutable version identifier of a deployed workflow (`<workflowId>@<sha256[:12]>`). */
export type WorkflowVersionId = string & { readonly __brand: "WorkflowVersionId" };

/** Brands an immutable workflow version identifier. */
export function workflowVersionId(id: string): WorkflowVersionId {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- brand constructor: the only place that creates a WorkflowVersionId
	return id as WorkflowVersionId;
}

/** Formats a workflow id and SHA-256 hex digest into its immutable version id. */
export function formatWorkflowVersionId(workflowId: string, hash: string): WorkflowVersionId {
	return workflowVersionId(`${workflowId}@${hash.slice(0, 12)}`);
}

/** Returns the Pi Durable extension name registered for a compiled workflow version. */
export function workflowExtensionName(versionId: WorkflowVersionId): string {
	return `petrus.wf:${versionId}`;
}

/**
 * Default single-writer lock implementation backed by Chord's kernel-enforced `processLock`.
 * The OS kernel automatically releases the lock if the holding process terminates uncleanly (e.g. `SIGKILL`).
 */
export const defaultAcquireLock: AcquireLock = (name, context) => processLock(name, context);
