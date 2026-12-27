# Faults and operator resolution

Use `instance.inspect(context)` to read the net snapshot and scheduler status together. Check
`state.activeFirings` even if the scheduler is idle. A scheduling fault can leave work waiting with no active
firings. A worker or coordinator fault can leave one firing active while other firings finish normally.

A task or document commit for the inspected conversation forces another read. A commit for another
conversation does not. The observer detaches even if inspection fails.

Tests: `test/consistent-read.test.ts`
"inspection retries a mixed commit if its task or document belongs to the instance",
"a task-only commit in the inspected conversation invalidates the read" and
"inspection detaches the commit observer on success and on failure".

## Distinguish rejection from a later fault

An invalid source event rejects the delivery. In contrast, a downstream guard can throw while the runtime
inspects the new marking after a valid source firing. The delivery still commits. `state.enabled` records
`{ kind: "error", message }`, not an empty list. If selection also fails, repair selection rather than delivering
those events again.

Tests: `test/scheduling.test.ts` "rolls back an entire atomic source batch and host cursor when a later event fails",
"validates runtime options: rejects source executions, missing handler executions, and records enabled errors".

## Recover selection

The scheduler task ID stays in `schedulerDoc` until normal retirement or explicit replacement. New arrivals
can commit while the task is faulted. They do not restart a broken policy.
Each selection request reads the referenced task before any table write. On reopen, the host checks active
instances after loading the registry and before resuming work. A broken instance does not block startup.

Test: `packages/host/test/inbox-consistency.test.ts`
"reopen and admission read a missing scheduler before returning and keep it for fenced retry".

| Status | Meaning | Action |
| --- | --- | --- |
| `idle` | No outstanding selection request | Check for active firings separately. |
| `paused` | The selected step exceeded the start budget. | Inspect `budget` and raise the ceiling if appropriate. |
| `scheduled` | The current task is live. | Let the Harness run it. |
| `blocked` | Durable cannot run the registered task with the current definitions. | Restore the compatible extension and resume the Harness. |
| `faulted` | The referenced task is missing, mismatched or ended unexpectedly, or it is `completing`. | Inspect `reason` and repair the cause before retrying. |

For a failed selection, call `retryScheduling(expectedTaskId, context)` with the ID from the fault report.
The transaction checks that the reference still matches. It refuses to replace a matching live scheduler,
including a blocked or `completing` task. A missing, foreign or terminal task reference can be replaced.
The new scheduler has a new generation and reads the current marking. The old task cannot make a stale reservation.

The managed host reports scheduling faults in its inbox and blocks archival. A [budget pause](spec.md)
is not a task fault. Use `raiseStartLimit` rather than `retryScheduling` to grant credit.

Tests: `test/scheduling.test.ts`
"surfaces a throwing policy as a recoverable scheduling fault, keeps concurrent arrivals, and resumes after fenced retry",
"detects registry-blocked scheduling tasks after reopen and resumes once the extension loads",
"rejects executing a scheduler task whose generation no longer matches schedulerDoc".
`packages/host/test/delivery-and-revisions.test.ts`
"surfaces scheduler faults in inbox, blocks archival, and requires expectedTaskId on retryScheduling".

## Resolve a firing

An uncaught worker error leaves no result. A malformed result or throwing output expression faults settlement.
In both cases, the active firing retains its binding and consumed inputs. The runtime does not rerun the worker
or publish partial outputs.

1. Identify the active firing in the correct conversation. Check the task outcomes and any external effects.
2. Repair the cause of the failure. Wait for the coordinator and, if launched, the worker to become `terminal`.
3. Call `resolve(firingId, { variant, value }, context)` with a declared result. Reuse a valid stored result
   if only the output expression failed.

Resolution checks the coordinator, launch receipt and worker identity. An initialized empty receipt permits
resolution without a worker after cancellation before launch. A missing receipt or inconsistent worker does not.

Success returns a `CompletedFiring`. The transaction publishes only that result's outputs, removes the active
firing and requests selection. It does not change either task's outcome. A second resolution rejects the stale ID,
even with an identical result. After a lost acknowledgment, check the active set and the committed revision history.

Tests: `test/coordination.test.ts`
"refuses resolve while coordinator/worker are live and accepts valid resolve once both are terminal",
"refuses resolution when the worker names another owner",
"refuses resolution when the launch receipt is missing",
"refuses resolution after the worker ends but before the coordinator settles",
"faults coordinator when worker returns a malformed result envelope and leaves firing resolvable".
`test/scheduling.test.ts`
"holds resources through owned children, isolates settlement faults, and resolves stored receipts without rerunning work".

## Preserve stored state

`BrokenNetInstance` indicates inconsistent state, such as a mismatched graph, invalid marking or missing active firing.
A missing scheduler **document** on an initialized instance is not a missing scheduler **task**. Task retry cannot
rebuild the document. Do not reinitialize a managed instance to work around lost records. That risks reusing
firing IDs or resetting the budget.

Preserve the net and scheduler documents, launch receipts and task records when repairing storage. If a repair
changes the stored marking, clear `stamp` in the same transaction to invalidate the cached index.
Use fresh storage for a different execution model.

Historical revisions require dense token arrays and plain JSON objects. A missing budget is valid only before initialization.

Tests: `test/net-instance-record.test.ts` "historical revisions reject sparse token lists and non-JSON records" and
"a parsed revision cannot replace a missing initialized budget with fresh credit".
`test/scheduler-recovery.test.ts` "a scheduler without its net prevents reinitialization and faults before selection".

Tests: `test/recovery.test.ts` "faults the coordinator instead of retrying forever when stored net name mismatches",
"faults the coordinator when stored marking contains an unknown place",
"faults the coordinator when active firing record was removed".
`packages/host/test/inbox-consistency.test.ts`
"clearing a live scheduler ID without retirement cannot turn queued work into an idle instance".
`packages/host/test/operator-inbox.test.ts`
"losing both runtime documents preserves receipts but cannot reset the budget or the firing counter".
