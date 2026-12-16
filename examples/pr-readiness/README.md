# PR readiness workflow

Offline dogfooding workflow combining pull-request review, local CI monitoring, bounded auto-fix, and a human approval
gate. Three small `.pnet` modules compose through `use` and `fuse` into one formally checked, durable workflow running
on `@petrus/host` and `@petrus/drivers` with zero GitHub or network dependency.

## 1 Modular nets and proofs

Three open modules live under `nets/modules/`, each owning only its internal places and structural `PA304` invariants:

- `nets/modules/review.pnet`: `adopt` precedes `select` in definition order so new commits take priority over
  selection. `handler [review]` (`agent`, profile `pr-reviewer`) holds review memory while adoption continues, and
  `classify` / `withhold` discard superseded reviews before publishing to the `(review_ready)` port.
- `nets/modules/ci-fix.pnet`: `start_ci` and `handler [run_ci]` (`shell`) run one local check at a time.
  `discard_stale_ci` drops results whose commit is no longer current without spending `(fix_budget)`. A current failure
  with budget spends 1 unit and dispatches `handler [diagnose_and_fix]` (`agent`, profile `ci-fixer`); a failure with
  zero budget or fixer give-up emits to `(needs_human)`.
- `nets/modules/human-gate.pnet`: deterministic join (`ci == review && review == c && c > d`) pairs a fresh review
  and green CI of the same current commit, parks on `handler [approve_action]` (`human`: `publish`, `request_changes`,
  or `hold`), and dispatches `handler [publish]` (`shell`) on approval. Escalations on `(needs_human)` fire
  `handler [escalate_ci]` (`human`: `acknowledge` or `abort_pr`), surfacing a live human decision in `host.inbox()`.

Four closed `.pnet` files verify the three modules individually and composed together:

- `nets/review.pnet`, `nets/ci-fix.pnet`, `nets/human-gate.pnet`: standalone closures for isolated `net-check` proofs
  and `.play` scenarios.
- `nets/readiness.pnet`: composes the three modules with `use` and `fuse` (`review.current = ci.current`,
  `review.current = gate.current`, `review.review_ready = gate.review_ready`, `ci.ci_green = gate.ci_green`,
  `ci.needs_human = gate.needs_human`) over a minimal finite colour domain (`Seq = 0 | 1 | 2 | 3`) so state-space
  proofs finish well below `--max-states 10000`.
- `nets/workflow.pnet`: identical topology to `nets/readiness.pnet` with empty `(review.commits)`, deployed by
  `workflow.toml` so commits arrive dynamically from the local Git sensor.

```sh
pnpm net-check examples/pr-readiness/nets/review.pnet \
  examples/pr-readiness/nets/ci-fix.pnet \
  examples/pr-readiness/nets/human-gate.pnet \
  examples/pr-readiness/nets/readiness.pnet
pnpm net-play examples/pr-readiness/plays/*.play
```

All four nets pass `PA301` (bounded), `PA302` (exact proper completion), `PA303` (zero dead transitions), and `PA304`
(structural conservation of `review.one current`, `review.one review at a time`, `ci.one ci run`, `ci.one fix budget`,
and `gate.one decision at a time`) with zero warnings.

Tests: `test/nets-and-plays.test.ts` "all four .pnet files pass pnpm net-check cleanly under --max-states 10000 with PA301-PA304",
"workflow.pnet matches readiness.pnet topology identically, differing only in initial commits and final" and
"all isolated and integration .play files pass pnpm net-play with exit code 0".

## 2 Offline manifest and local harness

`workflow.toml` binds every handler transition declaratively using standard `@petrus/host` `git.local`
(`tokenMode = "seq"`) and real executable Node commands so it runs out of the box on both `petrus run` and the
Antigravity sidecar:

| Transition | Driver | Role |
| --- | --- | --- |
| `review.review` | `agent` | Specialist `pr-reviewer` profile (`abortVariant = "aborted"`) |
| `ci.run_ci` | `shell` | `src/ci-cli.ts` snapshot CI in detached Git worktree (`pass` / `fail`) |
| `ci.diagnose_and_fix` | `agent` | Specialist `ci-fixer` profile (`fixed` / `gave_up`) |
| `gate.approve_action` | `human` | Approval gate (`publish` / `request_changes` / `hold`) |
| `gate.escalate_ci` | `human` | Live human escalation when `fix_budget` is exhausted (`acknowledge` / `abort_pr`) |
| `gate.publish` | `shell` | `src/publish-cli.ts` idempotent report writer (`published` / `failed`) |

- **Snapshot CI (`src/ci-snapshot.ts`, `src/commit-lookup.ts`):** fails closed when no CI command or commit `sha`
  is available (never approves untested code or runs against the live working tree), resolves `commit-meta:<seq>`
  from `PETRUS_DB_PATH` in read-only SQLite, and executes inside an isolated detached Git worktree for that exact `sha`.
- **Instance- and commit-scoped idempotent publish (`src/publish.ts`):** writes each approved report under an atomic
  directory lock (`reportPath.lock`) and temp-file rename with `<!-- petrus-op=<instanceId>:<opId>:<sha> -->`.
  Independent runs and concurrent publishers never collide or lose entries, while crash retries find the marker and
  skip duplicate writes.
- **Durable review memory (`src/review-memory.ts`):** persists review findings in `ArtifactStore` under
  `review-findings:<seq>` and injects prior findings into subsequent review prompts across skipped commits.

Run against a local Git repository offline:

```sh
pnpm --filter @petrus/example-pr-readiness run -- --repo /path/to/local-repo --report ./readiness-report.md --ci-cmd "node check.mjs" --once
```

Tests: `test/nets-and-plays.test.ts` "workflow.toml parses cleanly and runs offline via petrus run --once",
"publishReportIdempotently namespaces markers with instanceId and sha, skips retries, and preserves all concurrent writes",
"CI fails closed without ciCommand or sha, and tests exact commit sha from SQLite PETRUS_DB_PATH even after HEAD moves" and
"main.ts --once handles >3s CI without timing out and preserves reports across independent ephemeral runs".

## 3 Parity, crash recovery, and concurrency checks

Every workflow test replays `state.log` through `@petrus/runtime-replay`, verifying exact final marking equality and
all structural conservation invariants at every committed frame.

- Full `examples/pr-review` parity (`skip-b`, `arrival-first`, `selection-first`, `withhold`) with finding continuity
  from review 1 into review 3 across skipped commit 2.
  Tests: `test/readiness.test.ts` "skip-b and arrival-first parity: commits 2 and 3 arrive during commit 1 review, skipping 2 and carrying findings from 1 into review 3" and
  "selection-first and withhold parity: commit 2 selected before commit 3 arrives, then withheld while commit 3 carries memory 2".
- Stale CI discard, real local Git auto-fix to publication, multi-instance publication isolation, live inbox
  escalation on `fix_budget` exhaustion, and permanent PR halt on `abort_pr`.
  Tests: `test/readiness.test.ts` "stale CI failure is discarded cleanly without contaminating Current or consuming fix_budget",
  "end-to-end local Git repo: CI fail consumes fix_budget, ci-fixer commits fix, CI passes, human publishes once with instance-scoped petrus-op marker",
  "two independent workflow instances publish to the same report file without colliding on operationId",
  "CI failure exhausting fix_budget surfaces a live human escalation op in host.inbox() and settles cleanly" and
  "choosing abort_pr on CI escalation permanently halts the human gate so later commits never trigger approval or publish".
- Abort vs. `petrus_settle` race returns `{ accepted: false, status: "closed" }` and leaves a clean marking.
  Test: `test/readiness.test.ts` "abort vs petrus_settle race returns { accepted: false, status: 'closed' } with clean marking and matching replay".
- Real OS `SIGKILL` recovery across all five boundaries (allocation, post-dispatch/pre-checkpoint on a strictly
  non-idempotent file-backed `AgentPort`, sleeping on `review.review` and `gate.approve_action`, post-decide, and
  post-external-publish) with zero duplicate conversations, zero `missing_task`, zero duplicate publication, and
  matching `runtime-replay`.
  Tests: `test/crash-recovery.test.ts` "1. real SIGKILL at allocation boundary reopens SQLite with zero missing_task, single spawn, and matching replay",
  "2. real SIGKILL post-dispatch / pre-checkpoint proves lookup-first deduplication on a NON-idempotent AgentPort",
  "3. real SIGKILL during sleeping (review.review and gate.approve_action) recovers SQLite lock with zero missing_task and single spawn",
  "4. real SIGKILL post-decide (before report write) completes publish on reopen without re-asking human" and
  "5. real SIGKILL after external report write (before Durable commit) retries idempotently with zero duplicate publication".

## 4 Limits

- Finite `Seq = 0 | 1 | 2 | 3` bounds each instance to three commits so `net-check` proves every property inside 10,000
  states; full 40-character Git SHAs live in `SensorCursorsDoc` and review findings live in `ArtifactStore`.
- Execution is strictly offline (`git.local`, `src/ci-cli.ts`, `src/publish-cli.ts`). Connecting GitHub requires
  swapping only the ingress and publish bindings while keeping the `.pnet` modules unchanged.
