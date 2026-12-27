import { arr, bool, int, map, nul, num, obj, opt, str, union, unknown } from "@earendil-works/chord";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema } from "@earendil-works/pi-schema";
import { compile, recursive } from "@earendil-works/pi-schema";
import type { DeclarativeDriverBinding, DeclarativeIngressBinding } from "./manifest.ts";

/** Recursive `pi-schema` matching arbitrary JSON values. */
export const jsonValueSchema: Schema<JsonValue> = recursive("HostJsonValue", (self) =>
	union([nul(), bool(), num(), str(), arr(self), map(self)]),
);

const jsonRecordSchema: Schema<Record<string, JsonValue>> = map(jsonValueSchema);
const markingInputSchema: Schema<Record<string, JsonValue[]>> = map(arr(jsonValueSchema));

const driverBindingSchema: Schema<DeclarativeDriverBinding> = obj({
	driver: str({ min: 1 }),
	config: jsonRecordSchema,
});

const ingressBindingSchema: Schema<DeclarativeIngressBinding> = obj({
	id: str({ min: 1 }),
	kind: str({ min: 1 }),
	source: str({ min: 1 }),
	config: jsonRecordSchema,
	instanceId: opt(str({ min: 1 })),
});

/** Validated RPC schema for `check`. */
export const checkRpcArgsSchema: Schema<{
	readonly pnetSource: string;
	readonly maxStates?: number;
	readonly netFile?: string;
	readonly subFiles?: Record<string, string>;
}> = obj({
	pnetSource: str(),
	maxStates: opt(int({ min: 1 })),
	netFile: opt(str({ min: 1 })),
	subFiles: opt(map(str())),
});

/** Validated RPC schema for `play`. */
export const playRpcArgsSchema: Schema<{
	readonly playSource: string;
	readonly pnetSource: string;
	readonly netFile?: string;
	readonly subFiles?: Record<string, string>;
}> = obj({
	playSource: str(),
	pnetSource: str(),
	netFile: opt(str({ min: 1 })),
	subFiles: opt(map(str())),
});

/** Validated RPC schema for `deploy`. */
export const deployRpcArgsSchema: Schema<{
	readonly workflowId: string;
	readonly pnetSource: string;
	readonly subFiles?: Record<string, string>;
	readonly bindings: Record<string, DeclarativeDriverBinding>;
	readonly ingress?: DeclarativeIngressBinding[];
	readonly startLimit?: number;
}> = obj({
	workflowId: str({ min: 1 }),
	pnetSource: str(),
	subFiles: opt(map(str())),
	bindings: map(driverBindingSchema),
	ingress: opt(arr(ingressBindingSchema)),
	startLimit: opt(int({ min: 0 })),
});

/** Validated RPC schema for `start`. */
export const startRpcArgsSchema: Schema<{
	readonly workflowId: string;
	readonly versionId?: string;
	readonly initialTokens?: Record<string, JsonValue[]>;
	readonly requestId?: string;
	readonly metadata?: Record<string, JsonValue>;
}> = obj({
	workflowId: str({ min: 1 }),
	versionId: opt(str({ min: 1 })),
	initialTokens: opt(markingInputSchema),
	requestId: opt(str({ min: 1 })),
	metadata: opt(jsonRecordSchema),
});

const sourceEventInputSchema = obj({
	transition: str({ min: 1 }),
	binding: opt(jsonRecordSchema),
	result: opt(obj({ variant: str({ min: 1 }), value: jsonValueSchema })),
});

/** Validated RPC schema for `deliver`. */
export const deliverRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly integration?: string;
	readonly deliveryKey: string;
	readonly events: {
		readonly transition: string;
		readonly binding?: Record<string, JsonValue>;
		readonly result?: { readonly variant: string; readonly value: JsonValue };
	}[];
	readonly contentKey?: JsonValue;
}> = obj({
	instanceId: str({ min: 1 }),
	integration: opt(str({ min: 1 })),
	deliveryKey: str({ min: 1 }),
	events: arr(sourceEventInputSchema, { min: 1 }),
	contentKey: opt(jsonValueSchema),
});

/** Validated RPC schema for `retryScheduling`. */
export const retrySchedulingRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly expectedTaskId: number;
}> = obj({
	instanceId: str({ min: 1 }),
	expectedTaskId: int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
});

/** Validated RPC schema for `listRevisions`. */
export const listRevisionsRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly afterSeq?: number;
	readonly limit?: number;
}> = obj({
	instanceId: str({ min: 1 }),
	afterSeq: opt(int({ min: 0, max: Number.MAX_SAFE_INTEGER })),
	limit: opt(int({ min: 1, max: 500 })),
});

/** Validated RPC schema for `readRevision`. */
export const readRevisionRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly seq: number;
}> = obj({
	instanceId: str({ min: 1 }),
	seq: int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
});

/** Validated RPC schema for `settle`. */
export const settleRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly operationId: string;
	readonly result: {
		readonly variant: string;
		readonly value?: JsonValue;
		readonly artifactId?: string;
		readonly summary?: string;
	};
}> = obj({
	instanceId: str({ min: 1 }),
	operationId: str({ min: 1 }),
	result: obj({
		variant: str({ min: 1 }),
		value: opt(jsonValueSchema),
		artifactId: opt(str({ min: 1 })),
		summary: opt(str()),
	}),
});

/** Validated RPC schema for `decide`. */
export const decideRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly operationId: string;
	readonly decision: {
		readonly variant: string;
		readonly value?: JsonValue;
		readonly note?: string;
		readonly actor?: string;
	};
}> = obj({
	instanceId: str({ min: 1 }),
	operationId: str({ min: 1 }),
	decision: obj({
		variant: str({ min: 1 }),
		value: opt(jsonValueSchema),
		note: opt(str()),
		actor: opt(str()),
	}),
});

/** Validated RPC schema for `abort`. */
export const abortRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly operationId: string;
}> = obj({
	instanceId: str({ min: 1 }),
	operationId: str({ min: 1 }),
});

/** Validated RPC schema for `resolve`. */
export const resolveRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly operationId: string;
	readonly result: { readonly variant: string; readonly value: JsonValue };
}> = obj({
	instanceId: str({ min: 1 }),
	operationId: str({ min: 1 }),
	result: obj({
		variant: str({ min: 1 }),
		value: jsonValueSchema,
	}),
});

/** Validated RPC schema for `raiseStartLimit`. */
export const raiseStartLimitRpcArgsSchema: Schema<{
	readonly instanceId: string;
	readonly ceiling: number;
}> = obj({
	instanceId: str({ min: 1 }),
	ceiling: int({ min: 0 }),
});

/** Validated RPC schema for single-instance queries (`archive`, `snapshot`). */
export const instanceIdRpcArgsSchema: Schema<{ readonly instanceId: string }> = obj({
	instanceId: str({ min: 1 }),
});

/** Validated RPC schema for `listInstances`. */
export const listInstancesRpcArgsSchema: Schema<{
	readonly includeArchived?: boolean;
	readonly workflowId?: string;
}> = obj({
	includeArchived: opt(bool()),
	workflowId: opt(str({ min: 1 })),
});

/** Validated RPC schema for empty object arguments. */
export const emptyRpcArgsSchema: Schema<Record<string, never>> = obj({});

/** Open JSON response envelope schema for RPC responses. */
export const rpcResponseSchema: Schema<{ readonly ok: boolean; readonly value?: unknown; readonly error?: string }> =
	obj({
		ok: bool(),
		value: opt(unknown()),
		error: opt(str()),
	});

/** Parses a JSON string and validates it against a compiled `pi-schema` validator. */
export function parseValidatedJson<T>(
	text: string,
	validator: {
		readonly validate: (
			input: unknown,
		) =>
			| { readonly ok: true; readonly value: T }
			| { readonly ok: false; readonly errors: readonly { readonly message: string }[] };
	},
	label: string,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string } {
	try {
		const raw: unknown = JSON.parse(text);
		const checked = validator.validate(raw);
		return checked.ok
			? { ok: true, value: checked.value }
			: { ok: false, error: `invalid ${label}: ${checked.errors.map((e) => e.message).join("; ")}` };
	} catch (error) {
		return { ok: false, error: `malformed ${label}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Pre-compiled validators used by the loopback RPC server. */
export const rpcValidators: {
	readonly check: ReturnType<typeof compile<typeof checkRpcArgsSchema>>;
	readonly play: ReturnType<typeof compile<typeof playRpcArgsSchema>>;
	readonly deploy: ReturnType<typeof compile<typeof deployRpcArgsSchema>>;
	readonly start: ReturnType<typeof compile<typeof startRpcArgsSchema>>;
	readonly deliver: ReturnType<typeof compile<typeof deliverRpcArgsSchema>>;
	readonly retryScheduling: ReturnType<typeof compile<typeof retrySchedulingRpcArgsSchema>>;
	readonly listRevisions: ReturnType<typeof compile<typeof listRevisionsRpcArgsSchema>>;
	readonly readRevision: ReturnType<typeof compile<typeof readRevisionRpcArgsSchema>>;
	readonly settle: ReturnType<typeof compile<typeof settleRpcArgsSchema>>;
	readonly decide: ReturnType<typeof compile<typeof decideRpcArgsSchema>>;
	readonly abort: ReturnType<typeof compile<typeof abortRpcArgsSchema>>;
	readonly resolve: ReturnType<typeof compile<typeof resolveRpcArgsSchema>>;
	readonly raiseStartLimit: ReturnType<typeof compile<typeof raiseStartLimitRpcArgsSchema>>;
	readonly instanceId: ReturnType<typeof compile<typeof instanceIdRpcArgsSchema>>;
	readonly listInstances: ReturnType<typeof compile<typeof listInstancesRpcArgsSchema>>;
	readonly empty: ReturnType<typeof compile<typeof emptyRpcArgsSchema>>;
	readonly response: ReturnType<typeof compile<typeof rpcResponseSchema>>;
} = {
	check: compile(checkRpcArgsSchema),
	play: compile(playRpcArgsSchema),
	deploy: compile(deployRpcArgsSchema),
	start: compile(startRpcArgsSchema),
	deliver: compile(deliverRpcArgsSchema),
	retryScheduling: compile(retrySchedulingRpcArgsSchema),
	listRevisions: compile(listRevisionsRpcArgsSchema),
	readRevision: compile(readRevisionRpcArgsSchema),
	settle: compile(settleRpcArgsSchema),
	decide: compile(decideRpcArgsSchema),
	abort: compile(abortRpcArgsSchema),
	resolve: compile(resolveRpcArgsSchema),
	raiseStartLimit: compile(raiseStartLimitRpcArgsSchema),
	instanceId: compile(instanceIdRpcArgsSchema),
	listInstances: compile(listInstancesRpcArgsSchema),
	empty: compile(emptyRpcArgsSchema),
	response: compile(rpcResponseSchema),
};
