# Native sleeps and explicit retries

A sleeping worker still holds its firing's inputs. The scheduler can reserve unrelated work while the worker
sleeps. The worker controls the deadline and checkpoint. Neither a sleep nor a retry consumes another start credit.

## Choose a deadline

A reminder should arrive 25 milliseconds after reservation, even if the worker starts late.

| Clock (ms) | Event | Marking | Active firing |
| --- | --- | --- | --- |
| 50 | Scheduler reserves the reminder. | `requested` is empty. | `startedAt: 50` |
| 50 | Worker saves its result and sleeps until 75. | `reminded` is empty. | Held |
| 74 | Harness checks the deadline. | `reminded` is empty. | Held |
| 75 | Worker ends. Coordinator settles the result. | `reminded` holds the reminder. | None |

For this behavior, call `runtime.sleepUntil(input.startedAt + delayMs, checkpoint, context)` in the worker phase.
Use `runtime.now() + delayMs` instead if the delay should start when the phase runs. The runtime and Harness
must share the same clock across restarts.

Committing the sleep ends the phase. Durable retains the deadline and checkpoint across reopen. If the process
is down at the deadline, the task resumes when scheduling next runs. Store the chosen result in the checkpoint
so the next phase can finish without repeating external work.

Tests: `test/delays.test.ts` "holds reminder on requested until exact deadline and releases at due time",
"delayFaultProperty holds for createRuntime under crashes and outages".
`../../../test/gates/simulation.test.ts` "an outage after a crash finds the runtime that counts a delay from the handler's run".

## Wake the Harness

Without `onWake`, Durable sets a timer for sleeping tasks while scheduling runs. With `onWake`, the host
must arrange the wakeup. Use `harness.wake()` to read the next deadline and call `harness.resume()` when due.
[Cancellation](aborts.md) can interrupt a sleep. The abort handler chooses whether to supply a result.

Test: `test/aborts.test.ts` "sleepingAbortProperty holds for createRuntime".

## Retry only the intended work

For a transient outage, catch the expected error and save a checkpoint that retries the relevant phase.
For a business refusal, return a declared result variant. An uncaught error faults the worker. Petrus does not
add a retry or a result.

A terminal worker and a failed settlement need a different response. Repair the output error and
[resolve the active firing](broken-instances.md). Do not repeat the external request.

Tests: `test/execution.test.ts` "leaves an uncaught native error faulted instead of adding retries or a result".
`../../../test/gates/simulation.test.ts` "the outage finds the runtime that drops the authored task's explicit retry".
