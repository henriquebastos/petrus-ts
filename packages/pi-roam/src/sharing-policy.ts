import type { Context, Watchable } from "@earendil-works/pi-roam/v1";
import { withCancel } from "@earendil-works/pi-roam/v1";

export type Access = { readonly read: boolean; readonly send: boolean; readonly publish: boolean };
type Session = { readonly parent: string | null; readonly ticks: readonly string[] | null };
type Location = {
	readonly project: string;
	readonly isProject: boolean;
	readonly visible: boolean;
	readonly depth: number | undefined;
};
const none = { read: false, send: false, publish: false };

/** Only direct children of the project can share a run. A new item has no depth until publication. */
export function rights(location: Location, origin: Session, owner: Session): Access {
	const { project, isProject, visible, depth } = location;
	if (!isProject || !visible) return none;
	const allows = (session: Session, tick: string): boolean =>
		session.parent === project && session.ticks?.includes(tick) === true;
	const both = (tick: string): boolean => allows(origin, tick) && allows(owner, tick);
	const publish = both("send");
	return { publish, read: depth === 0 && both("read"), send: depth === 0 && publish };
}

/** Cancel pending work on a revoked right, a failed permission check, or loss of the permission watch. */
export async function authorized<T>(
	access: Watchable<Access>,
	op: keyof Access,
	ctx: Context,
	call: (ctx: Context) => Promise<T>,
): Promise<T | null> {
	const child = withCancel(ctx);
	const stop = (): void => {
		child.cancel();
	};
	try {
		const watch = await access.watch(child.context);
		if (!watch.value[op]) return null;
		void watch.closed.then(stop, stop);
		watch.start((frame) => {
			if (frame.kind === "failed" || !frame.value[op]) stop();
			return Promise.resolve();
		});
		const result = await call(child.context);
		child.context.abortSignal?.throwIfAborted();
		return access.value[op] ? result : null;
	} finally {
		stop();
	}
}

type Arrival = { readonly sourceRun: string; readonly transition: string };
/** The sender cannot substitute a different transition or a different run. */
export function matches(allowed: Arrival | null | undefined, asked: Arrival): boolean {
	return allowed?.sourceRun === asked.sourceRun && allowed.transition === asked.transition;
}

/** Project editing alone cannot authorize an agent or a loop back to the owner. */
export function publisher<T extends { readonly kind: string }>(
	by: T,
	origin: string,
	owner: string,
): by is T & { kind: "person" } {
	return by.kind === "person" && origin !== owner;
}

/** Never let a replacement worker handle a call for an earlier connection. */
export function isCurrent(
	current: { readonly ending: boolean; readonly host: { readonly incarnation: string }; readonly session: string },
	session: string,
	incarnation: string,
): boolean {
	return !current.ending && current.host.incarnation === incarnation && current.session === session;
}

/** A project or another session may list a reference but cannot use it. */
export function atOrigin<T extends { readonly link: { readonly origin: string } }, P extends string>(
	ref: T | null,
	workspace: string,
	person: P | undefined,
): { ref: T; person: P } | undefined {
	if (!person || ref?.link.origin !== workspace) return undefined;
	return { ref, person };
}

/** Check the same link before acquiring, before sending and before confirming. Never retarget an existing call. */
export async function onWorker<W, T>(
	expected: string,
	current: () => string | undefined,
	acquire: () => Promise<W>,
	call: (worker: W) => Promise<T>,
): Promise<T> {
	function check(): void {
		if (current() !== expected) throw new Error("Run unavailable");
	}
	check();
	const worker = await acquire();
	check();
	const answer = await call(worker);
	check();
	return answer;
}
