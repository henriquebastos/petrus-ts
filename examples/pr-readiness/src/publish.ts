import type { Stats } from "node:fs";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_STALE_LOCK_MS = 500;
let lockTokenSeq = 0;

/** Structured input rendered into one idempotent local readiness report entry. */
export type PublishReportInput = {
	readonly instanceId: string | number;
	readonly operationId: string;
	readonly seq: number;
	readonly sha?: string;
	readonly summary?: string;
	readonly maxLockAttempts?: number;
	readonly staleLockMs?: number;
	readonly now?: () => number;
};

/** Result of an idempotent local publication attempt. */
export type PublishReportResult = {
	readonly written: boolean;
	readonly marker: string;
	readonly path: string;
};

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/**
 * Returns the operation idempotency key `${instanceId}:${operationId}` (plus `:${sha}` when a commit SHA is present
 * so independent ephemeral runs on different commits never collide even if they reuse an in-memory instance id).
 */
export function publicationKey(instanceId: string | number, operationId: string, sha?: string): string {
	return sha ? `${String(instanceId)}:${operationId}:${sha}` : `${String(instanceId)}:${operationId}`;
}

/** Returns the HTML comment marker identifying one instance's publication operation. */
export function publicationMarker(instanceId: string | number, operationId: string, sha?: string): string {
	return `<!-- petrus-op=${publicationKey(instanceId, operationId, sha)} -->`;
}

/** Checks whether a report file already contains the idempotency marker for `(instanceId, operationId, sha?)`. */
export function hasPublicationMarker(
	content: string,
	instanceId: string | number,
	operationId: string,
	sha?: string,
): boolean {
	return content.includes(publicationMarker(instanceId, operationId, sha));
}

/** Renders one Markdown readiness report section carrying the idempotency marker. */
export function renderPublicationEntry(input: PublishReportInput): string {
	const shaLine = input.sha ? `Commit: \`${input.sha}\`\n` : "";
	const summaryLine = input.summary ? `${input.summary}\n` : "";
	return [
		`## PR Readiness Report (seq ${String(input.seq)})`,
		"",
		`${shaLine}${summaryLine}${publicationMarker(input.instanceId, input.operationId, input.sha)}`,
		"",
	].join("\n");
}

/**
 * Appends a readiness report entry to `reportPath` only when its `<!-- petrus-op=... -->` marker is absent.
 * Uses an atomic directory lock (with PID-liveness and stale-mtime crash recovery) around read-modify-write and
 * temp-file rename so concurrent publishers never lose entries and crashes never leave a wedged lock or torn report.
 */
export function publishReportIdempotently(reportPath: string, input: PublishReportInput): PublishReportResult {
	mkdirSync(dirname(reportPath), { recursive: true });
	const lockOptions: LockOptions = {
		maxAttempts: input.maxLockAttempts ?? 400,
		staleLockMs: input.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
		...(input.now !== undefined ? { now: input.now } : {}),
	};
	return withReportLock(reportPath, lockOptions, () => publishLocked(reportPath, input));
}

function publishLocked(reportPath: string, input: PublishReportInput): PublishReportResult {
	const marker = publicationMarker(input.instanceId, input.operationId, input.sha);
	const existing = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
	if (hasPublicationMarker(existing, input.instanceId, input.operationId, input.sha)) {
		return { written: false, marker, path: reportPath };
	}
	const entry = renderPublicationEntry(input);
	const nextContent = existing === "" ? entry : `${existing.trimEnd()}\n\n${entry}`;
	writeFileAtomically(reportPath, nextContent, publicationKey(input.instanceId, input.operationId, input.sha));
	return { written: true, marker, path: reportPath };
}

type LockOptions = {
	readonly maxAttempts: number;
	readonly staleLockMs: number;
	readonly now?: () => number;
};

type InspectedLockDir = {
	readonly mtimeMs: number;
	readonly hasOwner: boolean;
};

type ParsedLockOwner = {
	readonly pid: number;
	readonly raw: string;
};

function nextOwnerToken(): string {
	lockTokenSeq += 1;
	return `${String(process.pid)}:${String(process.hrtime.bigint())}:${String(lockTokenSeq)}`;
}

function withReportLock<T>(reportPath: string, options: LockOptions, action: () => T): T {
	const lockDir = `${reportPath}.lock`;
	const ownerToken = acquireLockDir(lockDir, options);
	try {
		return action();
	} finally {
		releaseOwnedLockDir(lockDir, ownerToken);
	}
}

function acquireLockDir(lockDir: string, options: LockOptions): string {
	for (let attempt = 0; attempt < options.maxAttempts; attempt += 1) {
		const created = tryCreateOwnedLockDir(lockDir);
		if (created !== undefined) {
			return created;
		}
		const reclaimed = tryReclaimStaleLock(lockDir, options);
		if (reclaimed !== undefined) {
			return reclaimed;
		}
		Atomics.wait(sleepBuffer, 0, 0, 5);
	}
	throw new Error(`timed out acquiring report lock: ${lockDir}`);
}

function tryCreateOwnedLockDir(dir: string): string | undefined {
	if (!tryCreateEmptyDir(dir)) {
		return undefined;
	}
	const token = nextOwnerToken();
	writeLockOwner(dir, token);
	return token;
}

function tryCreateEmptyDir(dir: string): boolean {
	try {
		mkdirSync(dir);
		return true;
	} catch (error) {
		if (hasErrorCode(error, "EEXIST")) {
			return false;
		}
		throw error;
	}
}

function writeLockOwner(dir: string, token: string): void {
	try {
		writeFileSync(join(dir, "owner"), `${token}\n`, "utf8");
	} catch (error) {
		rmdirIfPresent(dir);
		throw error;
	}
}

function releaseOwnedLockDir(dir: string, ownerToken: string): void {
	if (readRawOwner(dir) !== ownerToken) {
		return;
	}
	removeVerifiedLockDir(dir, true);
}

function tryReclaimStaleLock(lockDir: string, options: LockOptions): string | undefined {
	if (!isLockDirStale(lockDir, options)) {
		return undefined;
	}
	const reclaimDir = `${lockDir}.reclaim`;
	if (!acquireReclaimDir(reclaimDir, options)) {
		return undefined;
	}
	try {
		return reclaimUnderGuard(lockDir, options);
	} finally {
		removeVerifiedLockDir(reclaimDir, false);
	}
}

function acquireReclaimDir(reclaimDir: string, options: LockOptions): boolean {
	if (tryCreateEmptyDir(reclaimDir)) {
		return true;
	}
	if (isReclaimDirStale(reclaimDir, options)) {
		removeVerifiedLockDir(reclaimDir, false);
	}
	return false;
}

function reclaimUnderGuard(lockDir: string, options: LockOptions): string | undefined {
	if (!isLockDirStale(lockDir, options)) {
		return undefined;
	}
	removeVerifiedLockDir(lockDir, true);
	return tryCreateOwnedLockDir(lockDir);
}

function isLockDirStale(dir: string, options: LockOptions): boolean {
	const inspected = inspectLockPath(dir, true);
	if (inspected === undefined) {
		return false;
	}
	const owner = inspected.hasOwner ? readLockOwner(dir) : undefined;
	if (owner !== undefined) {
		return !isPidAlive(owner.pid);
	}
	return isMtimeStale(inspected.mtimeMs, options);
}

function isReclaimDirStale(dir: string, options: LockOptions): boolean {
	const inspected = inspectLockPath(dir, false);
	return inspected !== undefined && isMtimeStale(inspected.mtimeMs, options);
}

function inspectLockPath(dir: string, allowOwnerFile: boolean): InspectedLockDir | undefined {
	const stat = lstatIfPresent(dir);
	if (stat === undefined) {
		return undefined;
	}
	if (!stat.isDirectory()) {
		throw new Error(`refusing to touch non-directory report lock path: ${dir}`);
	}
	const entries = readdirIfPresent(dir);
	if (entries === undefined) {
		return undefined;
	}
	const hasOwner = validateLockEntries(dir, entries, allowOwnerFile);
	return { mtimeMs: stat.mtimeMs, hasOwner };
}

function validateLockEntries(dir: string, entries: readonly string[], allowOwnerFile: boolean): boolean {
	if (entries.length === 0) {
		return false;
	}
	if (isExpectedOwnerOnly(entries, allowOwnerFile)) {
		assertOwnerIsRegularFile(dir);
		return true;
	}
	throw new Error(`refusing to remove report lock directory with unexpected contents: ${dir}`);
}

function isExpectedOwnerOnly(entries: readonly string[], allowOwnerFile: boolean): boolean {
	return allowOwnerFile && entries.length === 1 && entries[0] === "owner";
}

function assertOwnerIsRegularFile(dir: string): void {
	const stat = lstatIfPresent(join(dir, "owner"));
	if (stat !== undefined && !stat.isFile()) {
		throw new Error(`refusing to remove report lock directory with non-file owner entry: ${dir}`);
	}
}

function removeVerifiedLockDir(dir: string, allowOwnerFile: boolean): void {
	const inspected = inspectLockPath(dir, allowOwnerFile);
	if (inspected === undefined) {
		return;
	}
	if (inspected.hasOwner) {
		unlinkIfPresent(join(dir, "owner"));
	}
	rmdirIfPresent(dir);
}

function readRawOwner(dir: string): string | undefined {
	try {
		return readFileSync(join(dir, "owner"), "utf8").trim();
	} catch {
		return undefined;
	}
}

function readLockOwner(dir: string): ParsedLockOwner | undefined {
	const raw = readRawOwner(dir);
	if (raw === undefined) {
		return undefined;
	}
	const pid = parseOwnerPid(raw);
	return pid === undefined ? undefined : { pid, raw };
}

function parseOwnerPid(raw: string): number | undefined {
	const match = /^(\d+)(?::.+)?$/.exec(raw);
	const parsed = match?.[1] !== undefined ? Number(match[1]) : Number.NaN;
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return hasErrorCode(error, "EPERM");
	}
}

function isMtimeStale(mtimeMs: number, options: LockOptions): boolean {
	return options.now !== undefined && options.now() - mtimeMs >= options.staleLockMs;
}

function lstatIfPresent(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw error;
	}
}

function readdirIfPresent(dir: string): readonly string[] | undefined {
	try {
		return readdirSync(dir);
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw error;
	}
}

function unlinkIfPresent(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) {
			throw error;
		}
	}
}

function rmdirIfPresent(dir: string): void {
	try {
		rmdirSync(dir);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) {
			throw error;
		}
	}
}

function hasErrorCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function writeFileAtomically(reportPath: string, content: string, key: string): void {
	const dir = dirname(reportPath);
	const safeSuffix = key.replace(/[^A-Za-z0-9._-]/g, "_");
	const tempPath = join(dir, `.petrus-publish-${String(process.pid)}-${safeSuffix}.tmp`);
	writeFileSync(tempPath, content, "utf8");
	renameSync(tempPath, reportPath);
}
