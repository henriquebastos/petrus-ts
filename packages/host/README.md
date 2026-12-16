# @petrus/host

Portable headless host for coloured Petri net workflows on Pi Durable (`@earendil-works/pi-durable`) and Chord v2
(`@earendil-works/chord`). It combines single-writer SQLite `StoreStorage`, immutable workflow versioning with
pre-`resume` rehydration, a typed Chord v2 `Facet`, a loopback HTTP/SSE + local Unix socket IPC server, extensible
edge ingress sensors (`fs.watch`, `webhook.http`, `git.local`), a built-in Pi Coding Agent adapter (`createPiAgentPort`),
and the `petrus` CLI.

The host installs `@earendil-works/chord`, `@earendil-works/pi-durable`, and `@earendil-works/pi-ai` at `1.10.0`, the
peer dependencies of this package, so `@petrus/runtime`, `@petrus/drivers`, and `@petrus/host` share one copy of
Durable.

## 1 Single-writer SQLite, immutable versioning, and pre-`resume` rehydration

- `openHostStorage` canonicalizes symlinked SQLite paths, acquires Chord's kernel-enforced single-writer `processLock`
  (released automatically by the OS after `SIGKILL`), opens SQLite via `@earendil-works/chord/sqlite/node`
  in `WAL` mode with `busy_timeout = 5000ms`, opens a Chord `Store`, and claims Pi Durable `StoreStorage` under
  `owner` (default `"petrus.host"`).
  Tests: `test/storage-and-manifest.test.ts`
  "opens single-writer SQLite in WAL mode with 5000ms busy_timeout and persists across reopen",
  "blocks a second single-writer processLock until the first releases (or aborts via context)",
  "releases the lock and closes resources if opening storage fails",
  and `test/review-regressions.test.ts`
  "1f & 1g: canonicalizes symlinked SQLite paths and recovers stale processLock after SIGKILL".
- `WorkflowCatalogDoc` (`petrus.host.workflow-catalog`) stores immutable workflow versions keyed by
  `${workflowId}@${sha256[:12]}` alongside instance records. Re-deploying a modified workflow creates a new version
  without mutating running instances; re-deploying identical content is idempotent. Finished instances are archived
  with a `archivedAt` tombstone and never physically deleted. Default `startLimit` is `500` per instance.
- On boot, `openPetrusHost` inspects `WorkflowCatalogDoc` and `harness.inspect()`, recompiles every version with
  active instances or live tasks, registers its `petrus.wf:${workflowId}@${hash.slice(0,12)}` extension and driver
  extensions in the `Registry`, attaches driver validators, and only then calls `harness.resume()` — preventing
  `missing_task` on restart or crash.
  Tests: `test/host-engine.test.ts`
  "rehydrates active workflow versions BEFORE harness.resume() across SQLite restart with zero missing_task",
  "keeps workflow versions immutable on re-deploy so running v1 instances are untouched while new ones run v2",
  and "tombstones archived instances with archivedAt, enforces paused budget / raiseStartLimit, and supports settle/abort/subFiles".

## 2 Headless contract, Chord v2 `Facet`, live replay, and loopback server

- `PetrusHostContract` (`petrus.host`) and `PetrusLiveContract` (`petrus.live`) expose the canonical command/query
  surface (`health`, `check`, `play`, `deploy`, `start`, `enqueue`, `settle`, `decide`, `abort`, `resolve`,
  `raiseStartLimit`, `archive`, `listInstances`, `listVersions`, `inbox`, `snapshot`), watchable `inboxState`
  (`PendingOpsDoc` + faulted ops + paused budgets) and `instancesState`, and on-demand live replay streams with full
  `Recording` baselines. `createPetrusFacet` returns a Chord `Facet` that mounts directly into a Pi host or standalone
  daemon.
- `createLiveFrameManager` wraps `followLog` from `@petrus/runtime-replay`: followers activate only when the first
  subscriber connects to an instance and stop `30s` (`DEFAULT_LIVE_IDLE_MS`) after the last subscriber disconnects via
  the injected `SetTimer` seam.
- `openPetrusServer` and `createPetrusClient` mount `createPetrusFacet` on a Chord v2 `Host` over local Unix domain
  sockets via `createSocketLink` (probing liveness with `probeAndPrepareUnixSocket` so live daemons are never
  overwritten; Chord 1.10.0's `ipcLink` targets Node `ChildProcess` IPC channels), alongside `127.0.0.1` HTTP/SSE
  (enforcing loopback `Host` header validation), webhooks, and built-in or custom Web UI assets for `petrus ui`.
  Tests: `test/live-and-facet.test.ts`
  "starts followLog on first subscriber, cancels teardown on reconnect, and stops 30s after last disconnect",
  "mounts cleanly on a Chord host and serves commands, reactive inbox, and live frames over a Chord link",
  "serves RPC over Unix socket IPC and 127.0.0.1 HTTP, streams SSE, serves UI, and enforces Host header",
  and `test/round2-regressions.test.ts`
  "2j & 3g: serves Chord v2 over Unix socket Link and refuses to overwrite a live daemon socket".

## 3 Declarative manifests, edge ingress sensors, and Pi adapter

- `parseWorkflowManifest` parses JSON or a minimal TOML subset (tables, `[[ingress]]`, inline arrays/tables, comments)
  and validates strictly with `@earendil-works/pi-schema`.
  Tests: `test/storage-and-manifest.test.ts`
  "parses TOML manifest with driver bindings, agent profile, and ingress array-of-tables"
  and "parses JSON manifest and rejects schema or syntax errors".
- `defineIngress` and `createDefaultIngressRegistry` provide three built-in sensors with injected seams, activated
  automatically on `start()` and boot rehydration (`createInstanceIngressManager`):
  - `fs.watch`: per-batch snapshotted, debounced directory watcher with single-flight emission and deterministic `requestId`.
  - `webhook.http`: loopback HTTP `POST` route with optional constant-time HMAC-SHA256 verification and deterministic
    `requestId` extraction (header, JSON field path, or SHA-256 fallback).
  - `git.local`: local `git rev-parse` ref watcher with durable cursor persistence (`SensorCursorsDoc`) emitting
    `Commits({ seq, sha, base })` (or finite `seq` when `tokenMode: "seq"`) under `commit:<repo>:<seq>` by default for
    `HEAD`, `commit:<repo>:<sensorId>:<seq>` when `sensorId` is set, or `commit:<repo>:<ref>:<seq>` for non-`HEAD` refs.
- `createPiAgentPort` implements `@petrus/drivers`'s `AgentPort` over Pi Durable
  `Conversation.submit({ type: "input", requestId: "${instanceId}:${operationId}", notify: { taskId, key } })` and
  `SubmissionSettled`, with lookup-first deduplication in `PiAgentBindingsDoc` and a durable bridge task
  (`piAgentBridgeExtension`).
  Tests: `test/sensors-and-pi-adapter.test.ts`
  "fs.watch debounces bursts, filters by filename/suffix, and queues changes during in-flight emit",
  "webhook.http verifies HMAC-SHA256 on loopback server and extracts deterministic requestIds",
  "git.local watches refs deterministically and emits Commits({ seq, sha, base }) under commit:<repo>:<seq>",
  "submits input with notify and settles agent transition automatically via SubmissionSettled",
  "routes unanswered Pi submission to err variant via SubmissionSettled",
  and `test/review-regressions.test.ts`
  "1i & 2d: activates manifest webhook.http and git.local sensors on start and rehydration with durable git seq cursor".

## 4 CLI `petrus`

`runCli` (`src/cli.ts`), `src/cli-dispatch.ts`, and the executable `petrus` bin (`bin/petrus.ts`) expose built-in
commands `check`, `play`, `run` (`--once`, `--view <port>`, `--adapter scripted|antigravity|pi|cmd`), `daemon`, `ps`,
`deploy` (`--start`), `start`, `emit`, `decide`, `inspect`, `abort`, `resolve`, `ui`, and `doctor`.

Unrecognized subcommands matching `/^[a-z0-9][a-z0-9-]*$/` dispatch git-style to the first executable `petrus-<cmd>`
file discovered on `PATH` or sibling/workspace `node_modules/.bin` directories (`resolveExternalSubcommand` /
`discoverExternalPlugins` / `spawnExternalCommand`). Built-in commands always take precedence, remaining arguments pass
verbatim with `stdio: "inherit"` and zero stdout output from the dispatcher, `SIGINT`/`SIGTERM` forward to the child
with cleanup on exit, and `petrus --help` lists discovered external plugins alongside built-in commands.

Tests: `test/cli.test.ts`
"supports help, check, play, run --once (--view / --adapter), ui, and createNodeCliEnv",
"connects to running daemon over Unix socket IPC for deploy, ps, emit, inspect, decide, abort, resolve, and doctor",
and `test/cli-dispatch.test.ts`
"validates external subcommand tokens strictly and never probes invalid or built-in names",
"gives built-in commands precedence over external plugins and excludes built-ins from --help",
"forwards external subcommand args verbatim with zero stdout pollution and propagates exit codes",
"skips directories and non-executable files on disk, preserves symlink-before-.. paths, and resolves sibling dirs",
"forwards SIGINT and SIGTERM via spawnExternalCommand, maps 128 + signalCode, and cleans up listeners",
"dispatches real petrus bin with exact stdout and consumer node_modules/.bin fallback",
and "delivers direct and process-group SIGINT/SIGTERM exactly once to async-shutdown children".

## 5 Limits

- All clocks, timers, locks, nonces, command runners, and filesystem watchers in `src/` are injected seams; only the
  CLI composition root `bin/petrus.ts` binds wall-clock `Date.now`, `setTimeout`, and `SIGINT`/`SIGTERM` shutdown
  handlers (while `spawnExternalCommand` in `src/cli-dispatch.ts` accepts an injectable `SignalSource` seam that
  defaults to `process` for child `SIGINT`/`SIGTERM` forwarding).
- External plugin discovery and signal-forwarded dispatch target POSIX executable `petrus-<cmd>` binaries (matching
  `@petrus/host`'s Unix-socket and POSIX-signal contract; Windows `.exe`/`.cmd`/`.bat` shims are out of scope).
- See [api/host.api.md](api/host.api.md) for the complete public API surface.
