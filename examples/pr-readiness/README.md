# PR readiness workflow

This offline workflow reviews a local Git commit, runs continuous integration (CI) checks and allows one fix attempt.
A human can approve publication when the review and checks agree on the current commit. The example runs on
`@petrus/host` and `@petrus/drivers` without GitHub.

## 1 Modular nets and proofs

Three modules share places through `use` and `fuse`:

- `nets/modules/review.pnet`: the host fires the source `git_commit` with `ok(n: Seq)` to add `n` to `(commits)`.
  At selection, `adopt` takes priority over `select` for `(current)`. Adoption can continue during review.
  `classify` updates `(review_ready)` for a current report. `withhold` skips that update for a stale one.
  Both return the reviewed sequence to `(memory)`.
- `nets/modules/ci-fix.pnet`: `start_ci` and `run_ci` run one check at a time. `discard_stale_ci` drops results
  for an older commit without spending the fix budget. A current failure spends the one available attempt on
  `diagnose_and_fix`. If the attempt fails or the budget is empty, `(needs_human)` receives the commit number.
- `nets/modules/human-gate.pnet`: `join` requires a review and passing checks for the same current, undecided
  commit (`ci == review && review == c && c > d`). The human decision on `approve_action` controls publication.
  A token on `(needs_human)` instead enables `escalate_ci` when the gate is free. `host.inbox()` shows pending
  decisions.

The checker explores internal firings, not future Git events. The proof files supply finite inputs:

- `nets/review.pnet`, `nets/ci-fix.pnet`, `nets/human-gate.pnet`: standalone closures for isolated `net-check` proofs
  and `.play` scenarios.
- `nets/readiness.pnet` composes the modules. They share the current commit, review readiness, CI status and
  escalation requests. The initial marking supplies commits 1 and 2. `plays/integration.play` adds commit 3.
- `workflow.toml` deploys `nets/workflow.pnet` with the same graph and invariants, no final marking declaration
  and an empty `(review.commits)`. Commits arrive from the local Git sensor.

```sh
pnpm net-check examples/pr-readiness/nets/review.pnet \
  examples/pr-readiness/nets/ci-fix.pnet \
  examples/pr-readiness/nets/human-gate.pnet \
  examples/pr-readiness/nets/readiness.pnet
pnpm net-play examples/pr-readiness/plays/*.play
```

The four checks cover boundedness, proper completion, dead internal transitions and conservation. The composed
net has seven conservation rules: one current commit, review, ready review, CI run, green CI status, fix budget
and decision. Each sum counts active firings as well as place tokens. For example, while `gate.join` holds
`review.current`, the place is empty but `[gate.join]` contributes one to the sum.

Tests: `test/nets-and-plays.test.ts` "all four .pnet files pass pnpm net-check cleanly under --max-states 10000 with PA301-PA304",
"workflow.pnet matches readiness.pnet topology identically, differing only in initial commits and final" and
"all isolated and integration .play files pass pnpm net-play with exit code 0".

## 2 Offline manifest and local harness

`workflow.toml` connects `git.local` to `review.git_commit` with `tokenMode = "seq"`. The sensor saves the pending
observation before delivery. Acceptance commits the source firing, receipt, commit metadata, cursor advance and
selection request together. A retry uses the original sequence, commit id and base, even if `HEAD` has moved.

In a separate commit, the scheduler reserves a step. Each internal firing gets a coordinator and a worker.
Each coordinator commits the outputs of its firing separately. Routes use the default worker. The manifest binds
six transitions to drivers:

| Transition | Driver | Role |
| --- | --- | --- |
| `review.review` | `agent` | Specialist `pr-reviewer` profile (`abortVariant = "aborted"`) |
| `ci.run_ci` | `shell` | `src/ci-cli.ts` snapshot CI in detached Git worktree (`pass` / `fail`) |
| `ci.diagnose_and_fix` | `agent` | Specialist `ci-fixer` profile (`fixed` / `gave_up`) |
| `gate.approve_action` | `human` | Approval gate (`publish` / `request_changes` / `hold`) |
| `gate.escalate_ci` | `human` | Live human escalation when `fix_budget` is exhausted (`acknowledge` / `abort_pr`) |
| `gate.publish` | `shell` | `src/publish-cli.ts` idempotent report writer (`published` / `failed`) |

- **Snapshot CI.** `src/ingress.ts` uses the instance's workflow version to find its sensor, repository and ref.
  `src/commit-lookup.ts` reads the matching metadata from SQLite at `PETRUS_DB_PATH` in read-only mode.
  `src/ci-snapshot.ts` tests the recorded commit in a detached Git worktree. A missing command or commit id fails
  the check. Test: `test/nets-and-plays.test.ts` "the Git source stores the commit with its sequence and ignores unscoped metadata".
- **Publication.** `src/publish.ts` locks the report and checks for a marker before replacing the file by rename.
  The marker includes the instance id, firing id and, when available, commit id. A retry skips an existing marker.
- **Durable review memory (`src/review-memory.ts`):** persists review findings in `ArtifactStore` under
  `review-findings:<seq>` and injects prior findings into subsequent review prompts across skipped commits.

The example command reports the initial head. With `--once`, it scripts review and human decisions: publish
on success, give up on a fix and acknowledge an escalation. It uses memory storage unless you pass `--db`.

```sh
pnpm --filter @petrus/example-pr-readiness run -- --repo /path/to/local-repo --report ./readiness-report.md --ci-cmd "node check.mjs" --once
```

Tests: `test/nets-and-plays.test.ts` "workflow.toml parses cleanly and runs offline via petrus run --once",
"publishReportIdempotently namespaces markers with instanceId and sha, skips retries, and preserves all concurrent writes",
"CI fails closed without ciCommand or sha, and tests exact commit sha from SQLite PETRUS_DB_PATH even after HEAD moves" and
"main.ts --once handles >3s CI without timing out and preserves reports across independent ephemeral runs".

## 3 Parity, crash recovery, and concurrency checks

`test/helpers.ts` pages through committed net revisions. `frameFromSnapshot` reads each revision independently.
The tests check all seven sums on each frame and compare the last marking with the live snapshot.

- As in `examples/pr-review`, a later review receives prior findings even when the net skips a commit.
  Tests: `test/readiness.test.ts` "skip-b and arrival-first parity: commits 2 and 3 arrive during commit 1 review, skipping 2 and carrying findings from 1 into review 3" and
  "selection-first and withhold parity: commit 2 selected before commit 3 arrives, then withheld while commit 3 carries memory 2".
- The tests cover stale CI results, a fix in a local repository, concurrent publication and escalation.
  Choosing `abort_pr` permanently stops the human gate.
  Tests: `test/readiness.test.ts` "stale CI failure is discarded cleanly without contaminating Current or consuming fix_budget",
  "end-to-end local Git repo: CI fail consumes fix_budget, ci-fixer commits fix, CI passes, human publishes once with instance-scoped petrus-op marker",
  "two independent workflow instances publish to the same report file without colliding on operationId",
  "CI failure exhausting fix_budget surfaces a live human escalation op in host.inbox() and settles cleanly" and
  "choosing abort_pr on CI escalation permanently halts the human gate so later commits never trigger approval or publish".
- If cancellation wins, a late `petrus_settle` returns `{ accepted: false, status: "closed" }`.
  Test: `test/readiness.test.ts` "abort vs petrus_settle race returns { accepted: false, status: 'closed' } with clean marking and matching replay".
- The `SIGKILL` tests reopen SQLite after source acceptance before scheduling, after agent dispatch before a
  checkpoint, during review or approval, and before or after the report write. They check for missing tasks,
  duplicate conversations and duplicate publication.
  Tests: `test/crash-recovery.test.ts` "1. real SIGKILL at allocation boundary reopens SQLite with zero missing_task, single spawn, and matching replay",
  "2. real SIGKILL post-dispatch / pre-checkpoint proves lookup-first deduplication on a NON-idempotent AgentPort",
  "3. real SIGKILL during sleeping (review.review and gate.approve_action) recovers SQLite lock with zero missing_task and single spawn",
  "4. real SIGKILL post-decide (before report write) completes publish on reopen without re-asking human" and
  "5. real SIGKILL after external report write (before Durable commit) retries idempotently with zero duplicate publication".

## 4 Limits

- `Seq = 0 | 1 | 2 | 3` permits three numbered observations per instance. The source rejects sequence 4.
  `SensorCursorsDoc` holds the full commit ids. The proofs cover the stated initial markings, not arbitrary arrivals.
- The manifest allows 500 internal starts, including routes. The Git source spends no credit.
