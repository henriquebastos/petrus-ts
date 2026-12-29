# @petrus/host

`openPetrusHost` runs versioned workflows on Pi Durable. `createPetrusFacet` exposes host commands, the inbox,
instance summaries and live frames over Chord. `openPetrusServer` serves a Unix socket and loopback HTTP,
including webhooks, server-sent events and UI assets. Use `createPetrusClient` to connect.

## 1 Start an instance

Pass `sqlitePath` for a single-writer SQLite database with write-ahead logging and a five-second busy timeout.
Use a fresh database. The host does not migrate older execution models. Supply the clock, timer and nonce source.
The host, runtime and drivers share one copy of Pi Durable 1.12.0.

`deploy` stores an immutable version. Identical content reuses the version. A change creates a new version
without changing running instances. `start` combines the net's initial marking with any `initialTokens`,
initializes the instance once and requests selection. On restart, the host registers the required workflow
versions, tasks and driver validators before `harness.resume()`.

## 2 Deliver source events

A source is a transition with no incoming arcs. After initialization, send events to sources rather than
adding tokens to places. In this example, `arrive` puts each order on `ready` for `finish` to consume.
This `deliver` RPC request fires `arrive` twice without an intervening selection:

```json
{
  "instanceId": "42",
  "integration": "orders",
  "deliveryKey": "shipment-87",
  "events": [
    { "transition": "arrive", "result": { "variant": "ok", "value": "a" } },
    { "transition": "arrive", "result": { "variant": "ok", "value": "b" } }
  ]
}
```

Send at least one event. An omitted `binding` means `{}`. An omitted `result` means
`{ variant: "done", value: null }`. The runtime checks each source, binding, guard and result in order
without reading the marking. It appends outputs in event order. Each source starts and completes with its own firing ID,
without a worker or start credit. One bad event rejects the whole batch.

The commit includes the source effects, receipt and selection request. `applied` acknowledges that commit,
not downstream work. Selection can run between separate deliveries.

If the reply is lost, repeat the request. The host looks up the receipt by instance, integration (default `host`)
and `deliveryKey` before checking enablement. A match returns `repeated` with the original `at` and ordered
`firingIds`, even after archive. Changing the events, their order or the optional `contentKey` conflicts.
Choose a key for the event, not for the attempt. Protect external effects separately.

## 3 Connect sensors

`parseWorkflowManifest` accepts JSON or a TOML subset. Each ingress binding needs a unique `id` within the
manifest, a registered `kind`, a `source` transition and `config`. For example, this sensor sends sequence
numbers to a typed `git_commit` source:

```toml
[[ingress]]
id = "repo-commits"
kind = "git.local"
source = "git_commit"
[ingress.config]
repoPath = "."
tokenMode = "seq"
```

The host starts sensors on instance start and recovery. It passes the binding ID as `env.sensorId`.
Each instance scopes receipts, cursors and metadata by sensor kind and ID, separately from public `deliver`
integrations. Two sensors can use the same `requestId` without suppressing each other.

- `git.local` polls a ref (`HEAD` by default). It saves a pending `{ seq, sha, base }` before delivery and
  retries that observation before processing a newer head. Acceptance advances the cursor and clears the pending
  observation. In `seq` mode the result carries only the number, but the receipt compares the full observation
  and the host stores it as metadata. Use `gitSensorScopeKey(repoId, ref, sensorId)` with `gitCommitRequestId`
  and `gitCommitMetadataKey` rather than joining names with delimiters.
- `webhook.http` accepts JSON by POST. Set `secret` to check the HMAC-SHA256 signature before parsing.
  The key comes from a configured header, a JSON field or a digest of the raw body, in that order.
- `fs.watch` debounces matching changes and sends one event at a time. Its keys include the boot ID,
  watcher activation and counter. They do not identify file contents across restarts.

For a custom sensor, use `defineIngress`. Do not await `emit` in `start`: the host buffers events until
activation succeeds. Use `onActivated` for initial delivery. Pass `requestId`, `events` and any `contentKey`,
`cursor` or `metadata` to `emit`. The host commits cursor and metadata updates with the receipt.
Retries must match the metadata and cannot rewind newer observations. A retry can clear a pending cursor
only for its latest accepted delivery, with the original key, value and `clearPendingMatching` condition.
The pending value must still match that condition. For an integration inside a Durable transaction,
use `deliverScopedInTx` with `hostIntegrationScope` or `sensorIntegrationScope`.

## 4 Inspect scheduling and recover work

A Durable scheduler task selects one compatible step per commit from the latest marking. It consumes inputs,
charges one start per firing and creates a coordinator for each firing, including ordinary routes and sinks.
The same scheduler task selects again after each productive step. It retires on an empty step or insufficient
credit. Each coordinator launches an owned worker. Once the worker ends with a valid result, the coordinator
commits that firing's outputs and requests selection again.

`snapshot` and `inbox` retry reads when a task or document changes during inspection of an instance.
Consistency applies **per instance**, not across the entire inbox. For example, a pending approval cannot appear
alongside a pause caused by its downstream work. Registry changes also refresh the watched inbox.

- `pendingOps`: use `settle` for agents or `decide` for people. Include both `instanceId` and `operationId`.
- `faultedOps`: a firing still holds inputs but its coordinator ended or is missing. Check task ownership
  and repair the cause. Use `resolve` only after the coordinator and any worker have ended. `abort` requests
  cancellation of live work. It does not refund inputs.
- `pausedBudgets`: if a step exceeds the remaining credit, none of it starts. Existing work can finish.
  `raiseStartLimit` increases the absolute ceiling (default 500) and requests selection.
- `schedulingFaults`: restore missing definitions for a `blocked` task. For a `faulted` scheduler, repair the
  cause and call `retryScheduling` with `instanceId` and the observed `expectedTaskId`. The host replaces
  only a missing or ended task whose ID still matches. Do not resend accepted events.
- `brokenInstances`: the inbox reports invalid instance state separately so other instances remain visible.

`archive` requires idle scheduling, no budget pause and no outstanding work. It stops sensors and records
`archivedAt` without deleting the instance.

Tests: `test/inbox-consistency.test.ts` "the inbox cannot show an approval alongside a pause downstream of it"
and `test/delivery-and-revisions.test.ts`
"surfaces scheduler faults in inbox, blocks archival, and requires expectedTaskId on retryScheduling".

## 5 Dispatch to Pi

Pass the port from `createPiAgentPort` as `agentPort` and install `extraExtensions: [port.extension]`.
The host attaches the Harness before scheduling. `PiAgentBindingsDoc` pairs the instance and operation with
a Pi conversation and a bridge task. A null `submissionId` means dispatch still needs to admit the input.
`Conversation.admit` and the submission ID commit together. The request ID and notification key are both
`<instanceId>:<operationId>`. Lookup recognizes only admitted submissions.

The bridge receives `SubmissionSettled` and signals the matching worker in the bridge's terminal commit.
The driver validates the variant and value. Unanswered submissions use a configured error variant or a
declared `err`, not a success result. On timeout or abort, `withdrawQueued` targets only this submission,
not the shared conversation. Before admission it aborts the unused bridge. Withdrawal cannot undo placed work. The host also withdraws queued work on abort and before resolving a faulted firing. This covers a missing worker definition. A failed withdrawal can leave the abort marked. Retry before resolving the firing.

Test: `test/sensors-and-pi-adapter.test.ts` "a queued Pi submission cannot run after %s and archive".

## 6 Read revisions

`liveFrames` starts a follower on first subscription. It keeps up to 500 frames and stops 30 seconds after
the last subscriber leaves by default. With `sqlitePath`, `listRevisions(instanceId, { afterSeq, limit })`
pages exact sequences. Pass `nextAfterSeq` as the next cursor. Sequence numbers can have gaps.

`readRevision(instanceId, seq)` returns `{ seq, snapshot }` for that exact document revision and workflow
version. A gap is an error. The marking, enabled bindings or inspection error, active firings, budget and
`lastChange` describe the frame without running the net. A completion includes its original inputs and actual
outputs, even when it produced none. Injected `storage` supports live views but not historical reads.

## 7 Use the CLI

Use `petrus check` and `petrus play` locally. `petrus run` accepts `--view <port>` and `--once`.
`--once` waits for runnable tasks, not sleeping or blocked work. `run` and `daemon` accept `--adapter`
with `scripted` (default), `antigravity`, `cmd` or `pi`. Pi requires model configuration in `CliEnv`.

Start `petrus daemon`, then use `petrus deploy <file> --start` or `petrus start <workflowId>`.
For a running instance with the `arrive` source:

```sh
petrus emit 42 --source arrive --value '"a"' --request-id order-17
petrus inspect 42
```

`emit` sends one event under integration `cli`. Without `--request-id` each invocation gets a new key.
`--variant` defaults to `done` for JSON `null` and `ok` otherwise. Use `ps`, `decide`, `abort`, `resolve`,
`ui` and `doctor` for operations. `petrus --help` also lists external POSIX executables named `petrus-<cmd>`.
Built-ins take precedence. For other commands, the CLI searches `PATH` and local package binaries,
passes arguments unchanged and forwards `SIGINT` and `SIGTERM`. See the [host API](api/host.api.md).
