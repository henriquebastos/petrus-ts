import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { deliverScopedInTx, hostIntegrationScope } from "@petrus/host";
import { openDemoStorage } from "./demo-storage.ts";
import { defineTask } from "@earendil-works/pi-durable";
import { definitionOrder } from "@petrus/petri-net";
import type { ExecutionInput, HandlerResult } from "@petrus/runtime";
import { createRuntime, execution } from "@petrus/runtime";
import { compile, obj } from "@earendil-works/pi-schema";
import { arrive, Findings, initial, net, review, Work } from "./net.ts";
import type { ReviewFindings, ReviewWork } from "./net.ts";
import { parse } from "./parse.ts";

export const context = BACKGROUND_CONTEXT;

export type Reviewer = (work: ReviewWork, context: Context) => ReviewFindings | Promise<ReviewFindings>;

export type Demo = Pick<Awaited<ReturnType<typeof openDemoStorage>>, "recording" | "instance" | "close"> & {
	readonly admit: (revision: { readonly seq: number; readonly sha: string }) => Promise<void>;
	readonly runReady: () => Promise<void>;
	readonly moveTo: (time: number) => void;
};

const reviewBinding = compile(obj({ w: Work }));
const findingsOf = compile(Findings);

/** Native sleeps make the scripted review finish only when the demo advances its clock. */
export async function openDemo(reviewer: Reviewer): Promise<Demo> {
	let time = 0;
	let quiet = Promise.withResolvers<undefined>();
	const task = defineTask<ExecutionInput, { readonly phase: "wait" | "review" }, HandlerResult>({
		name: "pr-review:review",
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: ({ input }, rt, ctx) => rt.sleepUntil(input.startedAt + 10, { phase: "review" }, ctx),
			review: async ({ input }, rt, ctx) => {
				const { w } = parse(reviewBinding, input.binding);
				// `Findings` is open, so the reviewer's findings may carry more fields; the tokens get only these two.
				const value = parse(findingsOf, await reviewer(w, ctx)).map(({ id, note }) => ({ id, note }));
				return rt.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: { variant: "reviewed", value } } }),
					ctx,
				);
			},
		},
		abort: (_task, rt, ctx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	const runtime = createRuntime({
		name: "pr-review",
		nonce: randomUUID(),
		net,
		executions: [execution(review, task)],
		policy: definitionOrder,
		clock: { now: () => time },
		startLimit: 1000,
	});
	const { harness, instance, recording, close } = await openDemoStorage(runtime, {
		now: () => time,
		onWake: (wake) => {
			if (!wake.active) quiet.resolve(undefined);
		},
	});
	try {
		await instance.initialize(initial, context);
	} catch (error) {
		await close();
		throw error;
	}
	return {
		recording,
		instance,
		admit: async ({ seq, sha }) => {
			const events = [{ transition: arrive.id, result: { variant: "ok", value: { seq, sha } } }];
			const request = { integration: hostIntegrationScope("demo"), deliveryKey: String(seq), events };
			await harness.commit((tx) => deliverScopedInTx(tx, instance.conversationId, instance, request), context);
		},
		runReady: async () => {
			quiet = Promise.withResolvers<undefined>();
			harness.resume();
			if (harness.wake().active) await quiet.promise;
		},
		moveTo: (next) => {
			time = next;
		},
		close,
	};
}
