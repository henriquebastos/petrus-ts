import { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentId, Seq, Storage } from "@earendil-works/pi-durable";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import type { NetInstanceSnapshot, StartBudget } from "@petrus/runtime";
import { netInstanceRecord, parseNetInstanceRecord } from "@petrus/runtime";

/** One persisted revision entry in `chord_revisions` for a net instance document incarnation. */
export type RevisionEntry = {
	readonly seq: number;
	readonly kind: string;
};

/** One bounded page of exact revision sequences for a net instance document. */
export type RevisionPage = {
	readonly entries: readonly RevisionEntry[];
	readonly nextAfterSeq: number | undefined;
};

/** Materialized rewindable revision paired with its exact Chord sequence number. */
export type MaterializedRevision = {
	readonly seq: number;
	readonly snapshot: NetInstanceSnapshot;
};

/**
 * Read-only historical revision adapter over Chord's SQLite store.
 * Verifies exact document incarnation and exact `seq` existence before calling `Storage.document(id, seq)` (which is
 * an as-of read) so missing sequences are rejected instead of substituting nearby state.
 */
export type RevisionStore = {
	readonly listRevisions: (
		conversationId: ConversationId,
		options: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
		context: Context,
	) => Promise<RevisionPage>;
	readonly readRevision: (
		conversationId: ConversationId,
		seq: number,
		fallbackBudget: StartBudget,
		context: Context,
	) => Promise<MaterializedRevision>;
	readonly readRevisionsSince: (
		conversationId: ConversationId,
		afterSeq: number | undefined,
		limit: number,
		fallbackBudget: StartBudget,
		context: Context,
	) => Promise<readonly MaterializedRevision[]>;
	readonly close: () => void;
};

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 500;
const revRowValidator = compile(obj({ seq: int(), kind: str() }));
const seqRowValidator = compile(obj({ seq: int() }));

function prepareStatements(sqlitePath: string): {
	readonly db: DatabaseSync;
	readonly listStmt: ReturnType<DatabaseSync["prepare"]>;
	readonly exactStmt: ReturnType<DatabaseSync["prepare"]>;
} {
	const db = new DatabaseSync(sqlitePath, { readOnly: true });
	try {
		const listStmt = db.prepare(
			"SELECT seq, kind FROM chord_revisions WHERE document_id = ? AND seq > ? ORDER BY seq LIMIT ?",
		);
		const exactStmt = db.prepare("SELECT seq FROM chord_revisions WHERE document_id = ? AND seq = ? LIMIT 1");
		return { db, listStmt, exactStmt };
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Creates a read-only SQLite revision store paired with Pi Durable's `Storage` for one database file. */
export function createSqliteRevisionStore(sqlitePath: string, storage: Storage): RevisionStore {
	const { db, listStmt, exactStmt } = prepareStatements(sqlitePath);
	let closed = false;

	function assertOpen(): void {
		if (closed) {
			throw new Error("revision store is closed");
		}
	}

	async function liveDocumentId(conversationId: ConversationId, context: Context): Promise<DocumentId | undefined> {
		assertOpen();
		const record = await storage.findDocument(
			{ scope: { kind: "conversation", conversationId }, kind: netInstanceRecord.definition.kind },
			"current",
			context,
		);
		assertOpen();
		return record?.id;
	}

	async function listRevisions(
		conversationId: ConversationId,
		options: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
		context: Context,
	): Promise<RevisionPage> {
		const limit = boundedLimit(options.limit);
		const afterSeq = checkedAfterSeq(options.afterSeq);
		const docId = await liveDocumentId(conversationId, context);
		if (docId === undefined) {
			return { entries: [], nextAfterSeq: undefined };
		}
		const rows = listStmt.all(docId, afterSeq, limit + 1).map(parseRevisionRow);
		const hasMore = rows.length > limit;
		const entries = hasMore ? rows.slice(0, limit) : rows;
		return { entries, nextAfterSeq: hasMore ? entries.at(-1)?.seq : undefined };
	}

	async function readRevision(
		conversationId: ConversationId,
		seq: number,
		fallbackBudget: StartBudget,
		context: Context,
	): Promise<MaterializedRevision> {
		checkExactSeq(seq);
		const docId = await liveDocumentId(conversationId, context);
		if (docId === undefined) {
			throw new RangeError(`no net instance document exists for conversation ${String(conversationId)}`);
		}
		const exact = exactStmt.get(docId, seq);
		if (exact === undefined || !seqRowValidator.check(exact)) {
			throw new RangeError(`revision ${String(seq)} does not exist for instance ${String(conversationId)}`);
		}
		return materializeSeq(storage, docId, seq, fallbackBudget, context);
	}

	async function readRevisionsSince(
		conversationId: ConversationId,
		afterSeq: number | undefined,
		limit: number,
		fallbackBudget: StartBudget,
		context: Context,
	): Promise<readonly MaterializedRevision[]> {
		const checkedAfter = checkedAfterSeq(afterSeq);
		const checkedLim = boundedLimit(limit);
		const docId = await liveDocumentId(conversationId, context);
		if (docId === undefined) {
			return [];
		}
		const rows = listStmt.all(docId, checkedAfter, checkedLim).map(parseRevisionRow);
		const result: MaterializedRevision[] = [];
		for (const row of rows) {
			result.push(await materializeSeq(storage, docId, row.seq, fallbackBudget, context));
		}
		return result;
	}

	return {
		listRevisions,
		readRevision,
		readRevisionsSince,
		close: () => {
			if (!closed) {
				closed = true;
				db.close();
			}
		},
	};
}

async function materializeSeq(
	storage: Storage,
	docId: DocumentId,
	seq: number,
	fallbackBudget: StartBudget,
	context: Context,
): Promise<MaterializedRevision> {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- exact seq verified against chord_revisions.
	const stored = await storage.document(docId, seq as Seq, context);
	if (stored === undefined) {
		throw new RangeError(`revision ${String(seq)} could not be materialized`);
	}
	return { seq, snapshot: parseNetInstanceRecord(stored.value, fallbackBudget) };
}

function parseRevisionRow(raw: unknown): RevisionEntry {
	if (!revRowValidator.check(raw)) {
		throw new Error("invalid chord_revisions row shape");
	}
	return { seq: raw.seq, kind: raw.kind };
}

function boundedLimit(limit: number | undefined): number {
	const value = limit ?? DEFAULT_PAGE_LIMIT;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`revision page limit must be a positive integer, got ${String(value)}`);
	}
	return Math.min(value, MAX_PAGE_LIMIT);
}

function checkedAfterSeq(afterSeq: number | undefined): number {
	const value = afterSeq ?? 0;
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`afterSeq must be a nonnegative integer, got ${String(value)}`);
	}
	return value;
}

function checkExactSeq(seq: number): void {
	if (!Number.isSafeInteger(seq) || seq < 1) {
		throw new RangeError(`revision seq must be a positive integer, got ${String(seq)}`);
	}
}
