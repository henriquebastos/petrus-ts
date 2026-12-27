// Runs the app over delivery files: node examples/comment-replies/src/main.ts <state-dir> <delivery.json>...
// It is the composition root: the only file that reads the system clock and process arguments.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { definitionOrder } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { compile } from "@earendil-works/pi-schema";
import { Delivery } from "./deliveries.ts";
import { handleDelivery } from "./host.ts";
import { net } from "./net.ts";

const [stateDirectory, ...deliveryPaths] = process.argv.slice(2);
if (stateDirectory === undefined) {
	throw new Error("usage: main.ts <state-dir> <delivery.json>...");
}
const context = BACKGROUND_CONTEXT;
const deliveryOf = compile(Delivery);
// eslint-disable-next-line no-restricted-properties -- the composition root makes the clock that the runtime takes
const clock = { now: () => Date.now() };
// This demo permits 10,000 reply starts per stored instance. Reopening does not reset that ceiling.
const runtime = createRuntime({
	name: "comment-replies",
	nonce: randomUUID(),
	net,
	policy: definitionOrder,
	clock,
	startLimit: 10_000,
});
const registry = createRegistry();
registry.install(runtime.extension);
// With fsync a power loss leaves whole commits only. Durable's JSONL storage (1.11.0) does not flush the marker, so
// the last acknowledged commits can still be lost.
const storage = await openNodeJsonlStorage(stateDirectory, context, { fsync: true });
const harness = await Harness.open(storage, { models: createModels(), registry, now: clock.now }, context);
try {
	harness.resume();
	const instance = runtime.instance(harness, (await harness.root(context)).id);
	for (const path of deliveryPaths) {
		const parsed = deliveryOf.validate(JSON.parse(await readFile(path, "utf8")));
		if (!parsed.ok) {
			throw new TypeError(`${path} holds no delivery: ${JSON.stringify(parsed.errors)}`);
		}
		const delivery = parsed.value;
		const handled = await handleDelivery({ harness, instance }, delivery, context);
		await harness.waitForIdle(context);
		const summary = handled.kind === "ignored" ? `ignored: ${handled.reason}` : handled.status;
		console.log(`${delivery.id} ${summary}`);
	}
	await harness.waitForIdle(context);
	console.log(JSON.stringify((await instance.state(context)).marking));
} finally {
	await harness.close(context);
}
