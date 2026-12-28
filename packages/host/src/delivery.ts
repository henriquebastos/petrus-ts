import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import { cloneJsonIterative } from "@petrus/drivers";
import type { Binding, HandlerResult } from "@petrus/petri-net";
import { DEFAULT_RESULT, tokenKey } from "@petrus/petri-net";
import type { NetInstance, SourceEvent } from "@petrus/runtime";
import type { SensorCursorsState } from "./catalog.ts";
import { DeliveryReceiptsDoc, SensorCursorsDoc } from "./catalog.ts";

/** One durable sensor cursor write attached to an atomic scoped delivery. */
export type ScopedCursorUpdate = {
	readonly key: string;
	readonly value: JsonValue;
	/**
	 * Optional compare-and-swap precondition for crash-recovery retries: on a repeated receipt, the cursor is updated
	 * only when this delivery last advanced that cursor and its original condition and value still match.
	 */
	readonly clearPendingMatching?: JsonValue | undefined;
};

/** One scoped atomic delivery request committed by a host integration or ingress sensor. */
export type ScopedDeliveryRequest = {
	/** Integration or sensor scope isolating receipts, cursors, and metadata on the same instance. */
	readonly integration: string;
	/** Integration-specific idempotency key for this delivery. */
	readonly deliveryKey: string;
	/** Source events in delivery order. Validation does not depend on the marking. */
	readonly events: readonly SourceEvent[];
	/** Optional original envelope/content identity (e.g. Git commit SHA + base) compared on retries. */
	readonly contentKey?: JsonValue | undefined;
	/** Optional durable sensor cursor update committed atomically with delivery acceptance. */
	readonly cursor?: ScopedCursorUpdate | undefined;
	/** Optional scoped sensor metadata entries committed atomically with delivery acceptance. */
	readonly metadata?: Readonly<Record<string, JsonValue>> | undefined;
};

/** Outcome of one atomic scoped delivery: newly applied or idempotently recognized from its receipt. */
export type ScopedDeliveryResult =
	| { readonly kind: "applied"; readonly at: number; readonly firingIds: readonly string[] }
	| { readonly kind: "repeated"; readonly at: number; readonly firingIds: readonly string[] };

/** Unambiguous tagged integration identifier for public host deliveries (disjoint from manifest sensors). */
export function hostIntegrationScope(integration: string): string {
	return JSON.stringify(["host", integration]);
}

/** Unambiguous tagged integration identifier for a declarative sensor binding (disjoint from host deliveries). */
export function sensorIntegrationScope(kind: string, id: string): string {
	return JSON.stringify(["sensor", kind, id]);
}

/** Unambiguous receipt map key for `(integration, deliveryKey)`. */
export function scopedReceiptKey(integration: string, deliveryKey: string): string {
	return JSON.stringify([integration, deliveryKey]);
}

/** Unambiguous cursor key in `SensorCursorsDoc` isolated by integration and namespace. */
export function scopedCursorKey(integration: string, key: string): string {
	return JSON.stringify(["cursor", integration, key]);
}

/** Unambiguous metadata key in `SensorCursorsDoc` isolated by integration and namespace. */
export function scopedMetadataKey(integration: string, key: string): string {
	return JSON.stringify(["meta", integration, key]);
}

/** Deep-clones and strictly validates a source event so malformed envelopes fail before fingerprinting. */
const EVENT_KEYS = new Set(["transition", "binding", "result"]);
const RESULT_KEYS = new Set(["variant", "value"]);
const CURSOR_KEYS = new Set(["key", "value", "clearPendingMatching"]);
const REQUEST_KEYS = new Set(["integration", "deliveryKey", "events", "contentKey", "cursor", "metadata"]);

export function assertAllowedKeys(
	obj: Readonly<Record<string, unknown>>,
	allowed: ReadonlySet<string>,
	label: string,
): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) {
			throw new RangeError(`unexpected property "${key}" on ${label}`);
		}
	}
}

/** Validate and copy the source event before the first asynchronous host operation. */
export function detachSourceEvent(event: SourceEvent): SourceEvent {
	if (!isPlainObject(event) || !isNonEmptyString(event.transition)) {
		throw new RangeError("delivery source event must specify a non-empty transition id");
	}
	assertAllowedKeys(event, EVENT_KEYS, "delivery source event");
	return {
		transition: event.transition,
		...(event.binding !== undefined ? { binding: detachBinding(event.binding) } : {}),
		...(event.result !== undefined ? { result: detachHandlerResult(event.result) } : {}),
	};
}

/** Deep-clones and strictly validates an entire scoped delivery request at the ingress boundary. */
export function detachScopedDeliveryRequest(request: ScopedDeliveryRequest): ScopedDeliveryRequest {
	checkScopeFields(request);
	assertAllowedKeys(request, REQUEST_KEYS, "delivery request");
	return {
		integration: request.integration,
		deliveryKey: request.deliveryKey,
		events: Array.from(request.events, detachSourceEvent),
		...(request.contentKey !== undefined ? { contentKey: strictCloneJson(request.contentKey) } : {}),
		...(request.cursor !== undefined ? { cursor: detachCursorUpdate(request.cursor) } : {}),
		...(request.metadata !== undefined ? { metadata: detachRecord(request.metadata) } : {}),
	};
}

/** Canonical ordered fingerprint over events, optional original content identity, and optional delivery metadata. */
export function canonicalDeliveryFingerprint(
	events: readonly SourceEvent[],
	contentKey: JsonValue | undefined,
	metadata?: Readonly<Record<string, JsonValue>>,
): string {
	const normalized = events.map((event) => {
		const binding = event.binding ?? {};
		const result = event.result ?? DEFAULT_RESULT;
		return [event.transition, tokenKey(binding), result.variant, tokenKey(result.value)];
	});
	const metadataKey = metadata === undefined ? null : tokenKey(metadata);
	return JSON.stringify({
		events: normalized,
		content: contentKey === undefined ? null : tokenKey(contentKey),
		metadata: metadataKey,
	});
}

/**
 * Executes one atomic scoped delivery inside `tx`:
 * 1. Verifies `instance.conversationId === conversationId` so receipts and effects always target the same instance.
 * 2. Detaches the request envelope so fingerprint and committed firing are guaranteed identical.
 * 3. Looks up `(integration, deliveryKey)` receipt BEFORE checking source enablement.
 * 4. On exact match, returns `repeated` without rewinding newer cursor/metadata (only updating the cursor if
 *    the latest accepted update authorizes the same pending reset).
 * 5. On mismatched payload/order/contentKey/metadata, rejects with a conflict error.
 * 6. Otherwise fires all ordered source events, records the receipt, and persists scoped cursor/metadata atomically.
 */
const activeScopedDeliveries = new WeakMap<Tx, Set<ConversationId>>();

async function withScopedTxLock<T>(tx: Tx, conversationId: ConversationId, run: () => Promise<T>): Promise<T> {
	const active = activeScopedDeliveries.get(tx) ?? new Set<ConversationId>();
	if (active.has(conversationId)) {
		throw new Error("concurrent scoped deliveries on the same transaction are not allowed");
	}
	active.add(conversationId);
	activeScopedDeliveries.set(tx, active);
	try {
		return await run();
	} finally {
		active.delete(conversationId);
	}
}

/** Commit a batch, its receipt and any sensor updates in the caller’s transaction. */
export async function deliverScopedInTx(
	tx: Tx,
	conversationId: ConversationId,
	instance: Pick<NetInstance, "conversationId" | "deliverInTx">,
	rawRequest: ScopedDeliveryRequest,
): Promise<ScopedDeliveryResult> {
	assertMatchingConversation(conversationId, instance.conversationId);
	const request = detachScopedDeliveryRequest(rawRequest);
	checkScopeFields(request);
	return withScopedTxLock(tx, conversationId, async () => {
		const receipts = await tx.doc(DeliveryReceiptsDoc, conversationId);
		if (!isPlainObject(receipts.receipts)) {
			throw new Error("stored delivery receipts document is malformed");
		}
		const receiptKey = scopedReceiptKey(request.integration, request.deliveryKey);
		const fingerprint = canonicalDeliveryFingerprint(request.events, request.contentKey, request.metadata);
		const existing = Object.hasOwn(receipts.receipts, receiptKey) ? receipts.receipts[receiptKey] : undefined;
		if (existing !== undefined) {
			const repeated = buildValidatedRepeatedResult(existing, fingerprint, request);
			await clearMatchingPendingCursorInTx(tx, conversationId, request);
			return repeated;
		}
		const preparedWrites = cursorWriteEntries(request);
		// Open SensorCursorsDoc BEFORE firing so an incompatible cursor doc version cannot leave a partial firing+receipt.
		const cursorsDoc = await openCursorsIfNeeded(tx, conversationId, preparedWrites);
		const delivered = await instance.deliverInTx(tx, request.events);
		const firingIds = delivered.firings.map(({ id }) => id);
		receipts.receipts[receiptKey] = { fingerprint, at: delivered.at, firingIds: [...firingIds] };
		applyPreparedCursorWrites(cursorsDoc, preparedWrites);
		return { kind: "applied", at: delivered.at, firingIds };
	});
}

/**
 * Looks up an already-committed delivery receipt on an archived instance without compiling or executing the workflow.
 * Returns `repeated` on exact match, throws on payload/order conflict, or throws archived when no receipt exists.
 */
export async function lookupArchivedDeliveryReceipt(
	harness: Pick<Harness, "snapshot">,
	conversationId: ConversationId,
	rawRequest: ScopedDeliveryRequest,
	context: Context,
): Promise<ScopedDeliveryResult> {
	const request = detachScopedDeliveryRequest(rawRequest);
	checkScopeFields(request);
	const receipts = await harness.snapshot(DeliveryReceiptsDoc, conversationId, context);
	if (receipts === undefined) {
		throw new Error(`instance ${String(conversationId)} is archived`);
	}
	if (!isPlainObject(receipts.receipts)) {
		throw new Error("stored delivery receipts document is malformed");
	}
	const receiptKey = scopedReceiptKey(request.integration, request.deliveryKey);
	const existing = Object.hasOwn(receipts.receipts, receiptKey) ? receipts.receipts[receiptKey] : undefined;
	if (existing === undefined) {
		throw new Error(`instance ${String(conversationId)} is archived`);
	}
	const fingerprint = canonicalDeliveryFingerprint(request.events, request.contentKey, request.metadata);
	return buildValidatedRepeatedResult(existing, fingerprint, request);
}

/** Commits one scoped atomic delivery on `harness`. */
export async function commitScopedDelivery(
	harness: Pick<Harness, "commit">,
	conversationId: ConversationId,
	instance: Pick<NetInstance, "conversationId" | "deliverInTx">,
	request: ScopedDeliveryRequest,
	context: Context,
): Promise<ScopedDeliveryResult> {
	assertMatchingConversation(conversationId, instance.conversationId);
	const detached = detachScopedDeliveryRequest(request);
	return harness.commit((tx) => deliverScopedInTx(tx, conversationId, instance, detached), context);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((id) => typeof id === "string");
}

function isValidReceiptRecord(
	existing: unknown,
): existing is { readonly fingerprint: string; readonly at: number; readonly firingIds: readonly string[] } {
	if (!isPlainObject(existing)) {
		return false;
	}
	return (
		typeof existing.fingerprint === "string" &&
		typeof existing.at === "number" &&
		Number.isFinite(existing.at) &&
		isStringArray(existing.firingIds)
	);
}

function parseFiringSeq(id: string, transition: string | undefined): number | undefined {
	if (transition === undefined || !id.startsWith(`${transition}/`)) {
		return undefined;
	}
	const suffix = id.slice(transition.length + 1);
	if (!/^[1-9]\d*$/u.test(suffix)) {
		return undefined;
	}
	const seq = Number(suffix);
	return Number.isSafeInteger(seq) ? seq : undefined;
}

function isConsecutiveSeq(seq: number | undefined, prevSeq: number | undefined): seq is number {
	return seq !== undefined && (prevSeq === undefined || seq === prevSeq + 1);
}

function matchesOrderedFiringIds(firingIds: readonly string[], events: readonly SourceEvent[]): boolean {
	if (firingIds.length !== events.length) {
		return false;
	}
	const seqs = firingIds.map((id, i) => parseFiringSeq(id, events[i]?.transition));
	return seqs.every((seq, i) => isConsecutiveSeq(seq, i === 0 ? undefined : seqs[i - 1]));
}

function buildValidatedRepeatedResult(
	existing: unknown,
	fingerprint: string,
	request: ScopedDeliveryRequest,
): ScopedDeliveryResult {
	if (!isValidReceiptRecord(existing)) {
		throw new Error(
			`stored delivery receipt for integration "${request.integration}" key "${request.deliveryKey}" is malformed`,
		);
	}
	if (existing.fingerprint !== fingerprint) {
		throw new Error(
			`conflicting delivery payload or order for integration "${request.integration}" key "${request.deliveryKey}"`,
		);
	}
	if (!matchesOrderedFiringIds(existing.firingIds, request.events)) {
		throw new Error(
			`stored delivery receipt for integration "${request.integration}" key "${request.deliveryKey}" is malformed`,
		);
	}
	return { kind: "repeated", at: existing.at, firingIds: [...existing.firingIds] };
}

function assertMatchingConversation(expected: ConversationId, actual: ConversationId): void {
	if (actual !== expected) {
		throw new RangeError(
			`delivery target conversation ${String(expected)} does not match instance conversation ${String(actual)}`,
		);
	}
}

export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hasValidScopeNames(request: ScopedDeliveryRequest): boolean {
	return isPlainObject(request) && isNonEmptyString(request.integration) && isNonEmptyString(request.deliveryKey);
}

function checkScopeFields(request: ScopedDeliveryRequest): void {
	if (!hasValidScopeNames(request)) {
		throw new RangeError("delivery integration and deliveryKey must be non-empty strings");
	}
	if (!Array.isArray(request.events) || request.events.length === 0) {
		throw new RangeError("delivery must include at least one source event");
	}
}

function matchesExpectedCursor(current: JsonValue | undefined, expected: JsonValue): boolean {
	return current !== undefined && tokenKey(current) === tokenKey(expected);
}

function readCursorValue(cursors: Readonly<Record<string, JsonValue>>, key: string): JsonValue | undefined {
	return Object.hasOwn(cursors, key) ? cursors[key] : undefined;
}

// A pending write may be replayed after a lost acknowledgement. Only the last accepted delivery for this cursor
// can clear it, with the same value and condition as before. A sensor cannot supply that authority on retry.
function recoveryKey(integration: string, key: string): string {
	return JSON.stringify(["recovery", integration, key]);
}

function recoveryToken(deliveryKey: string, cursor: ScopedCursorUpdate): string | null {
	if (cursor.clearPendingMatching === undefined) return null;
	return tokenKey([deliveryKey, cursor.value, cursor.clearPendingMatching]);
}

async function clearMatchingPendingCursorInTx(
	tx: Tx,
	conversationId: ConversationId,
	request: ScopedDeliveryRequest,
): Promise<void> {
	if (request.cursor?.clearPendingMatching === undefined) return;
	const expected = request.cursor.clearPendingMatching;
	const cursors = await tx.doc(SensorCursorsDoc, conversationId);
	const authorized = readCursorValue(cursors.cursors, recoveryKey(request.integration, request.cursor.key));
	if (authorized !== recoveryToken(request.deliveryKey, request.cursor)) return;
	const cursorKey = scopedCursorKey(request.integration, request.cursor.key);
	if (matchesExpectedCursor(readCursorValue(cursors.cursors, cursorKey), expected)) {
		cursors.cursors[cursorKey] = copyJson(request.cursor.value);
	}
}

async function openCursorsIfNeeded(
	tx: Tx,
	conversationId: ConversationId,
	entries: readonly (readonly [string, JsonValue])[],
): Promise<SensorCursorsState | undefined> {
	if (entries.length === 0) {
		return undefined;
	}
	const doc = await tx.doc(SensorCursorsDoc, conversationId);
	if (!isPlainObject(doc.cursors)) {
		throw new Error("stored sensor cursors document is malformed");
	}
	return doc;
}

function applyPreparedCursorWrites(
	cursorsDoc: SensorCursorsState | undefined,
	entries: readonly (readonly [string, JsonValue])[],
): void {
	if (cursorsDoc === undefined) {
		return;
	}
	for (const [key, value] of entries) {
		cursorsDoc.cursors[key] = copyJson(value);
	}
}

function cursorWriteEntries(request: ScopedDeliveryRequest): readonly (readonly [string, JsonValue])[] {
	const cursorEntry =
		request.cursor === undefined
			? []
			: [
					[scopedCursorKey(request.integration, request.cursor.key), request.cursor.value] as const,
					[
						recoveryKey(request.integration, request.cursor.key),
						recoveryToken(request.deliveryKey, request.cursor),
					] as const,
				];
	const metadataEntries =
		request.metadata === undefined
			? []
			: Object.entries(request.metadata).map(
					([key, value]) => [scopedMetadataKey(request.integration, key), value] as const,
				);
	return [...cursorEntry, ...metadataEntries];
}

function strictCloneJson(value: unknown): JsonValue {
	if (value === undefined) {
		throw new RangeError("delivery value must be valid JSON");
	}
	const cloned = cloneJsonIterative(value);
	if (!cloned.ok) {
		throw new RangeError(`delivery value must be valid JSON: ${cloned.reason}`);
	}
	return cloned.value;
}

function detachCursorUpdate(cursor: ScopedCursorUpdate): ScopedCursorUpdate {
	if (!isPlainObject(cursor) || !isNonEmptyString(cursor.key)) {
		throw new RangeError("delivery cursor must be a plain object with a non-empty string key");
	}
	assertAllowedKeys(cursor, CURSOR_KEYS, "delivery cursor");
	return {
		key: cursor.key,
		value: strictCloneJson(cursor.value),
		...(cursor.clearPendingMatching !== undefined
			? { clearPendingMatching: strictCloneJson(cursor.clearPendingMatching) }
			: {}),
	};
}

function detachBinding(binding: Binding): Binding {
	if (!isPlainObject(binding)) {
		throw new RangeError("delivery event binding must be a plain JSON object");
	}
	return Object.fromEntries(Object.entries(binding).map(([k, v]) => [k, strictCloneJson(v)]));
}

function detachHandlerResult(result: HandlerResult): HandlerResult {
	if (!isPlainObject(result) || !isNonEmptyString(result.variant)) {
		throw new RangeError("delivery event result must specify a non-empty variant");
	}
	assertAllowedKeys(result, RESULT_KEYS, "delivery event result");
	return { variant: result.variant, value: strictCloneJson(result.value) };
}

function detachRecord(record: Readonly<Record<string, JsonValue>>): Readonly<Record<string, JsonValue>> {
	if (!isPlainObject(record)) {
		throw new RangeError("delivery metadata must be a plain JSON object");
	}
	return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, strictCloneJson(v)]));
}
