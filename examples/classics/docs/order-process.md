# Order process

`src/order-process.ts` is an order process as a workflow net, after W. M. P. van der Aalst, "The Application of
Petri Nets to Workflow Management" (Journal of Circuits, Systems and Computers 8(1), 1998). Each order is a case:
its tokens carry the order's id, which must name one case only. The net shows a parallel split and join over
handlers, a choice made by handler results, one end place, and cancellation by the host.

## 1 The net

- `Split` takes an order from `Received` and starts both sides at once: a token on `ToCheck` and one on `ToCharge`.
- `CheckStock` and `Charge` are handler transitions over the shop. Their variants are `reserved` or `missing`, and
  `charged` or `declined`. Each also declares `aborted`. Every variant puts the side's outcome on `Stocked` or
  `Billed`: `[order, true]` for a success, `[order, false]` for a refusal or an abort.
- `Ship` is the join: it takes both outcomes of one order when both are true, and puts `[order, "shipped"]` on
  `Done`.
  Both `Ship` and `Undo` declare join keys by order id, so enabling pairs only outcomes of the same order.
- `Undo` is a handler transition that takes both outcomes of one order when one of them is false. Its handler asks
  the shop to release the reservation and refund the payment, those that were made. Then `[order, "cancelled"]`
  goes on `Done`.

The host requests cancellation by aborting operations in flight (see
[aborts.md](../../../packages/runtime/docs/aborts.md)). Native side tasks return an explicit `aborted` result when cancellation wins.
An abort can land after the shop did the work and before its task chose completion. The reservation or payment can exist despite that result. So `Undo`
asks the shop to undo both sides of the order, whatever their variants said, and the shop's undo is keyed by the
order, so a second run does nothing more.

## 2 What the tests show

Van der Aalst's Definition 7 calls a workflow net sound when, from every state that the start can reach, the end
can be reached; when the end is reached no other token is left; and no transition is dead. On the runs that they
draw, the tests check for each order that it reaches `Done` and leaves no other token. That is short of the first
two conditions, and the tests do not prove soundness.

- An order that the shop can serve ships, and one whose payment the shop declines is cancelled and undone. Test:
  `test/order-process.test.ts` "ships an order that the shop can serve, and cancels and undoes one whose payment it
  declines".
- An abort that lands after the shop did the work of one side, and before its reply counted, still undoes that
  work. Test: `test/order-process.test.ts` "an abort that lands after the shop did the work of one side, before its
  reply, still undoes that work".
- Under any refusals, any order of the shop's work and replies, cancels at times the scheduler chooses, and a
  crash at any commit: at every commit each order is at most once on `Done`. At the end each order is there once
  and no other place holds a token. A shipped order holds its reservation and its payment, and a cancelled one
  holds neither. A refused order is cancelled, and an order that nobody stopped is shipped. Test:
  `test/order-process.test.ts` "each order ends once and the shop agrees, under any refusals, any order of work,
  cancels at any time, and a crash at any commit".

The fake shop waits once before its work and once before its reply, so an abort can land after the work was done.
An `Undo` that trusts the variants, and undoes nothing when both sides report a failure, fails both tests; this was
checked by hand, with no planted defect kept.

## 3 Limits

- A marked cancellation does not replace success already chosen by a native task. The order can still ship when both sides succeeded.
- `Split` and `Ship` also execute asynchronously. Pre-launch cancellation creates no worker and retains the binding.
  The tests explicitly resolve terminal operations without results. A host must choose that recovery result rather than assume automatic compensation.
- The shop's work stops at a crash in these tests, because Durable aborts each run's signal when its process
  closes. A real remote call can finish after its process died, and so after the next process's `Undo`. Then a
  cancelled order keeps a reservation or a payment. A fence keyed by the order prevents this, as for the resources
  in section 5 of [README.md](../README.md). No test covers this case.
- The shop's undo must be safe to repeat, as each handler runs at least once.

## 4 Declarative handlers on `@petrus/drivers`

`nets/order-handlers.pnet` and `src/order-handlers.ts` extend the record-token order workflow (`nets/order.pnet`)
with declarative `handler [...]` transitions bound through `@petrus/drivers` (`bindLoweredNet` and
`createDefaultDriverRegistry`) onto `@petrus/runtime`:

- `triage` (`agent` driver via `scriptedAgentPort`, profile `order-triage`): routes large orders (`o.amount > 100`)
  to `cooling` (`ok`) or `needs_human` (`escalate`).
- `human_review` (`human` driver): publishes typed options in `PendingOpsDoc` and settles via `deliverHumanDecision`
  (`approve` or `reject`), or auto-escalates to `reject` when its deadline expires.
- `cool_down` (`delay` driver): sleeps natively until `clock.now() + coolDownMs` (`elapsed`) without writing
  `PendingOpsDoc`.
- `ship` (`shell` driver with injected `ShellRunner`): ships approved orders (`ok`) or rejects failed ones (`fail`),
  archiving full output in `ArtifactDoc`.

What the Passo 0 tests prove:

- `net-check` emits PA301–PA304 on `nets/order-handlers.pnet` (boundedness, proper completion, zero dead transitions,
  and structural token-count conservation across all authored places and `[handler]` activations, with zero undeclared
  minimal P-semiflows), emits PA305 semiflow discovery naming all four `[handler]` counters when the declared
  `invariant` line is removed, and `net-play` replays `nets/order-handlers.play`.
  Test: `test/order-handlers.test.ts` "proves nets/order-handlers.pnet (PA301-PA305) and plays nets/order-handlers.play".
- Durable execution survives process reopens while sleeping on `agent`, `human`, and `delay`, keeps `PendingOpsDoc`
  accurate with zero ghost ops after settlement, stores shell output in `ArtifactDoc`, matches `@petrus/runtime-replay`,
  and checks per-order identity conservation (each order id once with its amount or total across all places) at every
  replayed step (strengthening the `.pnet` P-invariant's token-count proof).
  Test: `test/order-handlers.test.ts`
  "runs order-handlers durably across process reopens with PendingOpsDoc, all four drivers, artifacts, and matching replay".
- Crashes at storage commit boundaries recover without duplicate agent spawns (lookup-first deduplication) and replay
  cleanly. Test: `test/order-handlers.test.ts`
  "recovers across storage crashes without duplicate agent spawns and matches runtime-replay".
- Human review deadline expiry auto-escalates to `reject`, rejects late decisions as `closed`, and preserves >64 KiB
  shell output in `ArtifactDoc` while keeping net tokens finite. Test: `test/order-handlers.test.ts`
  "escalates human review on deadline expiry, rejects late decisions as closed, and archives truncated shell output".
