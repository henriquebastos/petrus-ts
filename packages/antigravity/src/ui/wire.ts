import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, lit, map, nullable, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";

// The shapes below are what the panel reads of the host's JSON. The objects are open: the host may send more
// fields than the panel reads. Branded ids of the host (`ConversationId`, `OperationId`) arrive as plain JSON.

/** An answer of the sidecar server: the value, or why it has none. */
export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** One choice of a human decision, as the host offers it (`DecisionOption` of `@petrus/drivers`). */
type WireDecisionOption = {
	readonly variant: string;
	readonly label: string;
	readonly description?: string;
};

/** An operation that waits for a person or an agent (`PendingOp` of `@petrus/drivers`), as the panel reads it. */
export type WirePendingOp = {
	readonly operationId: string;
	readonly instanceId: number;
	/** Sent in the inbox only (`InboxPendingItem` of `@petrus/host`). */
	readonly workflowId?: string;
	readonly transition: string;
	readonly kind: string;
	readonly prompt?: string;
	readonly options?: readonly WireDecisionOption[];
	readonly allowedVariants: readonly string[];
	readonly nullAcceptedVariants?: readonly string[];
	readonly variantColourNames?: Readonly<Record<string, string>>;
	readonly conversationId?: string;
	readonly createdAt: number;
	readonly deadlineAt?: number;
};

/** A faulted handler task (`FaultedOperationItem` of `@petrus/host`); `allowedVariants` only when the host knows them. */
export type WireFaultedOp = {
	readonly instanceId: number;
	readonly workflowId: string;
	readonly operationId: string;
	readonly transition: string;
	readonly binding: unknown;
	readonly allowedVariants?: readonly string[];
};

/** The start budget of a net instance (`StartBudget` of `@petrus/runtime`). */
export type WireBudget = {
	readonly ceiling: number;
	readonly used: number;
	readonly paused: boolean;
};

/** A net instance whose start budget is spent (`PausedBudgetItem` of `@petrus/host`). */
export type WirePausedBudget = {
	readonly instanceId: number;
	readonly workflowId: string;
	readonly budget: WireBudget;
};

const open = { open: true } as const;
type WireSchedulingFault = {
	readonly instanceId: number;
	readonly workflowId: string;
	readonly status:
		| { readonly status: "blocked"; readonly taskId: number; readonly blocked: string }
		| { readonly status: "faulted"; readonly taskId: number; readonly reason: string };
};
type WireBrokenInstance = { readonly instanceId: number; readonly workflowId: string; readonly message: string };

const schedulingFaultSchema: Schema<WireSchedulingFault> = obj(
	{
		instanceId: num(),
		workflowId: str(),
		status: union([
			obj({ status: lit("blocked"), taskId: num(), blocked: str() }, open),
			obj({ status: lit("faulted"), taskId: num(), reason: str() }, open),
		]),
	},
	open,
);
const brokenInstanceSchema: Schema<WireBrokenInstance> = obj(
	{ instanceId: num(), workflowId: str(), message: str() },
	open,
);

/** Everything that waits for the operator (`InboxSnapshot` of `@petrus/host`). */
export type WireInbox = {
	readonly pendingOps: readonly WirePendingOp[];
	readonly faultedOps: readonly WireFaultedOp[];
	readonly schedulingFaults: readonly WireSchedulingFault[];
	readonly brokenInstances: readonly WireBrokenInstance[];
	readonly pausedBudgets: readonly WirePausedBudget[];
};

/** One net instance of the list (`InstanceSummary` of `@petrus/host` with the sidecar's `metadata`). */
export type WireInstance = {
	readonly instanceId: number;
	readonly workflowId: string;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly budget: WireBudget;
	readonly inFlightCount: number;
	readonly pendingCount: number;
	readonly metadata?: Readonly<Record<string, unknown>>;
};

/** A handler task in flight (`Operation` of `@petrus/runtime`). */
export type WireInFlight = {
	readonly id: string;
	readonly transition: string;
	readonly binding: unknown;
};

/** The detail of one net instance (`InstanceSnapshot` of `@petrus/host`), as the panel reads it. */
export type WireInstanceSnapshot = {
	readonly instanceId: number;
	readonly workflowId: string;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly budget: WireBudget;
	readonly inFlight: readonly WireInFlight[];
	readonly pendingOps: readonly WirePendingOp[];
};

/** A Stop-hook alert: an agent conversation stopped while it still held operations. */
export type WireAlert = {
	readonly at: number;
	readonly conversationId: string;
	readonly operationIds: readonly string[];
	readonly reason: string;
};

const decisionOptionSchema: Schema<WireDecisionOption> = obj(
	{ variant: str(), label: str(), description: opt(str()) },
	open,
);

const pendingOpSchema: Schema<WirePendingOp> = obj(
	{
		operationId: str(),
		instanceId: num(),
		workflowId: opt(str()),
		transition: str(),
		kind: str(),
		prompt: opt(str()),
		options: opt(arr(decisionOptionSchema)),
		allowedVariants: arr(str()),
		nullAcceptedVariants: opt(arr(str())),
		variantColourNames: opt(map(str())),
		conversationId: opt(str()),
		createdAt: num(),
		deadlineAt: opt(num()),
	},
	open,
);

const faultedOpSchema: Schema<WireFaultedOp> = obj(
	{
		instanceId: num(),
		workflowId: str(),
		operationId: str(),
		transition: str(),
		binding: unknown(),
		allowedVariants: opt(arr(str())),
	},
	open,
);

const budgetSchema: Schema<WireBudget> = obj({ ceiling: num(), used: num(), paused: bool() }, open);

const pausedBudgetSchema: Schema<WirePausedBudget> = obj(
	{ instanceId: num(), workflowId: str(), budget: budgetSchema },
	open,
);

/** The schema of an `InboxSnapshot`, for the `api/inbox` answer and each message of the inbox feed. */
export const inboxSchema: Schema<WireInbox> = obj(
	{
		pendingOps: arr(pendingOpSchema),
		faultedOps: arr(faultedOpSchema),
		pausedBudgets: arr(pausedBudgetSchema),
		schedulingFaults: arr(schedulingFaultSchema),
		brokenInstances: arr(brokenInstanceSchema),
	},
	open,
);

const instanceSchema: Schema<WireInstance> = obj(
	{
		instanceId: num(),
		workflowId: str(),
		createdAt: num(),
		archivedAt: opt(num()),
		budget: budgetSchema,
		inFlightCount: num(),
		pendingCount: num(),
		metadata: opt(map(unknown())),
	},
	open,
);

/** The schema of the `api/instances` answer. */
export const instancesSchema: Schema<readonly WireInstance[]> = arr(instanceSchema);

const inFlightSchema: Schema<WireInFlight> = obj({ id: str(), transition: str(), binding: unknown() }, open);

/** The schema of the `api/instances/<id>` answer: `null` for an instance the host does not know. */
export const instanceSnapshotSchema: Schema<WireInstanceSnapshot | null> = nullable(
	obj(
		{
			instanceId: num(),
			workflowId: str(),
			createdAt: num(),
			archivedAt: opt(num()),
			budget: budgetSchema,
			inFlight: arr(inFlightSchema),
			pendingOps: arr(pendingOpSchema),
		},
		open,
	),
);

const alertSchema: Schema<WireAlert> = obj(
	{ at: num(), conversationId: str(), operationIds: arr(str()), reason: str() },
	open,
);

/** The schema of the `api/alerts` answer. */
export const alertsSchema: Schema<readonly WireAlert[]> = arr(alertSchema);

/** The schema of an RPC answer's value: the panel reads only that the call succeeded. */
export const anyValueSchema: Schema = unknown();

const envelopeSchema = union([
	obj({ ok: lit(true), value: unknown() }, open),
	obj({ ok: lit(false), error: str() }, open),
]);

/** Checks `value` against `schema`, naming each mismatch by its JSON Pointer path. */
function readValue<T>(schema: Schema<T>, value: unknown): ApiResult<T> {
	const checked = compile(schema).validate(value);
	if (checked.ok) return { ok: true, value: checked.value };
	const problems = checked.errors.map((error) => `"${error.path}" ${error.message}`);
	return { ok: false, error: `The host sent an unexpected answer: ${problems.join("; ")}` };
}

/** Reads an answer of the sidecar server: the `{ ok, value }` envelope first, then the value with `schema`. */
export function readEnvelope<T>(schema: Schema<T>, body: unknown): ApiResult<T> {
	const envelope = readValue<Static<typeof envelopeSchema>>(envelopeSchema, body);
	if (!envelope.ok) return envelope;
	return envelope.value.ok ? readValue(schema, envelope.value.value) : envelope.value;
}

/** Parses the JSON text of a feed message and checks it against `schema`. */
export function readJsonText<T>(schema: Schema<T>, text: string): ApiResult<T> {
	try {
		return readValue(schema, JSON.parse(text));
	} catch (error) {
		return { ok: false, error: `The host sent text that is not JSON: ${String(error)}` };
	}
}
