import { act } from "@testing-library/react";
import type { FetchLike } from "../../src/ui/api.ts";
import type { OpenEvents } from "../../src/ui/seams.ts";
import type {
	WireAlert,
	WireFaultedOp,
	WireInbox,
	WireInstance,
	WireInstanceSnapshot,
	WirePendingOp,
} from "../../src/ui/wire.ts";

/** One request the panel made to the sidecar. */
type Call = { readonly url: string; readonly method: string; readonly body: unknown };

/** What the fake sidecar answers; tests change it between pushes. */
export type HostState = {
	inbox: WireInbox;
	instances: readonly WireInstance[];
	snapshots: Readonly<Record<number, WireInstanceSnapshot | null>>;
	alerts: readonly WireAlert[];
	/** Answers for URLs, sent in place of the state: an envelope, or `"not json"` for a body that is no JSON. */
	answers: Readonly<Record<string, unknown>>;
};

type Listener = Parameters<OpenEvents>[1];

/** The sidecar server in the hands of a test: its fetch, its feeds, and what the panel asked of it. */
export type FakeHost = {
	readonly state: HostState;
	readonly fetch: FetchLike;
	readonly openEvents: OpenEvents;
	readonly calls: Call[];
	/** The RPC calls of `method`, by their parsed body. */
	readonly rpc: (method: string) => readonly unknown[];
	/** How many GETs of `url` the panel made. */
	readonly gets: (url: string) => number;
	/** Sends a message (JSON-encoded unless it is a string) on the feed at `path`. */
	readonly push: (path: string, message: unknown) => void;
	/** The feed at `path` loses its connection. */
	readonly fail: (path: string) => void;
	/** How many times the panel opened, and closed, the feed at `path`. */
	readonly feeds: (path: string) => { readonly opened: number; readonly closed: number };
};

export function fakeHost(state: Partial<HostState> = {}): FakeHost {
	const held: HostState = {
		inbox: { pendingOps: [], faultedOps: [], schedulingFaults: [], brokenInstances: [], pausedBudgets: [] },
		instances: [],
		snapshots: {},
		alerts: [],
		answers: {},
		...state,
	};
	const calls: Call[] = [];
	const listeners = new Map<string, Listener>();
	const counts = new Map<string, { opened: number; closed: number }>();
	function valueOf(url: string): unknown {
		const lists: Readonly<Record<string, unknown>> = {
			"api/inbox": held.inbox,
			"api/instances": held.instances,
			"api/alerts": held.alerts,
			"api/rpc/decide": { accepted: true, status: "delivered" },
		};
		if (url in lists) return lists[url];
		return held.snapshots[Number(url.slice("api/instances/".length))] ?? null;
	}
	function answerOf(url: string): unknown {
		return url in held.answers ? held.answers[url] : { ok: true, value: valueOf(url) };
	}
	function countsOf(path: string): { opened: number; closed: number } {
		const found = counts.get(path) ?? { opened: 0, closed: 0 };
		counts.set(path, found);
		return found;
	}
	return {
		state: held,
		calls,
		fetch: (url, init) => {
			const body: unknown = init?.body === undefined ? undefined : JSON.parse(init.body);
			calls.push({ url, method: init?.method ?? "GET", body });
			const answer = answerOf(url);
			return Promise.resolve({
				json: () =>
					answer === "not json" ? Promise.reject(new SyntaxError("Unexpected token <")) : Promise.resolve(answer),
			});
		},
		openEvents: (path, listener) => {
			listeners.set(path, listener);
			countsOf(path).opened += 1;
			return () => {
				countsOf(path).closed += 1;
			};
		},
		rpc: (method) => calls.filter((call) => call.url === `api/rpc/${method}`).map((call) => call.body),
		gets: (url) => calls.filter((call) => call.url === url && call.method === "GET").length,
		push: (path, message) => {
			act(() => {
				listeners.get(path)?.message(typeof message === "string" ? message : JSON.stringify(message));
			});
		},
		fail: (path) => {
			act(() => {
				listeners.get(path)?.error();
			});
		},
		feeds: (path) => ({ ...countsOf(path) }),
	};
}

export function pendingOp(fields: Partial<WirePendingOp> = {}): WirePendingOp {
	return {
		operationId: "op-1",
		instanceId: 1,
		workflowId: "review",
		transition: "approve",
		kind: "human",
		prompt: "Ship it?",
		allowedVariants: ["yes", "no"],
		createdAt: 10,
		...fields,
	};
}

export function faultedOp(fields: Partial<WireFaultedOp> = {}): WireFaultedOp {
	return {
		instanceId: 1,
		workflowId: "review",
		operationId: "op-9",
		transition: "build",
		binding: { pr: 7 },
		...fields,
	};
}

export function instance(fields: Partial<WireInstance> = {}): WireInstance {
	return {
		instanceId: 1,
		workflowId: "review",
		createdAt: 5,
		budget: { ceiling: 10, used: 3, paused: false },
		inFlightCount: 1,
		pendingCount: 1,
		...fields,
	};
}

export function snapshot(fields: Partial<WireInstanceSnapshot> = {}): WireInstanceSnapshot {
	return {
		instanceId: 1,
		workflowId: "review",
		createdAt: 5,
		budget: { ceiling: 10, used: 3, paused: false },
		inFlight: [],
		pendingOps: [],
		...fields,
	};
}
