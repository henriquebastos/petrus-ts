import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { fc, test } from "@fast-check/vitest";
import type { LiveMessage, LiveView } from "@petrus/net-view-model";
import { applyLive } from "@petrus/net-view-model";
import { definitionOrder } from "@petrus/petri-net";
import type { NetInstance, Runtime } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { followLog, replay } from "@petrus/runtime-replay";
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

/** The bounded buffer on a real Harness over memory storage, with a clock of logical ticks. */
async function openRun(): Promise<{
	readonly runtime: Runtime;
	readonly harness: Harness;
	readonly instance: NetInstance;
}> {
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
	const registry = createRegistry();
	registry.install(runtime.extension);
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry, now: clock.now },
		context,
	);
	return { runtime, harness, instance: runtime.instance(harness, (await harness.root(context)).id) };
}

/** A display that connects gets the snapshot of that moment, and then the messages emitted after it. */
type Connection = { readonly snapshot: LiveMessage; readonly emittedBefore: number };

/** Waits until the follower has emitted the frames of the whole log: its last read comes after the run is idle. */
async function caughtUp(emitted: readonly LiveMessage[], frames: number): Promise<void> {
	const sent = (): number =>
		emitted.reduce((count, message) => count + (message.type === "frames" ? message.frames.length : 0), 1);
	for (let turn = 0; sent() < frames; turn += 1) {
		if (turn === 1_000) throw new Error("the follower did not reach the end of the log");
		await new Promise((resolve) => setImmediate(resolve));
	}
}

test.prop([fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 3 })], { numRuns: 20 })(
	"a display that connects at any commit of a real run ends with the replay of the committed log and the committed marking",
	async (orders, capacity) => {
		const { runtime, harness, instance } = await openRun();
		const emitted: LiveMessage[] = [];
		const reported: unknown[] = [];
		const connections: Connection[] = [];
		const follower = followLog({
			net: runtime.net,
			instance: "run",
			title: "Producer & consumer",
			source: "test",
			read: () => instance.state(context),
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
			await instance.enqueue({ requestId: "initial", tokens: initialMarking(orders, capacity) }, context);
			await harness.waitForIdle(context);
			const state = await instance.state(context);
			const whole = replay(runtime.net, state.log);
			await caughtUp(emitted, whole.length);
			follower.stop();
			expect(reported).toStrictEqual([]);
			expect(emitted.at(-1)).toMatchObject({ type: "frames", committedMarking: state.marking });
			expect(connections.length).toBeGreaterThan(orders * 4);
			for (const { snapshot, emittedBefore } of connections) {
				const view = viewOf([snapshot, ...emitted.slice(emittedBefore)]);
				expect(view.status).toStrictEqual({ type: "following" });
				expect(view.recording?.frames).toStrictEqual(whole);
				expect(view.recording?.committedMarking).toStrictEqual(state.marking);
			}
		} finally {
			await harness.close(context);
		}
	},
);
