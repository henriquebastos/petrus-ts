# Petrus in Pi Roam

A person and an agent use a net to coordinate work beside chat. The session's Pi Durable harness owns execution.
The pane has no engine. Install the packed plugin, which uses the host's Durable and React identities.
See `packages/pi-roam/test/packed.test.mts`, “releases retired packed facets on a real page, server and worker”.

## Capture and admission

A bundle contains the entry net, relative modules, plays, bindings and optional proof scenario and start limit.
Resolve imports only from captured text. Validate with pi-schema. Check and play never submit work.
Only define saves a version. Use one binding per consuming handler, none on ordinary routes or sources.

- `packages/pi-roam/test/analysis.test.ts`, “checks qualified typed arrivals and fused places using only captured files”
  and “checks the captured graph and plays without running handler bindings”.
- `packages/pi-roam/test/manifest.test.ts`, “captures nested binding data and requires a binding for exactly each consuming handler”.

Reject errors and failed plays. Require acknowledgment of inconclusive checks. For nets with sources, report the
no-arrival search separately. Only its deadlocks and dead transitions are advisory. Require a finite scenario
that adds initial tokens and optionally specifies final places. Require a passing play with an explicit source
occurrence on the deployed marking. Neither check proves safety under arbitrary arrivals.

- `packages/pi-roam/test/analysis.test.ts`, “checks a finite scenario separately from an arrival play and restores only the deployed marking”,
  “a passing scenario cannot excuse a broken invariant without arrivals” and “replays a scenario counterexample using only the scenario marking”.
- `packages/pi-roam/test/instances.test.ts`, “failed graphs, missing bindings, failed plays and unacknowledged warnings never register workers”.

Limit a bundle to 256 KiB, 64 modules and 64 plays. Limit each text to 65,536 UTF-16 units, expansion to
128 imports and 262,144 units, explicit multiset terms to 1,024 and candidate bindings to 4,096 per transition.
Before lowering, allow 1,024 result units across all module instances. A plain transition costs one. Each variant
costs its result count times its output arc count (at least one). See `packages/pi-roam/test/analysis-capture.test.ts`,
“bounds total result expansion across variants and imported aliases before analysis”.
Search at most 10,000 states. Reduce that ceiling for estimated token growth. These are admission checks, not
process isolation or a bound on expression cost. See `packages/pi-roam/test/analysis.test.ts`,
“a token growth budget can stop a search before 10000 states without claiming proof”.

## Run identity and recovery

Pin the serialized bundle by version and content hash, not the net name. Restore workers and validators from
that bundle. Verify task identities in the invoking registry before launch. A failed restore rejects readers.
A replacement harness gets new workers. Never use a run conversation as an agent target.

- `packages/pi-roam/test/instances.test.ts`, “cold compilation restores captured workers and rejects a registry without those exact tasks”.
- `packages/pi-roam/test/restoration.test.ts`, “restore failures reach every reader and a later registry notification can retry”
  and “a replacement harness cannot use handles or registrations from the retired generation”.

Create the ownerless conversation, initialize it and save the caller's start receipt in one transaction.
The default internal start limit is 500, maximum 10,000. Apply each source event and record its scoped key in
one transaction. Repeating identical input returns the receipt. Reject changed input. Never call outside services in a commit.

- `packages/pi-roam/test/runs.test.mts`, “two runs pin the same graph and survive a worker restart without repeating starts”
  and “concurrent retries keep one run and one arrival across a restart and reject changed input”.
- `packages/pi-roam/test/instances.test.ts`, “a retried object arrival ignores key order but not a changed nested value”.

## Execution

An agent binding requests a turn in the explicit root or an active subagent of the owning session. Pi creates
contexts. Petrus does not change the target or send to an arbitrary specialist session. Recover a lost receipt
by request ID. Only a placed prompt from Petrus can receive a typed report from the target before its deadline.
Store the summary and reference against the firing, not in the marking. Withdraw queued prompts before marking
an explicit abort. If admission is uncertain, refuse the abort. A placed prompt can still run.

- `packages/pi-roam/test/agents.test.ts`, “admits only the explicit root or a registered, task-owned session agent”
  and “retries abort after withdrawal and reopen without the worker definition or a second prompt”.
- `packages/pi-roam/test/dispatch.test.mts`, “one review turn accepts only the target's typed report and keeps the artifact outside the marking”.

The repository binding reads the root folder through Pi's version control service. It reports detection, not a revision.
Pi can return no repository for a Git error. The result is `undetected`, not proof of absence. A rejected call gives no result.
See `packages/pi-roam/test/repository.test.ts`, “routes no detection to undetected but leaves a rejected stack call unresolved”.

Pi Roam 1.12.0 has no public way to start Code Mode independently with a conversation's tools.
Never synthesize a model turn. A future launcher would need a plugin principal, target authorization, tool hooks,
revocation, request identity, cancellation and a durable result. See `packages/pi-roam/test/capability.test.mts`,
“Only the model can call built-in Code Mode, even when a script calls the plugin”
and “A Durable task cannot reuse executeTool after the initiating turn ends”.

A person grants one stored script for one firing. Its target invokes it explicitly. Claim before dispatch.
Never retry a claim after interruption. Check the live conversation's permissions before each nested call.
Allow one running sandbox per session across plugin reloads. Limit a script to 32 calls, 30 seconds, a 64 MiB heap and a 64 KiB result. Cancellation cannot undo admitted effects.

- `packages/pi-roam/test/assisted.test.ts`, “a reloaded plugin cannot claim a second script until the first sandbox exits”,
  “checks the live conversation instead of the cached tool list before each dispatch”,
  “keeps an interrupted claim across harness reopen without repeating the effect” and “checks the operation deadline at claim and again before settlement”.
- `packages/pi-roam/test/sandbox.test.ts`, “limits a script to 32 nested calls” and “terminates a script that exceeds its deadline”.

## Decisions and views

The review finishes while continuous integration checks still run.

| Event | State | Effect |
| --- | --- | --- |
| Agent reports a finding | Checks pending | A person can dismiss the finding now. |
| Worker restarts | Same checks pending | No new start is charged. |
| Checks fail | One investigation opens | Approval stays blocked. |
| Two people respond | One choice wins | A person must compare the destination revision before acting. |

Human choices accept null. Display the variant before any custom label. Refuse cancellation of a human decision
from both the tools and the pane. A decision can finish only through a declared choice.
Read committed state. Show controls only at the live tail. The pane keeps up to 500 frames while held.
A slow or disconnected reader can miss frames. Reopen at current state, not a reconstructed history.

- `packages/pi-roam/test/instances.test.ts`, “a label cannot hide the approval variant and a person cannot cancel the only decision”.
- `packages/pi-roam/test/browser.test.mts`, “the draft keeps all four names visible after reopening and fitting the graph”.
- `packages/pi-roam/test/runs.test.mts`, “an agent cannot cancel a human choice even when its firing ID exceeds the request limit”.
- `packages/pi-roam/test/review.test.mts`, “reviewers dismiss a finding before CI, investigate after restart and accept one of two conflicting decisions”.
- `packages/pi-roam/test/review-flow.test.ts`, “a changed destination after approval leaves no manual action to publish”.
- `packages/pi-roam/test/browser.test.mts`, “chat inspects Git HEAD once and the pane releases one revision after a worker restart”.

## Sharing

Only a person can publish a project reference. Require direct sibling sessions and Send on both. Recheck the
original caller's access to both sessions and the project. Share progress, not the marking or scripts. Route one
manual report from the pinned source run to the named source transition with variant `done` and value null.
The source run must exist. Its existence does not prove completion. If the owner is already offline, return unavailable without starting it.
If the connection drops during a call, Pi may start another worker. Reject it for that request.

- `packages/pi-roam/test/sharing.test.mts`, “two homelab sessions inspect one owner and concurrently report one inspection”.
- `packages/pi-roam/test/sharing-policy.test.ts`, “a failed access watch or a withdrawn right cancels an in-flight report”
  and “a replacement before or during acquisition cannot receive the pinned report”.
- `packages/pi-roam/test/sharing-web.test.ts`, “an open shared run loses its action and then its preview when access changes”.

## Integration gates

- `packages/pi-roam/test/target.test.mts`, “the pinned subagent reports a typed result that the root cannot report on its behalf”
  and “a forked subagent can report its own result but the root cannot”.
- `packages/pi-roam/test/packed.test.mts`, “the packed guide starts a draft and waits for a person”.
- `test/gates/sandboxed.test.ts`, “uncovered Pi worker logic fails coverage even outside src”.
- `test/gates/scripts.test.ts`, “package.json has exactly the agreed script names and shadows no pnpm built-in”.
- `test/gates/manifests.test.ts`, “.github/workflows/ci.yml runs isolated verify, roam:verify, test:evicting, and PR-only mutate:changed on ubuntu-latest with SHA-pinned actions and valid pnpm scripts, and rejects planted or bypassed workflows”.

## Development and execution versions

The execution version is independent of the plugin release. Increment it for a breaking change to stored data or execution semantics.
The definition ID combines that version and a hash of the bundle. Each run pins the ID. Keep the versioned catalog readable.

A person has a draft decision open when the execution version changes.

| Event | Run | Effect |
| --- | --- | --- |
| Apply a compatible build | Waiting | The same decision stays open. |
| Apply an incompatible build | Incompatible | List the run but register no tasks for its definition. Refuse decisions, new starts of that definition and delivery. |
| Define the same bundle again | New definition | Start a new run with a new request. Do not copy state. |
| Restore the previous build | Version matches again | Its own runs are eligible to resume. Do not revert data. |

Do not migrate a run or interpret an incompatible bundle. Version checks cannot undo work that already started.
Deploy the tested pack to a stable local folder. Keep one previous pack. Neither deploy nor rollback calls Pi Apply.

Worker retirement stops further script calls and agent submissions from that worker. A claim remains spent.
A Durable phase already running may finish. Stop active work before replacing a worker. Do not automatically retry
an interrupted definition save under a different version.

- `packages/pi-roam/test/review.test.mts`, “an execution version change blocks a pending decision across Apply and restart until rollback”.
- `packages/pi-roam/test/instances.test.ts`, “incompatible runs stay listed but cannot run or release their start requests” and “a malformed definition key or a damaged current bundle still blocks restoration”.
- `packages/pi-roam/test/agents.test.ts`, “a retired worker cannot submit another prompt”.
- `packages/pi-roam/test/assisted.test.ts`, “retiring the worker blocks the next nested call and leaves the script claimed”.
- `packages/pi-roam/test/tools.test.ts`, “only check and play can replay an interrupted authoring call after an upgrade”.
- `packages/pi-roam/test/pane.test.tsx`, “an incompatible run explains how to start over without reading or operating it”.
- `packages/pi-roam/test/browser.test.mts`, “the demo shows both draft choices and records one approval”.
- `test/gates/roam-deploy.test.ts`, “deploy promotes the verified folder and rollback swaps the last two builds without verification”, “failed verification preserves both builds and releases the deployment lock”, “a failed promotion restores the current folder and keeps the rollback build”, “verification excludes concurrent deploy and rollback”, “deploy and rollback refuse foreign folders and preserve extra files in managed folders” and “deploy refuses symbolic links in the destination path, build and ownership marker”.
- `packages/pi-roam/test/review.test.mts`, “a sleeping task stays blocked after its deadline until a matching worker returns”.
