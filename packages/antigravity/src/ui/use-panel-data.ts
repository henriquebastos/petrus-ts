import { useCallback, useEffect, useMemo, useState } from "react";
import type {
	ArchiveArgs,
	AbortArgs,
	ControlApi,
	DecideArgs,
	RaiseStartLimitArgs,
	ResolveArgs,
	RetrySchedulingArgs,
} from "./api.ts";
import type { OpenEvents } from "./seams.ts";
import type { ApiResult, WireAlert, WireInbox, WireInstance, WireInstanceSnapshot } from "./wire.ts";
import { inboxSchema, readJsonText } from "./wire.ts";

/** The state of a feed: no message yet, messages coming, or the connection lost. */
export type FeedState = "connecting" | "live" | "offline";

/** The operator's commands. Each reports a failure through the panel's error, and a success refreshes the panel. */
export type Commands = {
	readonly decide: (args: DecideArgs, onAccepted?: () => void) => void;
	readonly abort: (args: AbortArgs) => void;
	readonly resolve: (args: ResolveArgs) => void;
	readonly raiseStartLimit: (args: RaiseStartLimitArgs) => void;
	readonly retryScheduling: (args: RetrySchedulingArgs) => void;
	readonly archive: (args: ArchiveArgs) => void;
};

/** What the panel shows of the host, and the means to change it. */
export type PanelData = {
	readonly inbox: WireInbox;
	readonly alerts: readonly WireAlert[];
	readonly instances: readonly WireInstance[];
	readonly feed: FeedState;
	/** Counts the refreshes: each push of the inbox feed and each successful command makes one. */
	readonly version: number;
	readonly error: string | null;
	readonly report: (error: string | null) => void;
	readonly commands: Commands;
};

const emptyInbox: WireInbox = {
	pendingOps: [],
	faultedOps: [],
	pausedBudgets: [],
	schedulingFaults: [],
	brokenInstances: [],
};

/** Follows the inbox feed. Each message is a whole `InboxSnapshot`; a message that is none is reported. */
function useInboxFeed(
	openEvents: OpenEvents,
	onInbox: (inbox: WireInbox) => void,
	report: (error: string) => void,
): FeedState {
	const [feed, setFeed] = useState<FeedState>("connecting");
	useEffect(
		() =>
			openEvents("api/events/inbox", {
				message: (data) => {
					setFeed("live");
					const read = readJsonText(inboxSchema, data);
					if (read.ok) onInbox(read.value);
					else report(read.error);
				},
				error: () => {
					setFeed("offline");
				},
			}),
		[openEvents, onInbox, report],
	);
	return feed;
}

/**
 * A setter that keeps the value of a successful answer and reports a failed one. It drops answers that come after
 * `isCurrent` turns false, so an answer to an older request never overwrites a newer state.
 */
function applier(
	isCurrent: () => boolean,
	report: (error: string) => void,
): <T>(set: (value: T) => void) => (result: ApiResult<T>) => void {
	return (set) => (result) => {
		if (!isCurrent()) return;
		if (result.ok) set(result.value);
		else report(result.error);
	};
}

function useCommands(api: ControlApi, refresh: () => void, report: (error: string) => void): Commands {
	return useMemo(() => {
		const run = (call: Promise<ApiResult<unknown>>, onAccepted?: () => void): void => {
			void call.then((result) => {
				if (!result.ok) {
					report(result.error);
					return;
				}
				onAccepted?.();
				refresh();
			});
		};
		return {
			decide: (args, onAccepted) => {
				run(api.decide(args), onAccepted);
			},
			abort: (args) => {
				run(api.abort(args));
			},
			resolve: (args) => {
				run(api.resolve(args));
			},
			raiseStartLimit: (args) => {
				run(api.raiseStartLimit(args));
			},
			retryScheduling: (args) => {
				run(api.retryScheduling(args));
			},
			archive: (args) => {
				run(api.archive(args));
			},
		};
	}, [api, refresh, report]);
}

/**
 * Loads the inbox, the alerts and the instances, and loads them again on each refresh. The inbox feed pushes a
 * new inbox on every change of the host, and that push is also a refresh of the rest.
 */
export function usePanelData(api: ControlApi, openEvents: OpenEvents): PanelData {
	const [inbox, setInbox] = useState(emptyInbox);
	const [alerts, setAlerts] = useState<readonly WireAlert[]>([]);
	const [instances, setInstances] = useState<readonly WireInstance[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [version, setVersion] = useState(0);
	const refresh = useCallback((): void => {
		setVersion((made) => made + 1);
	}, []);
	const onInbox = useCallback(
		(next: WireInbox): void => {
			setInbox(next);
			refresh();
		},
		[refresh],
	);
	const feed = useInboxFeed(openEvents, onInbox, setError);
	const commands = useCommands(api, refresh, setError);
	useEffect(() => {
		let current = true;
		const apply = applier(() => current, setError);
		void api.inbox().then(apply(setInbox));
		void api.alerts().then(apply(setAlerts));
		void api.instances().then(apply(setInstances));
		return () => {
			current = false;
		};
	}, [api, version]);
	return { inbox, alerts, instances, feed, version, error, report: setError, commands };
}

/** The snapshot of the selected instance, loaded again on each refresh; `null` while none is loaded or selected. */
export function useInstanceSnapshot(
	api: ControlApi,
	instanceId: number | null,
	version: number,
	report: (error: string) => void,
): WireInstanceSnapshot | null {
	const [loaded, setLoaded] = useState<{
		readonly instanceId: number;
		readonly snapshot: WireInstanceSnapshot | null;
	}>();
	useEffect(() => {
		if (instanceId === null) return undefined;
		let current = true;
		const apply = applier(() => current, report);
		void api.instance(instanceId).then(
			apply((snapshot: WireInstanceSnapshot | null) => {
				setLoaded({ instanceId, snapshot });
			}),
		);
		return () => {
			current = false;
		};
	}, [api, instanceId, version, report]);
	return loaded?.instanceId === instanceId ? loaded.snapshot : null;
}
