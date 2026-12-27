# @petrus/runtime

Petrus runs one coloured Petri net per Pi Durable conversation. The host delivers events to **sources**,
transitions with no consuming inputs. A delivery commits the source outputs and requests selection.
It does not reserve downstream work.

The scheduler reserves a step in a later commit. Each reservation consumes inputs and creates an **active firing**.
A coordinator launches one worker for that firing and waits for it to end. The coordinator then commits the
result and its outputs. Even an ordinary route or sink follows this sequence.

## Run a standalone instance

Install `@earendil-works/pi-durable` and `@earendil-works/chord` at 1.11.0 as peer dependencies.
Use the same clock for the runtime and the Harness. Install the runtime extension and any native child tasks
before resuming work. Give each runtime object a fresh `nonce`, including after restart.

In this example, the `pay` source accepts an order number as its `ok` result. The routes use default workers.

```ts excerpt
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { definitionOrder, transitionId } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";

const clock = { now: () => Date.now() };
const runtime = createRuntime({
  name: "orders", graphVersion: "orders-v1", nonce: randomUUID(), net,
  policy: definitionOrder, clock, startLimit: 10_000,
});
const registry = createRegistry();
registry.install(runtime.extension);
const harness = await Harness.open(storage, { models, registry, now: clock.now }, context);
const instance = runtime.instance(harness, (await harness.root(context)).id);
await instance.initialize({}, context);
harness.resume();
const accepted = await instance.deliver([
  { transition: transitionId("pay"), result: { variant: "ok", value: "order-42" } },
], context);
const { state, scheduling } = await instance.inspect(context);
```

`accepted.firings` describes only the source events. The scheduler may already have advanced by the time
`inspect` returns. Check both `scheduling` and `state.activeFirings`: an idle scheduler can still have workers
in progress or unresolved results. See `test/scheduling.test.ts` for the complete order net.

## Choose the host boundary

- **Standalone:** Call `initialize` to set a starting marking once. If you omit it, the first nonempty delivery
  starts from an empty marking. Calling `deliver` twice fires the sources twice.
- **Managed:** `@petrus/host` sets `requireInitialization: true`. It commits initialization with host metadata
  and uses delivery keys to recognize retries. A missing instance is not an invitation to start over.
  See the [host README](../host/README.md).
- **Custom host:** Use `initializeInTx` for setup. In a separate transaction, check your receipt before calling
  `deliverInTx`. Commit the receipt, cursor and delivery together before acknowledging the sender.

Use a new instance for a different graph version or execution model. The runtime does not migrate old storage.
`startLimit` bounds cumulative internal starts, including routes and sinks. It does not limit worker retries.

## Reference

- [Runtime specification](docs/spec.md): admission, scheduling, budgets and revision data.
- [Workers and results](docs/handlers.md): register native tasks and publish typed outputs.
- [Sleeps and retries](docs/delays.md): choose deadlines and checkpoints.
- [Cancellation](docs/aborts.md): interpret abort requests and worker results.
- [Faults and operator resolution](docs/broken-instances.md): retry selection or resolve a firing.
- [Public API](api/runtime.api.md): exported types and signatures.
