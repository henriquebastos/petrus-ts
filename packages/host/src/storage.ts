import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Store } from "@earendil-works/chord";
import { openStore, sqliteBackend } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { StoreStorage } from "@earendil-works/pi-durable/storage/store";
import type { RevisionStore } from "./revision-store.ts";
import { createSqliteRevisionStore } from "./revision-store.ts";
import type { AcquireLock, HostLock } from "./seams.ts";
import { DEFAULT_SQLITE_BUSY_TIMEOUT_MS, DEFAULT_STORE_OWNER, defaultAcquireLock } from "./seams.ts";

/** Options for opening a single-writer SQLite + Chord Store + Pi Durable `StoreStorage`. */
export type OpenHostStorageOptions = {
	readonly sqlitePath: string;
	readonly owner?: string;
	readonly lockName?: string;
	readonly busyTimeoutMs?: number;
	readonly acquireLock?: AcquireLock;
};

/** Opened SQLite-backed Pi Durable `StoreStorage` together with its Chord `Store`, read-only `RevisionStore`, and close hook. */
export type OpenedHostStorage = {
	readonly storage: StoreStorage;
	readonly store: Store;
	readonly revisionStore: RevisionStore;
	readonly sqlitePath: string;
	readonly lockName: string;
	readonly close: (context: Context) => Promise<void>;
};

/**
 * Canonicalizes `targetPath` by resolving symlinks on its nearest existing ancestor (e.g. `/tmp` -> `/private/tmp`)
 * so symlink aliases for the same SQLite database always map to the same canonical path.
 */
export function canonicalizeSqlitePath(targetPath: string): string {
	const resolved = resolve(targetPath);
	const tail: string[] = [];
	let current = resolved;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		tail.unshift(basename(current));
		current = parent;
	}
	const base = existsSync(current) ? realpathSync(current) : current;
	return tail.length === 0 ? base : join(base, ...tail);
}

/** Derives a short, deterministic lock name from the canonicalized SQLite path. */
export function hostLockNameForPath(sqlitePath: string): string {
	const digest = createHash("sha256").update(canonicalizeSqlitePath(sqlitePath)).digest("hex").slice(0, 16);
	return `petrus-host-${digest}`;
}

/**
 * Opens single-writer SQLite (`WAL` + `busy_timeout = 5000ms` by default), acquires `processLock`,
 * creates a Chord `Store`, and opens Pi Durable `StoreStorage` under `owner`.
 */
export async function openHostStorage(options: OpenHostStorageOptions, context: Context): Promise<OpenedHostStorage> {
	const sqlitePath = canonicalizeSqlitePath(options.sqlitePath);
	const lockName = options.lockName ?? hostLockNameForPath(sqlitePath);
	const acquire = options.acquireLock ?? defaultAcquireLock;
	const lock = await acquire(lockName, context);
	return openLockedStorage(sqlitePath, lockName, lock, options, context);
}

async function openLockedStorage(
	sqlitePath: string,
	lockName: string,
	lock: HostLock,
	options: OpenHostStorageOptions,
	context: Context,
): Promise<OpenedHostStorage> {
	let db: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined;
	let store: Store | undefined;
	let storage: StoreStorage | undefined;
	try {
		throwIfAborted(context);
		db = await openNodeSqliteDatabase(sqlitePath, {
			mode: "read-write",
			busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
		});
		throwIfAborted(context);
		store = await openStore(sqliteBackend(db), context);
		throwIfAborted(context);
		storage = await StoreStorage.open(store, options.owner ?? DEFAULT_STORE_OWNER, context);
		throwIfAborted(context);
		return createOpenedHandle(storage, store, lock, sqlitePath, lockName);
	} catch (error) {
		try {
			await cleanupPartial(storage, store, db, lock, withoutAbortSignal(context));
		} catch (rollbackError) {
			throw new AggregateError([error, rollbackError], "host storage open and rollback failed", {
				cause: rollbackError,
			});
		}
		throw error;
	}
}

function throwIfAborted(context: Context): void {
	if (context.abortSignal?.aborted === true) {
		throw abortReasonError(context.abortSignal.reason);
	}
}

function abortReasonError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error("aborted");
}

function createOpenedHandle(
	storage: StoreStorage,
	store: Store,
	lock: HostLock,
	sqlitePath: string,
	lockName: string,
): OpenedHostStorage {
	const revisionStore = createSqliteRevisionStore(sqlitePath, storage);
	let closePromise: Promise<void> | undefined;
	return {
		storage,
		store,
		revisionStore,
		sqlitePath,
		lockName,
		close: (closeContext) => {
			closePromise ??= (async () => {
				try {
					revisionStore.close();
				} finally {
					await cleanupPartial(storage, store, undefined, lock, withoutAbortSignal(closeContext));
				}
			})();
			return closePromise;
		},
	};
}

async function cleanupPartial(
	storage: StoreStorage | undefined,
	store: Store | undefined,
	db: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined,
	lock: HostLock,
	context: Context,
): Promise<void> {
	try {
		if (storage !== undefined) {
			await storage.close(context);
		}
	} finally {
		await closeStoreAndLock(store, db, lock, context);
	}
}

async function closeStoreAndLock(
	store: Store | undefined,
	db: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined,
	lock: HostLock,
	context: Context,
): Promise<void> {
	try {
		if (store !== undefined) {
			await store.close(context);
		} else if (db !== undefined) {
			await db.close();
		}
	} finally {
		await lock.release();
	}
}
