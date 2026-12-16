import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { apply, decoder } from "@earendil-works/chord/delta";
import { compile, int, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { commitMetadataKey } from "./ingress.ts";

const docIdRowValidator = compile(obj({ id: int() }));
const revisionRowValidator = compile(obj({ kind: str(), content: str() }));
const cursorsDocValidator = compile(obj({ cursors: map(unknown()) }, { open: true }));
const commitMetaValidator = compile(obj({ seq: int({ minimum: 1 }), sha: str({ minLength: 1 }), base: str() }));
const settledMetaEntrySchema = obj({ settledAt: num(), variant: opt(str()), note: opt(str()) }, { open: true });
const pendingOpsDocValidator = compile(obj({ settledMeta: opt(map(settledMetaEntrySchema)) }, { open: true }));

function canOpenSqlite(dbPath: string | undefined, instanceId: string | number | undefined): dbPath is string {
	return Boolean(dbPath) && instanceId !== undefined && String(instanceId) !== "" && existsSync(dbPath ?? "");
}

/**
 * Reads and replays every active Chord document of `kind` for `conversation:<instanceId>` from a read-only SQLite
 * snapshot (`PETRUS_DB_PATH`). Returns an empty array when the database or matching documents do not exist.
 */
export function readSqliteConversationDocs(
	dbPath: string | undefined,
	instanceId: string | number | undefined,
	kind: string,
): readonly unknown[] {
	if (!canOpenSqlite(dbPath, instanceId)) {
		return [];
	}
	const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
	try {
		const rows = db
			.prepare(
				"SELECT id FROM chord_documents WHERE namespace = ? AND kind IN (?, ?) AND retired_at IS NULL ORDER BY id ASC",
			)
			.all(`conversation:${String(instanceId)}`, kind, JSON.stringify(kind));
		return replayMatchingDocRows(db, rows);
	} finally {
		db.close();
	}
}

function replayMatchingDocRows(db: DatabaseSync, rows: readonly unknown[]): readonly unknown[] {
	const docs: unknown[] = [];
	for (const row of rows) {
		const checked = docIdRowValidator.validate(row);
		if (checked.ok) {
			docs.push(replayDocumentRevisions(db, checked.value.id));
		}
	}
	return docs;
}

function readConversationDocFromSqlite(
	dbPath: string | undefined,
	instanceId: string | number | undefined,
	kind: string,
): unknown {
	return readSqliteConversationDocs(dbPath, instanceId, kind)[0];
}

/**
 * Reads the committed Git SHA recorded for `(instanceId, seq)` from `SensorCursorsDoc` in a read-only SQLite
 * snapshot (`PETRUS_DB_PATH`). Returns `undefined` if the database, document, or cursor entry does not exist.
 */
export function readCommitShaFromSqlite(
	dbPath: string | undefined,
	instanceId: string | number | undefined,
	seq: number,
): string | undefined {
	const state = readConversationDocFromSqlite(dbPath, instanceId, "petrus.host.sensor-cursors");
	return state === undefined ? undefined : extractCommitSha(state, seq);
}

/**
 * Reads the most recent settled `gate.approve_action` publish decision note from `PendingOpsDoc` in a read-only
 * SQLite snapshot (`PETRUS_DB_PATH`). Returns `undefined` when no publish approval note is recorded.
 */
export function readApprovalNoteFromSqlite(
	dbPath: string | undefined,
	instanceId: string | number | undefined,
): string | undefined {
	const state = readConversationDocFromSqlite(dbPath, instanceId, "petrus.pending-ops");
	return state === undefined ? undefined : extractApprovalNote(state);
}

function replayDocumentRevisions(db: DatabaseSync, docId: number): unknown {
	const stmt = db.prepare("SELECT kind, content FROM chord_revisions WHERE document_id = ? ORDER BY seq ASC");
	const rows = stmt.all(docId);
	const dec = decoder();
	let value: unknown = undefined;
	for (const row of rows) {
		const checked = revisionRowValidator.validate(row);
		if (checked.ok) {
			value = applyRevisionRow(value, checked.value.kind, checked.value.content, dec);
		}
	}
	return value;
}

function applyRevisionRow(current: unknown, kind: string, content: string, dec: ReturnType<typeof decoder>): unknown {
	const parsed: unknown = JSON.parse(content);
	if (kind === "base") {
		return parsed;
	}
	if (kind === "delta" && Array.isArray(parsed)) {
		return apply(current, dec.decode(parsed));
	}
	return current;
}

function extractCommitSha(state: unknown, seq: number): string | undefined {
	const doc = cursorsDocValidator.validate(state);
	if (!doc.ok) {
		return undefined;
	}
	const meta = commitMetaValidator.validate(doc.value.cursors[commitMetadataKey(seq)]);
	return meta.ok ? meta.value.sha : undefined;
}

type PublishApprovalCandidate = {
	readonly opId: string;
	readonly opSeq: number;
	readonly settledAt: number;
	readonly note: string | undefined;
};

function parseOpSeq(opId: string): number {
	const match = /\/(\d+)$/.exec(opId);
	return match?.[1] !== undefined ? Number(match[1]) : -1;
}

function comparePublishApprovals(left: PublishApprovalCandidate, right: PublishApprovalCandidate): number {
	const timeDiff = right.settledAt - left.settledAt;
	if (timeDiff !== 0) {
		return timeDiff;
	}
	const seqDiff = right.opSeq - left.opSeq;
	return seqDiff !== 0 ? seqDiff : right.opId.localeCompare(left.opId);
}

function extractApprovalNote(state: unknown): string | undefined {
	const doc = pendingOpsDocValidator.validate(state);
	if (!doc.ok || doc.value.settledMeta === undefined) {
		return undefined;
	}
	const candidates = collectPublishApprovals(doc.value.settledMeta);
	candidates.sort(comparePublishApprovals);
	return candidates[0]?.note;
}

function collectPublishApprovals(
	settledMeta: Readonly<
		Record<string, { readonly settledAt: number; readonly variant?: string; readonly note?: string }>
	>,
): PublishApprovalCandidate[] {
	const approvals: PublishApprovalCandidate[] = [];
	for (const [opId, meta] of Object.entries(settledMeta)) {
		if (opId.startsWith("gate.approve_action/") && meta.variant === "publish") {
			approvals.push({
				opId,
				opSeq: parseOpSeq(opId),
				settledAt: meta.settledAt,
				note: trimmedNoteOf(meta.note),
			});
		}
	}
	return approvals;
}

function trimmedNoteOf(raw: string | undefined): string | undefined {
	const trimmed = (raw ?? "").trim();
	return trimmed === "" ? undefined : trimmed;
}
