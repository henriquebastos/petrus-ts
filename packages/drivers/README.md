# @petrus/drivers

A driver binds external work to a consuming `handler [t]` in a `.pnet` file. It builds a native Pi Durable
worker task. The runtime schedules the firing and publishes the result on the net. The host, runtime and
drivers share one copy of Pi Durable 1.11.0.

## 1 Bind a net

`bindLoweredNet` takes the result of `readNet`, a map of bindings by transition ID, a driver registry and
the services the drivers need. Choose bindings by the work each transition does:

- A source has no consuming inputs. The host supplies its result in a source event. Even a source declared
  with `handler` must not have a driver or custom execution.
- An ordinary consuming route or sink needs no binding. The runtime supplies a worker that returns
  `{ variant: "done", value: null }`.
- Each consuming `handler` needs a driver binding or a custom `execution(transition, task)`.
  The execution must use the exact transition object from the parsed net.

This example assumes four consuming handlers and a host that supplies `source`, `clock`, `nonce` and `shellRunner`.

```ts excerpt
import { readNet } from "@petrus/net-text";
import { definitionOrder } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { bindLoweredNet, createDefaultDriverRegistry, scriptedAgentPort } from "@petrus/drivers";

const parsed = readNet(source);
if (!parsed.ok) throw new Error("invalid net");

const port = scriptedAgentPort();
const bound = bindLoweredNet(
 parsed.value,
 {
  review: { driver: "agent", config: { prompt: "Review {{x}}", profile: "pr-reviewer" } },
  approve: { driver: "human", config: { prompt: "Approve {{x}}?" } },
  run_ci: { driver: "shell", config: { command: "pnpm", args: ["test"] } },
  cooldown: { driver: "delay", config: { delayMs: 5_000 } },
 },
 createDefaultDriverRegistry(),
 { clock, agentPort: port, shellRunner },
);

const runtime = createRuntime({
 name: parsed.value.name,
 nonce,
 net: bound.net,
 executions: bound.executions,
 policy: definitionOrder,
 clock,
 startLimit: 100,
});
```

Install `runtime.extension` and each extension in `bound.extensions` in the Harness registry before scheduling.
Register any extra child tasks too. Call `attachDriverValidators(harness, bound.executions)` on each open so
signal delivery checks the transitions of that Harness. Initialize the instance with `parsed.value.initial`.

To add a driver, use `defineDriver` with a unique `kind`, a closed `pi-schema` configuration schema and a
`bind` function. Register the result with `createDefaultDriverRegistry().register(driver)`. Registration returns
a new registry. Use `createDriverRegistry` to start without built-ins. Drivers can declare signals and supply
an extension for helper tasks or hooks.

Test: `test/contract.test.ts` "composes custom drivers and arbitrary TS execution handlers via bindLoweredNet".

## 2 From reservation to completion

Each internal start costs one credit, including a route or sink. The scheduler reserves the inputs and creates
a coordinator. The coordinator launches an owned worker with `ExecutionInput` fields `id`, `transition`,
`binding` and `startedAt`. The firing ID is the driver's `operationId`. Always pair it with `instanceId`.

The task chooses its own checkpoints, sleeps, retries and cancellation behavior. A worker can choose a result
while its children still run. The coordinator waits for `terminal`, not `completing`. It then validates the
result, publishes only that variant's outputs and requests selection in a separate commit from worker termination.
A result can release a firing even if the worker ended as `aborted` or `failed`.

If the worker ends without a result, the firing still holds its inputs. Once both tasks have ended, an operator
can supply a declared result with `resolve`. Do not repeat external work to repair an output error.

## 3 Agent and human tasks

Both drivers record the operation in the instance's `PendingOpsDoc` in the commit that puts the worker to sleep.
The entry includes the prompt, firing ID, worker task ID, allowed variants and result constraints.

- `human` waits for `HumanDecided`. Set `options` to restrict the choices and supply labels.
  Set `timeoutMs` for a deadline. Otherwise the decision can wait indefinitely.
- `agent` waits for `AgentSettled`, dispatch failure or a deadline (default 15 minutes). The same commit
  creates an owned dispatch task. It calls `AgentPort.findByOperationId` outside the transaction before
  `spawn` or, for a configured `conversationId`, `send`. A recovered task can reuse an earlier dispatch.
  `scriptedAgentPort` supports offline tests.

Before finishing a waiting agent operation, the worker requests cancellation of its dispatch task and calls
`withdrawQueued` if the port implements it. This includes timeout and abort. The port must ignore missing and already placed work. A transient storage failure gets one retry. A second failure blocks normal settlement. Withdraw only the matching
operation, never the entire conversation. The [Pi adapter](../host/README.md) records the submission ID at
admission so it can withdraw one queued input even in a shared conversation.

For both drivers, configure `abortVariant` and `abortValue` for a cancellation result. Use `timeoutVariant`
and `timeoutValue` for a deadline result. Without an explicit timeout variant, a declared `timeout` works
if it accepts the value. Omitted values default to `null`.

Test: `test/agent.test.ts`
"deduplicates spawn via findByOperationId after a crash between child dispatch and post-dispatch commit, and survives sleep reopen".

## 4 Deliver a result

Use `deliverAgentResult` or `deliverHumanDecision` with the instance and operation IDs. Delivery checks the
pending entry, the worker's identity, the status of the worker and its owners, and the payload. The variant
must be allowed and the value must belong to its colour set. Invalid input does not consume the signal.
Without an attached validator, delivery checks the supplied `options.transition` and stored constraints.
It rejects a non-null value that neither a transition nor a stored schema can verify.

One commit sends the signal and sets `delivered: true`. The helper then calls `harness.resume()`.
Acceptance does not mean the firing has completed. The Pi bridge uses `signalAgentInTx` to validate and
send the signal in its own terminal commit.

The worker removes the pending entry and records the settlement time and any audit metadata when it finishes.
Use `listPendingOps` rather than reading the document alone. If a task ended outside the driver, the list
filters it out. A later delivery reconciles the entry and returns `closed`. Use `findPendingOpsByConversation`
for shared conversations. `findPendingOpByConversation` returns `undefined` if the match is ambiguous.

Test: `test/signal-model.test.ts`
"keeps task state, PendingOpsDoc, and net marking consistent across arbitrary delivery, timeout, abort, and reopen sequences".

## 5 Shell and delay tasks

`shell` calls the injected `ShellRunner` outside transactions. It maps exit codes and timeouts to declared
variants or reads a typed result from successful JSON stdout with `parseJsonStdout`. The default timeout is
120 seconds. The runner receives an `AbortSignal`. If it ignores cancellation after timeout, the driver waits
200 ms by default before marking output as abandoned.

`envAllowlist` defaults to empty. It controls only `config.env`. The runner controls the process environment
and working directory. Inline output cannot exceed 64 KiB. The driver redacts known secret patterns and stores
the full redacted output in `ArtifactStore`. Use `createArtifactStore` to keep other large payloads out of markings.

`delay` saves the result and sleeps until `clock.now() + delayMs`. The deadline survives reopen. Neither
`shell` nor `delay` needs an entry in `PendingOpsDoc`.

Tests: `test/shell-delay.test.ts`
"bounds inline output with boundOutput at 64 KiB and stores full untruncated output in ArtifactStore" and
"sleeps natively until clock.now() + delayMs, survives reopen, and does not write PendingOpsDoc".

## 6 Limits

An invocation can repeat after a crash. Protect external effects with `(instanceId, operationId)` within one
Durable store. Across stores, use separate ports or add a store identity to the key. Cancellation does not
undo external effects. See the [drivers API](api/drivers.api.md).
