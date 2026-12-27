# Runtime specification

Delivery, reservation and completion commit separately. Batch events to prevent selection between them.

One payment starts a route that produces a shipping token and two identical audit tokens. A sink consumes the shipping token.

| Commit | Event | Marking after commit | Active firings | Starts used |
| --- | --- | --- | --- | --- |
| `external` | Host fires `pay/1` | paid: order | none | 0 |
| `reserve` | Scheduler starts `route/2` | empty | `route/2` | 1 |
| `complete` | Coordinator settles `route/2` | shipped: order, audit: order twice | none | 1 |
| `reserve` | Scheduler starts `publish/3` | audit: order twice | `publish/3` | 2 |
| `complete` | Coordinator settles `publish/3` | audit: order twice | none | 2 |

Test: `test/scheduling.test.ts`
"keeps arrival, reservation, and completion in separate commits and runs ordinary routes and sinks automatically".

## Instance identity and initialization

`createRuntime` validates the net and requires a nonnegative safe integer `startLimit`.
`runtime.instance(host, conversationId)` opens a handle, not a new marking. One conversation holds one instance.
The net name, graph version and execution model must match. Change `graphVersion` (default: `name`) when the graph changes. There is no migration.

Tests: `test/runtime.test.ts` "validates startLimit ceiling and netProblems at runtime creation".
`test/net-instance-commit.test.ts` "rejects mismatched net name, graphVersion, and execution model".

`initialize(marking, context)` validates the supplied marking and stores it once. Even an empty initial marking
requests selection. A repeated valid call returns `already-initialized` and the **current** marking.
`initializeInTx` lets a host commit setup metadata with the initial marking. Commit the first delivery separately.

- Standalone instances start with `initialized: false`, an empty marking and `lastChange: null`.
  Without explicit initialization, the first nonempty delivery initializes the instance in its `external` commit.
- With `requireInitialization: true`, reads, new nonempty deliveries and budget changes reject missing or
  uninitialized state. The managed host explicitly initializes each instance, including its delivery receipts.
  It can still return a stored acceptance if the runtime documents disappear. It cannot accept new work that way.

Tests: `test/runtime.test.ts` "initialize sets initial marking once, is idempotent, and rejects invalid markings".
`packages/host/test/invalid-admission-and-teardown.test.ts`
"stamps equal-ceiling raiseStartLimit, schedules empty init, isolates empty recordings, and stores zero SQLite revisions on caught bad binding".
`packages/host/test/operator-inbox.test.ts`
"losing both runtime documents preserves receipts but cannot reset the budget or the firing counter".

## Admission and redelivery

`deliver(events, context)` returns `{ at, firings }`. An empty list does nothing. Each `SourceEvent` names a
transition with no consuming inputs. The defaults are `binding: {}` and `result: { variant: "done", value: null }`.
After checking envelopes, the runtime fires each source against the preceding marking in order. Sources need
no worker or start credit. The first firing error rejects the batch.

`deliverInTx(tx, events, at?)` joins a host transaction. Call it before other table writes.
Await each call before the next for the same instance.
Their changes form one ordered `external` revision. Each call returns only its own firings.
Let errors abort the transaction to roll back host writes too.

Tests: `test/runtime.test.ts` "empty delivery returns cleanly and non-source transition delivery rejects".
`test/scheduling.test.ts` "a failed source output stops the batch before the next guard",
"rolls back an entire atomic source batch and host cursor when a later event fails",
"detaches object tokens from Durable draft proxies across warm-cache route to sink and combines multi-deliverInTx calls".

The runtime does not deduplicate deliveries. For retries after a lost acknowledgment, the host checks a receipt
by instance, integration and delivery key **before** calling `deliverInTx`. Identical ordered content returns
the original acceptance. Different content or order under that key is an error. Commit a new receipt and any
cursor change with the delivery and its selection request.

Tests: `packages/host/test/delivery-and-revisions.test.ts`
"deduplicates by (integration, deliveryKey) before enablement, rejects payload/order conflicts, and rolls back failed batches atomically".
`test/runtime.test.ts` "crashProperty holds for createRuntime under any crash before or after any commit",
"raceProperty holds for createRuntime under concurrent deliveries".

## Durable selection

Initialization, admission, completion and an increased ceiling request selection in the same transaction on an
initialized instance. `petrus.scheduler` keeps the latest task ID and generation.
A request creates a conversation-owned task only if no ID is present. A faulted reference stays visible until
[explicit retry](broken-instances.md).

Each `select` phase checks its ID and generation and reads the current marking inside its commit.
A stale task cannot reserve work. The policy receives enabled consuming bindings once per decision.
Allocation takes compatible bindings in policy order, without evaluating outputs. A policy that selects a source fails.

- A productive decision consumes the inputs, charges one credit per firing, records each active firing and
  creates its coordinator. Its checkpoint counts starts, not steps. Selection continues without waiting for results.
- An empty decision clears any pause. An over-budget decision reserves **nothing** and records a pause.
  Both retire the task and clear its ID atomically. An arrival after retirement requests a new task.

Tests: `test/runtime.test.ts` "a scheduler checkpoint counts both starts in one step".
`packages/petri-net/test/handlers.test.ts`
"reserveStep and reserveStepIndexed exclude sources, reject source selections, and never evaluate outputs".
`test/scheduling.test.ts` "rejects executing a scheduler task whose generation no longer matches schedulerDoc",
"handles empty-selection scheduler retirement racing with a new arrival without stranding work".
`../../../test/gates/simulation.test.ts`
"the crash property rejects two jobs reserved together under a one-at-a-time policy",
"the crash property finds the runtime that admits source events without requesting durable scheduling",
"a crash finds the runtime that creates the coordinators of reserved firings in a second commit".

## Completion

Each coordinator launches one owned worker and waits for `terminal`, not `completing`. A valid result completes
only its active firing. A missing result leaves the firing active. An output error faults that coordinator without
blocking other completions. [Cancellation](aborts.md) requests an abort, not a refund. [Manual resolution](broken-instances.md)
requires terminal tasks and rejects stale firing IDs.

Tests: `test/scheduling.test.ts`
"holds resources through owned children, isolates settlement faults, and resolves stored receipts without rerunning work".
`test/coordination.test.ts` "refuses resolve while coordinator/worker are live and accepts valid resolve once both are terminal".

## Start budget

`budget(context)` returns `{ ceiling, used, paused }`. The stored ceiling and cumulative usage survive reopen.
Completion never refunds credit. A pause does not stop [active firings](handlers.md) from settling.
A new arrival or completion can change which step fits. `raiseStartLimit(ceiling, context)` sets an absolute ceiling.
A decrease fails. An equal value grants no credit. An increase clears the pause and can restart selection without a live worker.

Tests: `test/scheduling.test.ts`
"pauses on over-budget whole step and resumes when raiseStartLimit grants credit with no live workers",
"reevaluates paused instances when a new arrival fits remaining credit and fences graph version and coordinator identity".

## Inspection and revisions

`state(context)` returns the committed snapshot. `inFlight(context)` lists active firings in reservation order,
including unresolved ones. `inspect(context)` reads state and scheduling together and retries if a conversation
commit intervenes. `scheduling(context)` reports `idle`, `paused`, `scheduled`, `blocked` or `faulted`.
An idle scheduler does not imply that all firings ended.

Tests: `packages/host/test/inbox-consistency.test.ts`
"a snapshot taken while selection pauses never mixes an arrival with the later pause",
"a budget increase cannot report idle between paused and blocked".

Chord checkpoints the rewindable `petrus.net-instance` document (version 2, `scheduled-v1`) every 32 deltas.
Each initialized revision stores the graph version, marking, enabled bindings or inspection error, active firings,
budget, firing counters and `lastChange`. Enabled bindings can include sources.
`nextFiringId` starts at zero and counts source firings plus internal starts. Each total must cover its visible firings.
New IDs use consecutive numbers ending at this counter.

- `init` sets the initial marking. `budget` leaves the marking unchanged. Neither starts nor completes a firing.
- `external` lists ordered IDs in `started` and the same firings in `completed`.
- `reserve` lists ordered IDs in `started`. Look up their input movements in that revision's `activeFirings`.
- `complete` copies one firing's start evidence into `completed` and adds its completion time, result and actual
  outputs. Preserve arc IDs, token order, duplicates and empty outputs. Do not animate those inputs a second time.

`parseNetInstanceRecord` needs neither net code nor earlier revisions.
Tests: `test/net-instance-record.test.ts` "configures rewindable history with periodic checkpoints",
"no firings precede initialization", "counts visible firings against the correct totals",
"requires lastChange on initialized stored revisions even after a sink empties the marking",
"rejects reversed or skipped source IDs even when starts and completions agree",
"rejects reused firing numbers across active and completed transitions",
"a reservation must name the latest starts in order even when older firings are active",
"rejects a firing that is both active and completed in the same revision" and
"accepts repeated sources in order and a sink completion while another firing stays active".
`test/scheduling.test.ts`
"materializes cold rewindable completion revisions on file-backed SQLite after restart without running guards".
`packages/host/test/inbox-consistency.test.ts` "a pause cannot hide a counter reset that would reuse a completed approval".

## Limits

History, launch receipts and task records grow with work. Each runtime caches up to eight indexed markings,
not a fixed number of bytes. Reuse requires a matching stamp. Each runtime needs a fresh nonce.
Test: `test/net-instance-cache.test.ts`
"takes and transfers ownership, generates monotonic unique stamps, and evicts oldest entries past capacity".
