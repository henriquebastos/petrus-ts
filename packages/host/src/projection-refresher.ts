import type { InboxSnapshot, InstanceSummary, PetrusHost } from "./host-engine.ts";

function reportRefreshErrorSafely(onError: ((error: unknown) => unknown) | undefined, error: unknown): void {
	if (onError === undefined) {
		return;
	}
	try {
		const outcome = onError(error);
		if (outcome !== undefined) {
			Promise.resolve(outcome).then(
				() => undefined,
				() => undefined,
			);
		}
	} catch {
		// Reporter failures must never crash facet refreshes.
	}
}

export function createProjectionRefresher(
	engine: PetrusHost,
	inboxState: { readonly set: (value: InboxSnapshot) => void },
	instancesState?: { readonly set: (value: readonly InstanceSummary[]) => void },
	onError?: (error: unknown) => void,
): { readonly schedule: () => void; readonly refreshNow: () => Promise<void>; readonly stop: () => void } {
	let stopped = false;
	let dirty = false;
	let running = false;
	let resolveFirstPass: (() => void) | undefined;
	const firstPass = new Promise<void>((resolve) => {
		resolveFirstPass = resolve;
	});

	const finishFirstPass = (): void => {
		resolveFirstPass?.();
		resolveFirstPass = undefined;
	};

	const refresh = async <T>(read: () => Promise<T>, target: { readonly set: (value: T) => void }): Promise<void> => {
		try {
			const value = await read();
			if (!stopped) {
				target.set(value);
			}
		} catch (error) {
			reportRefreshErrorSafely(onError, error);
		}
	};

	const drain = async (): Promise<void> => {
		while (dirty && !stopped) {
			dirty = false;
			const inbox = refresh(() => engine.inbox(), inboxState);
			const instances =
				instancesState === undefined ? undefined : refresh(() => engine.listInstances(), instancesState);
			await Promise.all([inbox, instances]);
			finishFirstPass();
		}
		running = false;
	};

	const trigger = (): void => {
		if (stopped) {
			finishFirstPass();
			return;
		}
		dirty = true;
		if (!running) {
			running = true;
			void Promise.resolve().then(drain);
		}
	};

	return {
		schedule: trigger,
		refreshNow: () => {
			trigger();
			return firstPass;
		},
		stop: () => {
			stopped = true;
			dirty = false;
			finishFirstPass();
		},
	};
}

/** Sends one initial inbox and coalesces changes while a read is in progress. */
export function followInbox(host: PetrusHost, send: (snapshot: InboxSnapshot) => void): () => void {
	const refresher = createProjectionRefresher(host, { set: send });
	const unsubscribe = host.watchChanges(refresher.schedule);
	refresher.schedule();
	return () => {
		refresher.stop();
		unsubscribe();
	};
}
