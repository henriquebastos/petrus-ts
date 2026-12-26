import type { HandlerVariants, LiveMessage } from "@petrus/net-view-model";
import type { Net } from "@petrus/petri-net";
import type { NetInstanceState } from "@petrus/runtime";
import type { Follower } from "@petrus/runtime-replay";
import { followLog } from "@petrus/runtime-replay";
import type { SetTimer } from "./seams.ts";
import { DEFAULT_LIVE_IDLE_MS } from "./seams.ts";

/** Target metadata required to start an on-demand `followLog` session for one instance. */
export type LiveFollowTarget = {
	readonly net: Net;
	/** Declared handler variants in `.pnet` order for authored canvas projections. */
	readonly handlerVariants?: HandlerVariants;
	readonly instance: string;
	readonly title: string;
	readonly source: string;
	readonly read: () => Promise<NetInstanceState>;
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

/** Manages on-demand `followLog` followers per instance with idle teardown after the last subscriber leaves. */
export type LiveFrameManager = {
	/** Subscribes to live replay messages for `instanceId`; returns an unsubscribe function. */
	readonly subscribe: (instanceId: string, listener: LiveFrameListener) => () => void;
	/** Returns whether a follower is currently active (including during its idle grace window). */
	readonly hasSession: (instanceId: string) => boolean;
	/** Returns the number of currently active `followLog` sessions. */
	readonly activeCount: () => number;
	/** Stops every active follower and cancels all pending idle timers immediately. */
	readonly stopAll: () => void;
};

type ActiveSession = {
	readonly follower: Follower;
	readonly listeners: Set<LiveFrameListener>;
	cancelIdle: (() => void) | undefined;
};

/**
 * Creates an on-demand live-frame manager backed by `followLog`.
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

	const ensureSession = (instanceId: string): ActiveSession | undefined => {
		const existing = sessions.get(instanceId);
		if (existing !== undefined) {
			existing.cancelIdle?.();
			existing.cancelIdle = undefined;
			return existing;
		}
		return startSession(instanceId);
	};

	const startSession = (instanceId: string): ActiveSession | undefined => {
		const target = options.resolveTarget(instanceId);
		if (target === undefined) {
			return undefined;
		}
		const listeners = new Set<LiveFrameListener>();
		const follower = followLog({
			...target,
			emit: (message) => {
				broadcast(listeners, message);
			},
			report: (error) => {
				options.report?.(instanceId, error);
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
			const session = ensureSession(instanceId);
			if (session === undefined) {
				listener({ type: "failed", message: `unknown instance ${instanceId}` });
				return () => undefined;
			}
			session.listeners.add(listener);
			listener(session.follower.snapshot());
			return createUnsubscribe(instanceId, session, listener, scheduleIdleTeardown);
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

function createUnsubscribe(
	instanceId: string,
	session: ActiveSession,
	listener: LiveFrameListener,
	scheduleIdle: (id: string, active: ActiveSession) => void,
): () => void {
	let active = true;
	return () => {
		if (!active) {
			return;
		}
		active = false;
		session.listeners.delete(listener);
		if (session.listeners.size === 0) {
			scheduleIdle(instanceId, session);
		}
	};
}

function broadcast(listeners: ReadonlySet<LiveFrameListener>, message: LiveMessage): void {
	for (const listener of [...listeners]) {
		try {
			listener(message);
		} catch {
			// A misbehaving subscriber must not disrupt other viewers or the follower.
		}
	}
}
