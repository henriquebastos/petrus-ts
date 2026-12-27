import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openDemoStorage } from "@petrus/example-pr-review/demo-storage";
import { fc, test } from "@fast-check/vitest";
import type { LiveMessage, LiveView } from "@petrus/net-view-model";
import { applyLive } from "@petrus/net-view-model";
import { definitionOrder } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { followInstance } from "@petrus/runtime-replay";
import { expect } from "vitest";
import { initialMarking, producerConsumer, producerConsumerHandlers } from "../src/producer-consumer.ts";

const context = BACKGROUND_CONTEXT;

/** What a display holds after these messages, in order. It throws when the display would have to connect again. */
function viewOf(messages: readonly LiveMessage[]): LiveView {
	let view: LiveView | null = null;
	for (const message of messages) {
		const next = applyLive(view, message);
		if (next === "resync") throw new Error(`the display must connect again at ${message.type}`);
		view = next;
	}
	if (view === null) throw new Error("no message came");
	return view;
}

async function openRun(): ReturnType<typeof openDemoStorage> {
	let time = 0;
	const clock = { now: () => time++ };
	const runtime = createRuntime({
		name: "follow",
		nonce: randomUUID(),
		net: producerConsumer,
		executions: producerConsumerHandlers({
			make: (order) => Promise.resolve(typeof order === "string" ? order.replace("order", "item") : order),
			use: () => Promise.resolve(),
		}),
		policy: definitionOrder,
		clock,
		startLimit: 100,
	});
	return openDemoStorage(runtime, { now: clock.now });
}

/** A display that connects gets the snapshot of that moment, and then the messages emitted after it. */
type Connection = { readonly snapshot: LiveMessage; readonly emittedBefore: number };

test.prop([fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 3 })], { numRuns: 20 })(
	"a display that connects at any commit of a real run ends with all committed revisions and the committed marking",
	async (orders, capacity) => {
		const session = await openRun();
		const { harness, instance, readSince } = session;
		const emitted: LiveMessage[] = [];
		const reported: unknown[] = [];
		const connections: Connection[] = [];
		const follower = followInstance({
			net: producerConsumer,
			instance: "run",
			title: "Producer & consumer",
			source: "test",
			read: async () => ({ snapshot: await instance.state(context) }),
			readSince,
			// Durable calls this inside its commit, so the follower must not read there; a display connects here.
			subscribe: (wake) => {
				const observation = harness.observeCommits({
					advance: () => {
						wake();
						connections.push({ snapshot: follower.snapshot(), emittedBefore: emitted.length });
					},
					end: () => undefined,
				});
				return () => {
					observation.detach();
				};
			},
			emit: (message) => emitted.push(message),
			report: (error) => reported.push(error),
		});
		connections.push({ snapshot: follower.snapshot(), emittedBefore: 0 });
		try {
			await instance.initialize(initialMarking(orders, capacity), context);
			harness.resume();
			await harness.waitForIdle(context);
			const state = await instance.state(context);
			const whole = (await session.recording("Producer & consumer", "test")).frames;
			await expect.poll(() => viewOf([follower.snapshot()]).recording?.frames.length).toBe(whole.length);
			follower.stop();
			expect(reported).toStrictEqual([]);
			expect(viewOf(emitted).recording?.committedMarking).toStrictEqual(state.marking);
			expect(connections.length).toBeGreaterThan(orders * 4);
			for (const { snapshot, emittedBefore } of connections) {
				const view = viewOf([snapshot, ...emitted.slice(emittedBefore)]);
				expect(view.status).toStrictEqual({ type: "following" });
				expect(view.recording?.frames).toStrictEqual(whole);
				expect(view.recording?.committedMarking).toStrictEqual(state.marking);
			}
		} finally {
			follower.stop();
			await session.close();
		}
	},
);
