import type { LiveMessage } from "@petrus/net-view-model";
import type { Net } from "@petrus/petri-net";
import type { Follower, SnapshotRevision } from "@petrus/runtime-replay";
import { followInstance } from "@petrus/runtime-replay";
import type { SetTimer } from "./seams.ts";
import { DEFAULT_LIVE_IDLE_MS } from "./seams.ts";

/** Target metadata required to start an on-demand `followInstance` session for one instance. */
export type LiveFollowTarget = {
	readonly net: Net;
	readonly instance: string;
	readonly title: string;
	readonly source: string;
	readonly graphVersion?: string | undefined;
	readonly read: () => Promise<SnapshotRevision>;
	readonly readSince?:
		| ((afterSeq: number | undefined) => Promise<readonly (SnapshotRevision & { readonly seq: number })[]>)
		| undefined;
	readonly subscribe: (wake: () => void) => () => void;
};

/** Options for constructing an on-demand `LiveFrameManager`. */
export type LiveFrameManagerOptions = {
	readonly setTimer: SetTimer;
	readonly idleMs?: number;
	readonly resolveTarget: (instanceId: string) => LiveFollowTarget | undefined;
	readonly report?: (instanceId: string, error: unknown) => void;
};

/** Subscriber callback receiving live replay messages for one viewed instance. */
export type LiveFrameListener = (message: LiveMessage) => void;

/** Manages on-demand `followInstance` followers per instance with idle teardown after the last subscriber leaves. */
export type LiveFrameManager = {
	/** Subscribes to live replay messages for `instanceId`; returns an unsubscribe function. */
	readonly subscribe: (instanceId: string, listener: LiveFrameListener) => () => void;
	/** Returns whether a follower is currently active (including during its idle grace window). */
	readonly hasSession: (instanceId: string) => boolean;
	/** Returns the number of currently active `followInstance` sessions. */
	readonly activeCount: () => number;
	/** Stops every active follower and cancels all pending idle timers immediately. */
	readonly stopAll: () => void;
};

type ListenerRegistration = { readonly listener: LiveFrameListener };

type ActiveSession = {
	readonly follower: Follower;
	readonly listeners: Set<ListenerRegistration>;
	cancelIdle: (() => void) | undefined;
};

/**
 * Creates an on-demand live-frame manager backed by `followInstance`.
 * A follower starts only when the first subscriber connects to an instance and stops `idleMs` (default 30s)
 * after the last subscriber disconnects.
 */
export function createLiveFrameManager(options: LiveFrameManagerOptions): LiveFrameManager {
	const idleMs = options.idleMs ?? DEFAULT_LIVE_IDLE_MS;
	const sessions = new Map<string, ActiveSession>();
	let stopped = false;

	const teardown = (instanceId: string): void => {
		const session = sessions.get(instanceId);
		if (session === undefined || session.listeners.size > 0) {
			return;
		}
		session.cancelIdle?.();
		session.cancelIdle = undefined;
		sessions.delete(instanceId);
		session.follower.stop();
	};

	const scheduleIdleTeardown = (instanceId: string, session: ActiveSession): void => {
		session.cancelIdle?.();
		session.cancelIdle = options.setTimer(() => {
			teardown(instanceId);
		}, idleMs);
	};

	const ensureSession = (
		instanceId: string,
	): { readonly session: ActiveSession; readonly reused: boolean } | undefined => {
		const existing = sessions.get(instanceId);
		if (existing !== undefined) {
			existing.cancelIdle?.();
			existing.cancelIdle = undefined;
			return { session: existing, reused: true };
		}
		const started = startSession(instanceId);
		return started === undefined ? undefined : { session: started, reused: false };
	};

	const startSession = (instanceId: string): ActiveSession | undefined => {
		const target = options.resolveTarget(instanceId);
		if (target === undefined) {
			return undefined;
		}
		const listeners = new Set<ListenerRegistration>();
		const follower = followInstance({
			...target,
			emit: (message) => {
				broadcast(listeners, message);
			},
			report: (error) => {
				if (options.report !== undefined) {
					observeRejectedListener(invokeReportRaw(options.report, instanceId, error));
				}
			},
		});
		const session: ActiveSession = { follower, listeners, cancelIdle: undefined };
		sessions.set(instanceId, session);
		return session;
	};

	return {
		subscribe: (instanceId, listener) => {
			if (stopped) {
				return () => undefined;
			}
			const ensured = ensureSession(instanceId);
			if (ensured === undefined) {
				observeRejectedListener(
					invokeListenerRaw(listener, { type: "failed", message: `unknown instance ${instanceId}` }),
				);
				return () => undefined;
			}
			const { session, reused } = ensured;
			const registration: ListenerRegistration = { listener };
			attachInitialListener(instanceId, session, reused, registration, teardown, scheduleIdleTeardown);
			if (reused) {
				session.follower.refresh();
			}
			return createUnsubscribe(instanceId, session, registration, () => stopped, scheduleIdleTeardown);
		},
		hasSession: (instanceId) => sessions.has(instanceId),
		activeCount: () => sessions.size,
		stopAll: () => {
			stopped = true;
			const snapshot = [...sessions.values()];
			sessions.clear();
			stopLiveSessions(snapshot);
		},
	};
}

function stopLiveSessions(snapshot: readonly ActiveSession[]): void {
	const errors: unknown[] = [];
	for (const session of snapshot) {
		runStopStep(() => {
			session.cancelIdle?.();
		}, errors);
		runStopStep(() => {
			session.follower.stop();
		}, errors);
	}
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		throw new AggregateError(errors, "failed to stop live sessions");
	}
}

function runStopStep(step: () => void, errors: unknown[]): void {
	try {
		step();
	} catch (error) {
		errors.push(error);
	}
}

function invokeListenerRaw(listener: (msg: LiveMessage) => unknown, msg: LiveMessage): unknown {
	return listener(msg);
}

function invokeReportRaw(
	report: (instanceId: string, error: unknown) => unknown,
	instanceId: string,
	error: unknown,
): unknown {
	return report(instanceId, error);
}

function observeRejectedListener(outcome: unknown): void {
	if (outcome !== undefined) {
		Promise.resolve(outcome).then(
			() => undefined,
			() => undefined,
		);
	}
}

function attachInitialListener(
	instanceId: string,
	session: ActiveSession,
	reused: boolean,
	registration: ListenerRegistration,
	teardown: (id: string) => void,
	scheduleIdle: (id: string, active: ActiveSession) => void,
): void {
	session.listeners.add(registration);
	try {
		observeRejectedListener(invokeListenerRaw(registration.listener, structuredClone(session.follower.snapshot())));
	} catch (error) {
		session.listeners.delete(registration);
		cleanupEmptySession(instanceId, session, reused, teardown, scheduleIdle);
		throw error;
	}
}

function cleanupEmptySession(
	instanceId: string,
	session: ActiveSession,
	reused: boolean,
	teardown: (id: string) => void,
	scheduleIdle: (id: string, active: ActiveSession) => void,
): void {
	if (session.listeners.size > 0) {
		return;
	}
	if (reused) {
		scheduleIdle(instanceId, session);
	} else {
		teardown(instanceId);
	}
}

function createUnsubscribe(
	instanceId: string,
	session: ActiveSession,
	registration: ListenerRegistration,
	isStopped: () => boolean,
	scheduleIdle: (id: string, active: ActiveSession) => void,
): () => void {
	let active = true;
	return () => {
		if (!active) {
			return;
		}
		active = false;
		session.listeners.delete(registration);
		if (!isStopped() && session.listeners.size === 0) {
			scheduleIdle(instanceId, session);
		}
	};
}

function broadcast(listeners: ReadonlySet<ListenerRegistration>, message: LiveMessage): void {
	for (const entry of [...listeners]) {
		try {
			observeRejectedListener(invokeListenerRaw(entry.listener, structuredClone(message)));
		} catch {
			// A misbehaving subscriber must not disrupt other viewers or the follower.
		}
	}
}
