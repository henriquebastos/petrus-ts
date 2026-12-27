# Workers and results

A transition's inputs determine who can start it. Its outputs or result variants determine how it completes.
`runtime.net` is the authored net. No extra place holds pending work. The instance records each unfinished
internal firing in `activeFirings`.

## Choose a worker

- A **source** has no consuming inputs. The host supplies its result through `deliver`. Do not register a worker,
  even if the source declares typed variants.
- A consuming transition with `outputs` has one result, `{ variant: "done", value: null }`. The runtime supplies
  a worker that returns this result unless you provide one. A sink uses `outputs: []`.
- A consuming transition with `variants` requires a worker. Each variant declares a colour set for its value
  and the output arcs to evaluate with that value and the original binding.

Tests: `test/scheduling.test.ts`
"validates runtime options: rejects source executions, missing handler executions, and records enabled errors",
"keeps arrival, reservation, and completion in separate commits and runs ordinary routes and sinks automatically".

Pass `execution(transition, task)` in `createRuntime`'s `executions` list. Use the transition object from
`net.transitions`, not a copy. Register at most one execution per transition. The runtime extension registers
the scheduler, coordinator and workers. Register any child tasks in the same Harness registry with unique names.

Test: `test/runtime.test.ts` "each execution must name a unique transition object from this net".

The native Durable task receives `ExecutionInput`: `{ id, transition, binding, startedAt }`. The `id` names
the firing, not the task. `startedAt` is the reservation time, not the worker launch time.
A worker controls its phases, checkpoints, children, [sleeps and retries](delays.md) and [abort behavior](aborts.md).
It returns a `HandlerResult` with exactly `variant` and `value` when it has a result.

Test: `test/execution.test.ts`
"registers unrelated native tasks and preserves their input, ownership, checkpoints and results".

## Why each firing has its own coordinator

A worker can choose a result while its children still use a resource. Releasing the resource then would let
another worker use it too soon. Waiting for all workers together would also delay unrelated results.

Three jobs start together. One owns two sleeping children, one has a faulty output expression and one finishes immediately.

| Time | Event | Active jobs | Outputs published so far |
| --- | --- | --- | --- |
| 0 | The first worker chooses success. The second coordinator faults. The third settles. | with-children, bad | healthy |
| 10 | The first child ends. | with-children, bad | healthy |
| 30 | The last child ends. The first coordinator settles. | bad | healthy, with-children |
| After repair | An operator resolves the remaining firing. | none | healthy, with-children, bad |

Test: `test/scheduling.test.ts`
"holds resources through owned children, isolates settlement faults, and resolves stored receipts without rerunning work".

## Commit boundaries

1. **Reserve.** The scheduler consumes the step's inputs without evaluating outputs. For each firing it records
   the transition, binding, start time, actual inputs and coordinator task ID. It creates the conversation-owned
   coordinator and initializes an empty launch receipt in the same commit.
2. **Launch.** The coordinator checks the graph version, active firing and receipt. It creates one worker that
   it owns, stores the worker ID in the receipt and commits an `allSettled` wait on that worker.
3. **Execute.** The worker runs its native phases. Durable can hold its outcome as `completing` while ordinary
   owned children run. The coordinator waits for `terminal`.
4. **Settle.** The coordinator checks the worker's ownership, conversation and input against the firing.
   For a valid result it publishes only the chosen variant's outputs, removes the active firing and records
   one completion. It requests selection and ends in that commit. Downstream reservations need a separate decision.

Terminal task records discard checkpoints. The `petrus.native-launch` receipt keeps the worker ID under the
coordinator ID. An initialized empty receipt means the coordinator never launched a worker. A missing receipt
is an error, not proof that launch never happened.

Tests: `../../../test/gates/simulation.test.ts`
"the worker first calls the service after reservation commits",
"the fault property finds the runtime that records a result under a request id that is not the operation's",
"the late coordinator settles without a crash" and
"an atomic coordinator survives a crash after reservation".
`test/coordination.test.ts`
"resumes a reservation once and records the worker as a single launch receipt delta",
"refuses settlement when the launch receipt no longer names the checkpoint worker" and
"refuses premature settlement while the recorded worker still sleeps".
`test/handlers.test.ts` "handlerFaultProperty holds for createRuntime under crashes and service outages",
"routes done and refused variants to their respective output places and returns slots".
`examples/classics/test/mutual-exclusion.test.ts`
"holds the mutex through native completion and both owned children, under generated completion orders and crashes".

## Results and external effects

A `completed`, `failed` or `aborted` worker outcome can carry a result. A fault, orphaned worker or outcome
without a result leaves the firing active. A malformed result faults the coordinator. Neither case produces
outputs or restores inputs. See [operator resolution](broken-instances.md).

Tests: `test/coordination.test.ts`
"faults coordinator when worker returns a malformed result envelope and leaves firing resolvable",
"refuses resolve while coordinator/worker are live and accepts valid resolve once both are terminal".

A crash can repeat a worker invocation after an external service accepted a request. Use the instance identity
and firing ID together as the service's idempotency key. A resource token limits concurrent firings inside the net.
It cannot stop a remote request that outlives the process.

Test: `test/handlers.test.ts` "handlerRaceProperty holds for createRuntime under concurrent arrivals and slot limits".
