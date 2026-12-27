# Order process

`src/order-process.ts` is an order process as a workflow net, after W. M. P. van der Aalst, "The Application of
Petri Nets to Workflow Management" (Journal of Circuits, Systems and Computers 8(1), 1998). Each order is a case:
its tokens carry the order's id, which must name one case only. The net shows a parallel split and join over
handlers, a choice made by handler results, one end place, and cancellation by the host.

## 1 The net

- `Split` takes one order from `Received`. Its completion puts one token on `ToCheck` and one on `ToCharge`.
  A later step can reserve both sides together. Each side completes in a separate commit.
- `CheckStock` and `Charge` are handler transitions over the shop. Their variants are `reserved` or `missing`, and
  `charged` or `declined`. Each also declares `aborted`. Every variant puts the side's outcome on `Stocked` or
  `Billed`: `[order, true]` for a success, `[order, false]` for a refusal or an abort.
- `Ship` is the join: it takes both outcomes of one order when both are true, and puts `[order, "shipped"]` on
  `Done`.
  Both `Ship` and `Undo` declare join keys by order id, so enabling pairs only outcomes of the same order.
- `Undo` takes both outcomes when either is false. It asks the shop to release any reservation and refund any
  payment. Its completion puts `[order, "cancelled"]` on `Done`.

`Split` and `Ship` use the default worker. They follow the same reservation and completion rules as the shop
operations. With three start credits, `Split`, `CheckStock` and `Charge` can finish but `Ship` cannot start.
Raising the ceiling to four requests another selection.
Test: `test/order-process.test.ts` "Ship waits for another start credit after Split and both sides complete".

The host requests [cancellation](../../../packages/runtime/docs/aborts.md) of active shop operations.
If cancellation wins, a running worker returns `aborted`. The shop might already have taken the payment.
For this reason `Undo` covers both sides regardless of their results. The shop uses the order id to avoid
repeating a refund or release.

## 2 What the tests show

Van der Aalst's Definition 7 requires three properties for a sound workflow net. Every reachable state must
allow completion. Completion must leave no other token. No transition may be dead. The tests check that each
order reaches `Done` and leaves no other token in the generated runs. They do not prove soundness.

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

The fake shop waits once before its work and once before its reply. The second wait lets a test cancel an
operation after the shop has acted.

## 3 Limits

- A marked cancellation does not replace success already chosen by a native task. The order can still ship when both sides succeeded.
- Cancellation before launch creates no worker. The firing stays active without a result. After the coordinator
  ends, the host can supply `aborted` for that side. Test: `test/order-process.test.ts`
  "pre-launch cancellation holds the side tokens without a result until the operator resolves it".
- The shop's work stops at a crash in these tests, because Durable aborts each run's signal when its process
  closes. A real remote call can finish after its process died, and so after the next process's `Undo`. Then a
  cancelled order keeps a reservation or a payment. A fence keyed by the order prevents this, as for the resources
  in section 5 of [README.md](../README.md). No test covers this case.
- A crash can interrupt a worker after the shop acts. The shop must tolerate a repeated `Undo`.

## 4 Declarative handlers on `@petrus/drivers`

`nets/order-handlers.pnet` extends the record-token workflow in `nets/order.pnet`. The same graph serves
analysis, simulation and execution. `auto_approve` sends orders of 100 or less to `cooling`. `send_to_review`
sends larger orders to `in_review`. Both use the default worker. `src/order-handlers.ts` binds the four
`handler [...]` declarations through `@petrus/drivers`:

- `triage` (`agent` driver via `scriptedAgentPort`, profile `order-triage`): routes large orders (`o.amount > 100`)
  to `cooling` (`ok`) or `needs_human` (`escalate`).
- `human_review` (`human` driver): publishes typed options in `PendingOpsDoc` and settles via `deliverHumanDecision`
  (`approve` or `reject`), or auto-escalates to `reject` when its deadline expires.
- `cool_down` (`delay` driver): sleeps natively until `clock.now() + coolDownMs` (`elapsed`) without writing
  `PendingOpsDoc`.
- `ship` (`shell` driver with injected `ShellRunner`): ships approved orders (`ok`) or rejects failed ones (`fail`),
  archiving full output in `ArtifactDoc`.

The tests check the two orders in the initial marking:

- `net-check` proves boundedness, proper completion and the absence of dead transitions. It also proves that
  the number of order tokens plus active firings stays at two. Without the `invariant` line, the checker suggests
  a sum with all six firing counts, including `[auto_approve]` and `[send_to_review]`.
  `pnpm net-play examples/classics/nets/order-handlers.play` runs both orders through shipping.
  Test: `test/order-handlers.test.ts` "proves nets/order-handlers.pnet (PA301-PA305) and plays nets/order-handlers.play".
- The process reopens during `agent`, `human` and `delay` sleeps. The test checks pending operations and shell
  artifacts. It builds a frame from each committed snapshot with `@petrus/runtime-replay`. Each order id must
  occur once, with the right amount or total, on a place or in an active binding. The last frame must match the
  committed marking.
  Test: `test/order-handlers.test.ts`
  "runs order-handlers durably across process reopens with PendingOpsDoc, all four drivers, artifacts, and matching replay".
- After a storage failure the driver checks for an existing agent conversation before starting a new one. Test: `test/order-handlers.test.ts`
  "recovers across storage crashes without duplicate agent spawns and matches runtime-replay".
- Human review deadline expiry auto-escalates to `reject`, rejects late decisions as `closed`, and preserves >64 KiB
  shell output in `ArtifactDoc` while keeping net tokens finite. Test: `test/order-handlers.test.ts`
  "escalates human review on deadline expiry, rejects late decisions as closed, and archives truncated shell output".
