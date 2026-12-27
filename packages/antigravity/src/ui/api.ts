import { arr, bool, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Schema } from "@earendil-works/pi-schema";
import type { ApiResult, WireAlert, WireInbox, WireInstance, WireInstanceSnapshot } from "./wire.ts";
import {
	alertsSchema,
	anyValueSchema,
	inboxSchema,
	instanceSnapshotSchema,
	instancesSchema,
	readEnvelope,
} from "./wire.ts";

/** The part of `fetch` the client uses: a relative URL, and the answer's JSON body. */
export type FetchLike = (
	url: string,
	init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string } | undefined,
) => Promise<{ readonly json: () => Promise<unknown> }>;

/** Arguments of `decide`: the variant a person chose for a human operation, with an optional note. */
export type DecideArgs = {
	readonly instanceId: number;
	readonly operationId: string;
	readonly decision: { readonly variant: string; readonly value?: unknown; readonly note?: string | undefined };
};

/** Arguments of `abort`: the operation to end in its `aborted` variant. */
export type AbortArgs = { readonly instanceId: number; readonly operationId: string };

/** Arguments of `resolve`: the result the operator gives a faulted operation. */
export type ResolveArgs = {
	readonly instanceId: number;
	readonly operationId: string;
	readonly result: { readonly variant: string; readonly value: unknown };
};

/** Arguments of `raiseStartLimit`: the new ceiling of an instance's start budget. */
export type RaiseStartLimitArgs = { readonly instanceId: number; readonly ceiling: number };

/** Retry only the scheduler task shown to the operator. */
export type RetrySchedulingArgs = { readonly instanceId: number; readonly expectedTaskId: number };

/** Arguments of `archive`: the instance to hide from the list. */
export type ArchiveArgs = { readonly instanceId: number };

/** A page of exact revision numbers and the cursor for the next page, if any. */
export type RevisionChoices = { readonly entries: readonly { readonly seq: number }[]; readonly nextAfterSeq?: number };
const page: Schema<RevisionChoices> = obj({
	entries: arr(obj({ seq: int({ minimum: 1 }) }, { open: true }), { maxItems: 25 }),
	nextAfterSeq: opt(int({ minimum: 1 })),
});

/** The typed client of the sidecar server. No method rejects: a failed request is an `{ ok: false }` result. */
export type ControlApi = {
	readonly inbox: () => Promise<ApiResult<WireInbox>>;
	readonly instances: () => Promise<ApiResult<readonly WireInstance[]>>;
	readonly instance: (instanceId: number) => Promise<ApiResult<WireInstanceSnapshot | null>>;
	readonly alerts: () => Promise<ApiResult<readonly WireAlert[]>>;
	readonly listRevisions: (instanceId: number, afterSeq: number) => Promise<ApiResult<RevisionChoices>>;
	readonly readFrame: (instanceId: number, seq: number) => Promise<ApiResult<unknown>>;
	readonly decide: (args: DecideArgs) => Promise<ApiResult<unknown>>;
	readonly abort: (args: AbortArgs) => Promise<ApiResult<unknown>>;
	readonly resolve: (args: ResolveArgs) => Promise<ApiResult<unknown>>;
	readonly raiseStartLimit: (args: RaiseStartLimitArgs) => Promise<ApiResult<unknown>>;
	readonly retryScheduling: (args: RetrySchedulingArgs) => Promise<ApiResult<unknown>>;
	readonly archive: (args: ArchiveArgs) => Promise<ApiResult<unknown>>;
};

async function request<T>(
	fetcher: FetchLike,
	url: string,
	init: Parameters<FetchLike>[1],
	schema: Schema<T>,
): Promise<ApiResult<T>> {
	try {
		const response = await fetcher(url, init);
		return readEnvelope(schema, await response.json());
	} catch (error) {
		return { ok: false, error: `The request to ${url} failed: ${String(error)}` };
	}
}

/** The host takes instance ids as strings in RPC arguments, while it sends them as numbers. */
function rpc(
	fetcher: FetchLike,
	method: string,
	args: { readonly instanceId: number; readonly seq?: number },
): Promise<ApiResult<unknown>> {
	return typedRpc(fetcher, method, args, anyValueSchema);
}

function typedRpc<T>(
	fetcher: FetchLike,
	method: string,
	args: { readonly instanceId: number; readonly afterSeq?: number; readonly limit?: number },
	schema: Schema<T>,
): Promise<ApiResult<T>> {
	const body = JSON.stringify({ ...args, instanceId: String(args.instanceId) });
	const init = { method: "POST", headers: { "content-type": "application/json" }, body };
	return request(fetcher, `api/rpc/${method}`, init, schema);
}

const delivery = compile(obj({ accepted: bool(), status: str() }));

async function decide(fetcher: FetchLike, args: DecideArgs): Promise<ApiResult<unknown>> {
	const result = await rpc(fetcher, "decide", args);
	if (!result.ok) return result;
	const checked = delivery.validate(result.value);
	if (!checked.ok) return { ok: false, error: "The host returned an invalid decision receipt." };
	if (!checked.value.accepted) return { ok: false, error: `Decision rejected: ${checked.value.status}` };
	return result;
}

/** Builds the client over `fetcher`, with URLs relative to the page, as the sidecar serves both. */
export function createControlApi(fetcher: FetchLike): ControlApi {
	return {
		inbox: () => request(fetcher, "api/inbox", undefined, inboxSchema),
		instances: () => request(fetcher, "api/instances", undefined, instancesSchema),
		instance: (instanceId) =>
			request(fetcher, `api/instances/${String(instanceId)}`, undefined, instanceSnapshotSchema),
		alerts: () => request(fetcher, "api/alerts", undefined, alertsSchema),
		listRevisions: (instanceId, afterSeq) =>
			typedRpc(fetcher, "listRevisions", { instanceId, afterSeq, limit: 25 }, page),
		readFrame: (instanceId, seq) => rpc(fetcher, "readFrame", { instanceId, seq }),
		decide: (args) => decide(fetcher, args),
		abort: (args) => rpc(fetcher, "abort", args),
		resolve: (args) => rpc(fetcher, "resolve", args),
		raiseStartLimit: (args) => rpc(fetcher, "raiseStartLimit", args),
		retryScheduling: (args) => rpc(fetcher, "retryScheduling", args),
		archive: (args) => rpc(fetcher, "archive", args),
	};
}
