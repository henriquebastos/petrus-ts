import { fireSource, isSourceTransition } from "@petrus/petri-net";
import type { Context, defineFacet } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT, forbidden, untilAborted } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess } from "@earendil-works/pi-roam/v1/worker";
import type { Follower, FollowOptions } from "@petrus/runtime-replay";
import { followInstance, recordingFromSnapshots } from "@petrus/runtime-replay";
import { equal } from "@earendil-works/pi-schema";
import { readStableInstance } from "@petrus/runtime";
import { Console } from "../plugin.ts";
import type { instances, Run } from "./instances.ts";
import { deliver } from "./instances.ts";
import { act, inspect, presentation } from "./operations.ts";
import { serveSharing } from "./sharing.ts";
type Host = Parameters<Parameters<typeof defineFacet>[0]>[0];

function graph({ version }: Run): Pick<FollowOptions, "net" | "title" | "source" | "graphVersion"> {
	return {
		net: version.runtime.net,
		title: version.lowered.name,
		source: "workflow.pnet",
		graphVersion: version.definition,
	};
}
/** Subscribe to this run only. No historical reads are assumed. */
function follow(run: Run): Follower {
	return followInstance({
		...graph(run),
		instance: String(run.id),
		read: async () => ({ snapshot: await run.instance.state(BACKGROUND_CONTEXT) }),
		subscribe(wake) {
			const subscription = run.h.observeCommits({
				advance({ changes }) {
					if (changes.some((c) => "conversationId" in c && c.conversationId === run.id)) wake();
				},
				end: () => undefined,
			});
			return () => {
				subscription.detach();
			};
		},
		emit: () => undefined,
		report: () => undefined,
	});
}

/** Read the operator controls and committed frame under one revision fence. */
function view(run: Run, follower: Follower, ctx: Context): Promise<string> {
	return readStableInstance(run.h, run.id, async () => {
		const snapshot = await inspect(run, ctx);
		const details = await presentation(run, ctx, snapshot);
		const live = follower.snapshot();
		const current = recordingFromSnapshots({ ...graph(run), snapshots: [{ snapshot }] });
		// A commit may be newer than the follower's last read. Never pair current actions with an older frame.
		const tail = live.type === "recording" ? live.recording.frames.at(-1) : undefined;
		const recording =
			live.type === "recording" && equal(tail, { ...current.frames[0], livePosition: tail?.livePosition })
				? live.recording
				: current;
		return JSON.stringify({ ...details, recording });
	});
}

/** A shared arrival cannot supply an arbitrary value or fire a consuming transition. */
export function acceptsArrival(target: Run, transition: string): boolean {
	const source = target.version.runtime.net.transitions.find((t) => t.id === transition);
	return (
		source !== undefined &&
		isSourceTransition(source) &&
		fireSource(source, {}, { variant: "done", value: null }, {}).ok
	);
}

/** One subscriber owns one bounded history, even when the harness changes under the same run ID. */
export function consoleWindow(): {
	readonly inspect: (target: Run, ctx: Context) => Promise<string>;
	readonly stop: () => void;
} {
	let active: { id: Run["id"]; h: Run["h"]; follower: Follower } | undefined;
	const stop = (): void => {
		active?.follower.stop();
		active = undefined;
	};
	return {
		stop,
		inspect(target, ctx) {
			if (active?.id !== target.id || active.h !== target.h) {
				stop();
				active = { id: target.id, h: target.h, follower: follow(target) };
			}
			return view(target, active.follower, ctx);
		},
	};
}
/** A held console follows at most one run. Its bounded window ends with the held object. */
export function serveConsole(host: Host, runs: () => Promise<ReturnType<typeof instances>>): void {
	const lookup = async (run: string, ctx: Context): Promise<Run> => (await runs()).lookup(run, ctx);
	host.serve(
		Console,
		(_, by, __, self) => {
			const window = consoleWindow();
			self.onLive(async (ctx) => {
				try {
					await untilAborted(ctx);
				} finally {
					window.stop();
				}
			});
			return {
				async list(_, ctx) {
					const rows = await (await runs()).list(ctx);
					return JSON.stringify(
						rows.map(({ run, title, status, executionVersion }) =>
							status === "incompatible" ? { run, title, incompatibleVersion: executionVersion } : { run, title },
						),
					);
				},
				async inspect({ run }, ctx) {
					const target = await lookup(run, ctx);
					return window.inspect(target, ctx);
				},
				async act(input, ctx) {
					if (by.kind !== "person") throw forbidden("Only a person can operate the live run.");
					return act(await lookup(input.run, ctx), input, by.person, ctx);
				},
			};
		},
		{ admit: admitBySessionAccess(Console) },
	);
	serveSharing(host, {
		async accepts(run, transition, ctx) {
			return acceptsArrival(await lookup(run, ctx), transition);
		},
		async inspect(run, ctx) {
			const { used, ceiling, scheduling } = await inspect(await lookup(run, ctx), ctx);
			return JSON.stringify({ used, limit: ceiling, status: scheduling.status });
		},
		deliver: async (run, key, transition, variant, value, ctx) =>
			JSON.stringify(await deliver(await lookup(run, ctx), key, transition, variant, value, ctx)),
	});
}
