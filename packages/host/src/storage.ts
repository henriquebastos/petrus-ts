import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Store } from "@earendil-works/chord";
import { openStore, sqliteBackend } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { StoreStorage } from "@earendil-works/pi-durable/storage/store";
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

/** Opened SQLite-backed Pi Durable `StoreStorage` together with its Chord `Store` and release hook. */
export type OpenedHostStorage = {
	readonly storage: StoreStorage;
	readonly store: Store;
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
	let store: Store | undefined;
	let storage: StoreStorage | undefined;
	try {
		const db = await openNodeSqliteDatabase(sqlitePath, {
			mode: "read-write",
			busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
		});
		store = await openStore(sqliteBackend(db), context);
		storage = await StoreStorage.open(store, options.owner ?? DEFAULT_STORE_OWNER, context);
		return createOpenedHandle(storage, store, lock, sqlitePath, lockName);
	} catch (error) {
		await cleanupPartial(storage, store, lock, context);
		throw error;
	}
}

function createOpenedHandle(
	storage: StoreStorage,
	store: Store,
	lock: HostLock,
	sqlitePath: string,
	lockName: string,
): OpenedHostStorage {
	let closed = false;
	return {
		storage,
		store,
		sqlitePath,
		lockName,
		close: async (closeContext) => {
			if (closed) {
				return;
			}
			closed = true;
			await cleanupPartial(storage, store, lock, closeContext);
		},
	};
}

async function cleanupPartial(
	storage: StoreStorage | undefined,
	store: Store | undefined,
	lock: HostLock,
	context: Context,
): Promise<void> {
	try {
		if (storage !== undefined) {
			await storage.close(context);
		}
	} finally {
		await closeStoreAndLock(store, lock, context);
	}
}

async function closeStoreAndLock(store: Store | undefined, lock: HostLock, context: Context): Promise<void> {
	try {
		if (store !== undefined) {
			await store.close(context);
		}
	} finally {
		await lock.release();
	}
}
