import type { ConnectionState } from "@earendil-works/pi-roam/v1";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Access, Action, Hold, Result } from "@earendil-works/pi-roam/v1/web";
import type { ReactElement, ReactNode } from "react";
import type { Console } from "../plugin.ts";
import type { RunPort } from "./pane.tsx";
import { Pane } from "./pane.tsx";

type Reader = Pick<Access<typeof Console, "read">, "list" | "inspect">;
type Sender = Pick<Access<typeof Console, "send">, "act">;
type Reads = Pick<Action, "overlap">;
type Writes = Pick<Action, "run">;

function answer(result: Result<string>): string {
	switch (result.kind) {
		case "done":
			return result.value;
		case "failed":
			throw new Error(result.error);
		case "busy":
			throw new Error("Another request is still pending.");
	}
}

/** Poll through a cancellable read action. A write never waits behind a poll. */
export function runPort(read: Reader, send: Sender | undefined, reads: Reads, writes: Writes): RunPort {
	return {
		list: (signal) => reads.overlap((ctx) => read.list({}, withAbortSignal(signal, ctx))).then(answer),
		inspect: (id, signal) =>
			reads.overlap((ctx) => read.inspect({ run: id }, withAbortSignal(signal, ctx))).then(answer),
		send: send && ((request) => writes.run((ctx) => send.act(request, ctx)).then(answer)),
	};
}

/** A disconnected page keeps its last hold. Unmount the console to remove stale controls. */
export function Connection({
	state,
	children,
}: {
	readonly state: ConnectionState | undefined;
	readonly children: ReactElement;
}): ReactElement {
	if (state === "waiting" || state === "connecting") return <p>Waiting for Pi to reconnect…</p>;
	return children;
}

type ConsoleHold =
	| Exclude<Hold<typeof Console>, { kind: "ready" }>
	| {
			readonly kind: "ready";
			readonly held: { readonly can: { readonly read?: Reader; readonly send?: Sender } };
	  };

type Props = {
	readonly hold: ConsoleHold;
	readonly reads: Reads;
	readonly writes: Writes;
	readonly unavailable: ReactElement;
	readonly failed: (error: string) => ReactElement;
	readonly sharing: (run: string | undefined) => ReactNode;
};

/** Only a ready console with Read can start polling. */
export function ConsoleView({ hold, reads, writes, unavailable, failed, sharing }: Props): ReactElement {
	if (hold.kind === "loading") return <p>Opening Petrus…</p>;
	if (hold.kind === "unavailable") return unavailable;
	if (hold.kind === "failed") return failed(hold.error);
	const { read, send } = hold.held.can;
	if (!read) return unavailable;
	return <Pane port={runPort(read, send, reads, writes)} sharing={sharing} />;
}
