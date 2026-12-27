# Cancel an active firing

`instance.abort(firingId, context)` requests cancellation of one firing, not of the scheduler or the whole step.
Use an ID from `inFlight(context)`. The runtime checks the active firing and its coordinator before it asks
Durable to abort the coordinator. An unknown or already settled firing is an error.

- `marked` acknowledges a cancellation request. It does not promise a particular result or that the worker has stopped.
- `terminal` means the coordinator had already ended when Durable handled the request. A firing can remain active
  after its coordinator ends without publishing a result.

Tests: `test/aborts.test.ts` "rejects abort on unknown firing ID and routes aborted sleeping work to cancelled".
`test/scheduling.test.ts`
"reevaluates paused instances when a new arrival fits remaining credit and fences graph version and coordinator identity".

## Which result wins

Durable propagates cancellation through the coordinator's owned work. A running worker must observe its cancellation
signal and stop. Durable waits for the invocation and ordinary owned work to end before running the abort handler.
Keep Harness scheduling enabled for cancellation to finish.

- **Before launch:** If cancellation prevents launch, the receipt stays empty. No worker supplies a result.
- **Running or sleeping:** The worker's abort handler can supply any declared result. For example, a worker can
  return `{ variant: "aborted", value: null }` to send a job to `cancelled` and return its slot. The variant name
  and value are choices of that net, not a runtime convention.
- **Outcome already chosen:** A worker in `completing` has fixed its outcome. Cancelling remaining children
  does not replace that outcome. If success depends on child results, inspect them before choosing success.

The coordinator's abort handler uses the same settlement checks as normal completion. It publishes a valid
terminal worker result even if the coordinator itself ends `aborted`. A saved sleep checkpoint is not a terminal
result. Without a result, the firing stays active for [operator resolution](broken-instances.md).
The runtime never invents a cancellation result or refunds the inputs.

Tests: `test/execution.test.ts` "keeps the native task's abort result".
`test/aborts.test.ts` "sleepingAbortProperty holds for createRuntime",
"abortFaultProperty holds for createRuntime under crashes and interleavings".
`../../../test/gates/simulation.test.ts`
"an abort of a sleeping task finds the runtime that records the delayed result instead".

## Check external effects

Cancellation cannot undo an external effect. Check what the service accepted before supplying a result or
starting compensation. Inspect the worker outcome and the net completion separately. Do not infer either
from the return value of `abort`.
