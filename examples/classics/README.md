# Classical nets with handlers

Small nets from the literature on concurrency, run with handler transitions (see
[packages/runtime/docs/handlers.md](../../packages/runtime/docs/handlers.md)). Each one checks the handlers
against an invariant the net is known for. The problems are from E. W. Dijkstra, "Cooperating sequential
processes" (EWD 123, 1965), and "Hierarchical ordering of sequential processes" (EWD 310, 1971) for the dining
philosophers. The simple protocol is from K. Jensen, L. M. Kristensen and L. Wells, "Coloured Petri Nets and CPN
Tools for modelling and validation of concurrent systems" (STTT 9, 2007), section 2, with the retransmission
delay of its timed form in Fig. 14. The nets are their usual Petri-net forms, with each piece of outside work
as a handler. [docs/order-process.md](docs/order-process.md) adds a workflow net with cancellation and a declarative
`handler [...]` net on `@petrus/drivers`; [docs/scale.md](docs/scale.md) has scale runs and count budgets.
The [watchdog](docs/watchdog.md) uses read and inhibitor arcs to expire jobs without answers.
The [viewer](docs/viewer.md) shows recorded runs.

Each run starts with an initial marking. The scheduler reserves one compatible step per commit. It consumes the
inputs and creates one coordinator per firing. Even a simple route runs a worker. After the worker and its owned
children end, the coordinator commits that firing's outputs separately. An active firing holds its inputs until
settlement, even after a fault. In the equations below, `(free)` counts tokens on a place and `[produce]` counts
active firings of a transition. The graph needs no extra places to hold work.

The tests use fake services and fast-check to vary completion order. `test/disk.ts` records each committed net
snapshot and can fail any storage commit. A new Harness reopens the same memory storage. Repeating initialization
preserves the committed state. The tests check invariants across both runs. `test/order-handlers.test.ts` uses
its own storage and manual clock for specific crash points.

## 1 Producer and consumer with a bounded buffer

`src/producer-consumer.ts`. A producer makes an item for each order, and a consumer uses each item. The buffer
has room for `capacity` items; each free slot is a token on `free`.

- `produce` takes an order and a slot. Its worker makes the item. The `made` result puts the item in `buffer`.
  The slot counts against capacity from reservation, even before the worker starts.
- `consume` takes an item. Its worker uses it. The `done` result puts the item on `used` and returns the slot.

At every commit, `(free) + [produce] + (buffer) + [consume] = capacity`. Each order is in one stage:
`(orders) + [produce] + (buffer) + [consume] + (used)` is the number of orders. After recovery and completion,
every item has been used once and every slot is free.
Test: `test/producer-consumer.test.ts` "keeps the buffer bounded and each order in one stage at every commit,
under any order of work and a crash at any commit".

## 2 Mutual exclusion

`src/mutual-exclusion.ts`. Processes use a shared resource one at a time. The one token on `mutex` is the
resource token.

`critical` takes a waiting process and the resource token. Its worker runs the critical section. The `left`
result returns the token. At every commit `(mutex) + [critical] = 1`.

The fake resource detects overlapping holders. It counts a retry of the same firing after a crash as the same
holder. Test: `test/mutual-exclusion.test.ts` "never has two holders inside, under any
order of work and a crash at any commit".

The worker can choose completion while two children remain live. The resource stays held until both children end
and settlement commits. Test: `test/mutual-exclusion.test.ts`
"holds the mutex through native completion and both owned children, under generated completion orders and crashes".

## 3 Dining philosophers

`src/dining-philosophers.ts`. Philosophers sit round a table with one fork between each two plates. Philosopher
`k` eats with fork `k` on the left and fork `k + 1` (round the table) on the right, so no two neighbours may eat
at once (EWD 310). Each token on `hungry` is one meal a philosopher still wants.

- `eat` is a handler transition that takes a hungry philosopher and both of its forks in one firing. Its
  expression input arc computes the two forks from the philosopher's seat, so a binding chooses only the
  philosopher. Its work is the meal, and its variant `ate` puts the philosopher on `fed` and gives both forks back.

Philosophers who are not neighbours can start in the same step. At every commit each fork is on `forks` or
held by one active `eat` firing. No two neighbours can eat at once. No one holds one fork while waiting for
the other. Tests:
`test/dining-philosophers.test.ts` "lets philosophers who are not neighbours eat in the same step, and gives
every fork back" and "never lets two neighbours eat at once and leaves no one hungry, under any order of meals and
a crash at any commit".

One `enabledBindings` call computes the forks once for each distinct hungry philosopher.
Test: `test/dining-philosophers.test.ts` "computes the forks once for each distinct hungry philosopher in one
enabledBindings call".

## 4 Simple protocol

`src/simple-protocol.ts`. A sender sends numbered packets to a receiver over a network that can lose packets and
acknowledgements, and deliver them in any order. The paper's places and transitions keep their names.
The place `Sent` and the transition `Wait` implement the timer.

- `SendPacket` takes the packet that `NextSend` names. Completion returns `NextSend` and puts copies on `A` and `Sent`.
- The network decides the outcome of `TransmitPacket` and `TransmitAck` instead of the paper's free variable
  `success`. The `delivered` variant puts a token on `B` or `D`. The `lost` variant completes without outputs.
- `ReceivePacket` keeps a packet only when its number is `NextRec`, and puts an acknowledgement with the number
  it expects next on `C`. `ReceiveAck` sets `NextSend` to the number of the acknowledgement.
- `Wait` takes the packet from `Sent`. Its worker sleeps until the reservation time plus the delay, then returns
  `elapsed`. Completion puts the packet back on `PacketsToSend`. This implements the paper's `@+Wait` delay
  with a Durable sleep that survives a crash.

At every commit the received data matches the packets before the next expected number. The test reads these
values from `DataReceived` and `NextRec` or from the active `ReceivePacket` binding. It also counts `NextSend`
while `SendPacket` or `ReceiveAck` holds it. The test can end a timer while a message is in transit. After
recovery and completion, the receiver has all data in order and the sender has its acknowledgement.
Tests: `test/simple-protocol.test.ts` "sends a lost packet
again when the wait of its timer ends, and not before" and "the receiver gets the data once and in order, under
any losses, any order of messages and timer ends, and a crash at any commit".

A rerun of a handler after a crash can send a message twice. The protocol keeps only the packet it expects, so
it allows this.

## 5 Limits

- Tests crash storage at commit boundaries. They do not prove exclusion for remote work that outlives its process.
  A new process may repeat an external call while the old call still runs. Such resources need a lease or fence
  keyed by the instance and operation id. The same limit applies to a meal and its forks.
- Cancellation without a result leaves the firing active (see [aborts.md](../../packages/runtime/docs/aborts.md)).
  A process that never leaves holds the resource token indefinitely.
- A philosopher can starve. EWD 310 says that taking both forks at once leaves "a particular philosopher being
  starved to death by a conspiration of his two neighbours". If the two neighbours take turns, one of them always
  holds a fork the philosopher between them needs. `definitionOrder` keeps no state, so it cannot hold a
  neighbour back for a philosopher who has waited long. Test: `test/dining-philosophers.test.ts` "lets a
  philosopher starve while both neighbours take turns, because definitionOrder keeps no state".
- Every internal start spends one credit. If a step exceeds the remaining credit, none of it starts. Active
  firings can still settle. The host can raise the ceiling.
