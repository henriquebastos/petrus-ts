# 1 PR review demo

The demo adopts new commits while a review runs. It finishes that review, then selects the latest adopted commit.
The scripted recordings need no credentials. You can also ask Claude Opus 5.5 to review the samples or run
`petrus review` on a GitHub pull request.

## 1a Run and inspect

```sh
pnpm --filter @petrus/example-classics build
pnpm --filter @petrus/example-classics serve --port 5300 --strictPort
```

The existing viewer hosts three PR recordings in its example selector:

- **PR review: skip B.** B and C are adopted while A runs. Reports contain A and C.
- **PR review: C arrives first.** C arrives at A's wake time but before A settles. Reports contain A and C.
- **PR review: B selected first.** Select reserves B before C arrives. Reports contain A, B, and C.

Inspect Current, Memory, Reports and active Review firings. Sequence 1 is A, 2 is B, and 3 is C.
Each frame shows one committed net revision. The clock uses logical ticks.

To write only the recordings, pass an output directory:

```sh
pnpm --filter @petrus/example-pr-review record /tmp/pr-review-recordings
```

`src/snapshots.ts` contains three immutable code snapshots. A permits cross-tenant access through an OR condition.
B changes a comment. C requires both conditions. Content digests stand in for commit ids. The scripted reviewer returns a finding for A and B, and no findings for C.

## 1b The authored net

`src/net.ts` defines five places and four transitions. Only the host fires the source, Arrive.

| Transition | Consumes | Produces | Guard |
| --- | --- | --- | --- |
| Arrive | None | Commits(n) | true |
| Adopt | Commits(n), Current(c) | Current(n) | n.seq = c.seq + 1 |
| Select | Current(c), Memory(m) | Current(c), Work({c,m}) | c.seq > m.reviewedSeq |
| Review | Work(w) | Memory, Reports | true |

Arrive adds `{seq, sha}` without taking Current. In a later commit the scheduler reserves inputs. Adopt has
priority over Select when both need Current. Reserving Select fixes the review choice. Its completion returns
Current and puts the selected revision and Memory (`{reviewedSeq, findings}`) on Work. Review leaves Current
free for adoption. Its completion returns updated Memory and a report for the selected commit.

Test: `test/review.test.ts` "records %s with the selected snapshots and replayed tokens"
covers skip-b, arrival-first, and selection-first.

## 1c Native execution and checks

`src/run.ts` uses the default worker for Adopt and Select. Review sleeps for ten ticks before it calls the reviewer.
Each internal firing has its own coordinator and completion commit. Arrive starts and completes in the host's
transaction without a worker. `src/record.ts` controls arrivals and the clock.
`src/demo-storage.ts` exports the authored graph and frames from temporary SQLite storage. Each frame needs only
its own revision. Export rejects unfinished work or a final marking that differs from the committed one.

- Adoption continues while memory is held, and the next selected revision receives prior findings.
  Test: `test/review.test.ts` "holds review memory while adoption continues and carries findings across skipped revisions".
- The demo uses the sequence as a delivery key. Repeats add nothing. A different commit under that key fails.
  Test: `test/review.test.ts` "reviews one revision once and treats repeated admission as the same fact".
- An uncaught review error leaves its binding held without a report. Adoption continues, but another review cannot start.
  Test: `test/review.test.ts` "a review fault retains memory without stopping adoption or inventing a report".

## 1d Live Opus review

Set `ANTHROPIC_API_KEY` in the host environment, then supply an output file:

```sh
pnpm --filter @petrus/example-pr-review live /tmp/pr-opus.json
```

`src/live.ts` records the A-to-C scenario with `src/opus.ts` as the reviewer. Each model request receives the selected
immutable snapshot and previous findings. The prompt specifies the access rule: only administrators in the same
tenant may read a document. pi-schema validates the JSON findings before the native task returns its result.

The model makes two paid requests, with 4,096 output tokens, a 120-second timeout and no retries. Errors, incomplete output, and invalid findings leave memory held.
B and C arrive during A's sleep, before its model call.

Test: `test/opus.test.ts` "Opus reviews selected snapshots with prior findings and settles validated reports".

## 1e Review a pull request: `petrus review`

```sh
pnpm --filter @petrus/example-pr-review petrus review https://github.com/OWNER/REPO/pull/N [--publish] [--state DIR]
```

One foreground process monitors one pull request. It needs `gh` signed in and `ANTHROPIC_API_KEY` set, and never
prints either. Every GitHub call is `gh api` as the signed-in user (`src/github.ts`).

- **Polling.** Every `--interval` seconds (default 60), `src/host.ts` compares the head with its stored cursor.
  A changed head fires Arrive with `{seq, sha, base}` and advances the cursor in the same commit.
  Polling stops on closure, then the host waits for idle. A task fault stops the process with exit code 1.
  Tests: `test/host.test.ts` "observations follow the head: a return to an earlier commit is a new observation"
  and "concurrent polls of one head commit a single observation".
- **Review.** The task reads the three-dot compare of the base and the selected commit, an immutable diff, and sends
  it and the previous findings to Claude Opus 5.5 (`src/pull-reviewer.ts`). A finding is a `line` finding with a
  path, a line range and an exact suggestion, or a `design` finding. A line range outside one diff hunk becomes a design
  finding that names its location, because GitHub rejects a whole review for one such comment.
  Test: `test/publication.test.ts` "settled findings keep the commit that first reported them and turn anchors outside the diff into design findings".
- **Storage.** Durable JSONL with `fsync` in `--state`, default `.petrus/OWNER/REPO/N`.

### Publication contract

`src/host-net.ts` adds three transitions. Classify and Withhold each take a report
and reserve Current. Classify moves a fresh report (`r.seq = c.seq`) to Outbox. Withhold moves a stale report to
Withheld and posts nothing. Its findings already reached Memory, and the next review rechecks them.
This reservation is the publication cutoff.
Tests: `test/host.test.ts` "a report superseded before classification is withheld, and the next review rechecks its findings",
"a head adopted after classification does not withdraw the classified review".

Publish takes an Outbox report and Mode, so reviews post one at a time. It posts one `COMMENT` review with `commit_id`
set to the reviewed commit (`src/publication.ts`):

- Each line finding is a comment on its lines, with a `suggestion` block when it has a replacement.
- The body lists design findings, counts findings first reported at earlier commits, and names the `gh` user.
  A review with no findings says so.
- The body ends with the marker `<!-- petrus-review seq=S sha=SHA -->`. Before it posts, the task looks for a review by
  the same user with that marker. A crash after GitHub stored a review therefore finds it and does not post again.

Tests: `test/host.test.ts` "a fresh report posts one COMMENT review on its commit, with suggestions inline and design findings in the body",
"a restart after GitHub stored a review but the response was lost finds the review instead of posting again".

Without `--publish`, Publish prints the review and calls no review endpoint. Initialization sets Mode and
records that choice in the cursor. Reopen requires the same option.
Test: `test/host.test.ts` "a dry run reads no reviews and writes nothing, and its state directory refuses --publish".

On a transient GitHub failure (no response, 429, 5xx, a secondary rate limit), the task waits 60 s, then 120 s.
The model request allows two SDK retries. A review fault holds its binding. The net still permits adoption,
but the command stops polling.
Test: `test/host.test.ts` "a failed review holds memory and publishes nothing, while new heads are still adopted".
The host has no resolve command: after a fault, continue in a new state directory.

### Test pull requests

`pnpm --filter @petrus/example-pr-review test-pr open` opens a pull request in this repository with revision A of
the fixed sample in `src/test-pr.ts`. It writes through the GitHub API, not a local checkout.
`test-pr push <URL> B` (or `C`) adds a revision, and `test-pr close <URL>` closes the pull request and deletes its
branch. Both refuse branches without the `petrus-review-test/` prefix.
Test: `test/test-pr.test.ts` "a test pull request starts at revision A on the default branch, takes B and C on top, and closes with its branch".

To see a withheld review, push B during A's review. B must win adoption before Classify reserves Current.

## 1f Limits

One fresh instance represents one PR. Ordered observations use consecutive admission numbers, not Git ancestry.
The demo permits 1,000 internal starts and the host 10,000. Arrive costs no credit. Only one process may use
a state directory at a time.
