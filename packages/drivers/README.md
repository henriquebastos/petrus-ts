# @petrus/drivers

Extensible Pi Durable drivers for declarative `handler [...]` transitions on `@petrus/runtime`. Built-in and
user-defined drivers validate configuration with `@earendil-works/pi-schema`, compose alongside arbitrary TypeScript
`execution(transition, task)` handlers, and store pending operations and large payloads in Pi Durable documents.

The host installs `@earendil-works/pi-durable` and `@earendil-works/chord` at `1.11.0`, the peer dependencies of this
package, so the host, `@petrus/runtime`, and `@petrus/drivers` share one copy of Durable.

```ts excerpt
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readNet } from "@petrus/net-text";
import { definitionOrder } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { bindLoweredNet, createDefaultDriverRegistry, scriptedAgentPort } from "@petrus/drivers";

const parsed = readNet(source);
if (!parsed.ok) throw new Error("invalid net");

const port = scriptedAgentPort();
const bound = bindLoweredNet(
 parsed.value,
 {
  review: { driver: "agent", config: { prompt: "Review {{x}}", profile: "pr-reviewer" } },
  approve: { driver: "human", config: { prompt: "Approve {{x}}?" } },
  run_ci: { driver: "shell", config: { command: "pnpm", args: ["test"] } },
  cooldown: { driver: "delay", config: { delayMs: 5_000 } },
 },
 createDefaultDriverRegistry(),
 { clock, agentPort: port, shellRunner },
);

const runtime = createRuntime({
 name: parsed.value.name,
 nonce,
 net: bound.net,
 executions: bound.executions,
 policy: definitionOrder,
 clock,
 startLimit: 100,
});
// Install runtime.extension and any extra driver extensions (bound.extensions) in the Harness registry.
```

## 1 Extensible driver contract

- `defineDriver` compiles a closed `pi-schema` `configSchema` once and produces a self-validating `DriverExtension`
  (`kind`, `configSchema`, `signals?`, `extension?`, `bind(transition, config, env) => Execution`).
- `createDriverRegistry` and `createDefaultDriverRegistry` hold immutable driver maps keyed by `kind`.
- `bindLoweredNet(lowered, bindings, registry, env)` bridges `LoweredNet.{net, handlers}` from `@petrus/net-text`
  into `{ net, executions, extensions }` for `createRuntime`, supporting both declarative driver bindings and custom
  `execution(transition, task)` handlers. Hosts must install `bound.extensions` alongside `runtime.extension` in the
  Harness registry so custom drivers with helper tasks or hooks register properly.

Test: `test/contract.test.ts` "composes custom drivers and arbitrary TS execution handlers via bindLoweredNet".

## 2 Durable `PendingOpsDoc`, `ArtifactStore`, and signal delivery

- `PendingOpsDoc` (`petrus.pending-ops`) is a conversation-scoped Pi Durable document. Both `agent` and `human` record
  their pending entry (including `nullAcceptedVariants`, `variantColourNames`, and any configured `conversationId`)
  atomically with entering `sleeping`, and remove it while recording `settled[operationId]` in the terminal or abort
  commit so no ghost pending operations remain. `listPendingOps` filters out entries whose task ended externally
  (e.g., `faulted` on `restartLimit`), and `deliverAgentResult`/`deliverHumanDecision` reconcile such entries into
  `settled` while returning `{ accepted: false, status: "closed" }`.
- `ArtifactDoc` (`petrus.artifact`) and `createArtifactStore` store large payloads (diffs, logs, full shell output)
  keyed by `artifactId` so Petri net markings stay small and finite.
- `deliverAgentResult` and `deliverHumanDecision` resolve `operationId -> taskId` from `PendingOpsDoc`, verify task
  and owner-chain liveness (across task-owned conversations up to any `background` boundary), validate the payload
  schema (with bounded nesting depth), `allowedVariants`, `nullAcceptedVariants`, `variantColourNames`, and transition
  colour sets without consuming the signal slot on invalid input, deliver `AgentSettled` or `HumanDecided` via
  `tx.signal`, and mark `delivered: true` in `PendingOpsDoc` inside one atomic `harness.commit`; after that commit
  succeeds on accepted delivery, they call `harness.resume()`. Call `attachDriverValidators(harness, bound.executions)`
  to scope validation deterministically to each `Harness` (without cross-Harness leakage or GC sensitivity even when
  multiple Harnesses/stores in one process share `(namespace, transitionId)`). When validators are not attached to the
  `Harness`, delivery validates against `options.transition` intersected with persisted `PendingOpsDoc` constraints
  (`nullAcceptedVariants`, `variantColourNames`, `variantSchemas`), and fails closed on unverifiable non-`null` values
  when neither `options.transition` nor a persisted variant schema is present.
  Use `findPendingOpsByConversation` when multiple concurrent operations may share one external agent conversation
  (`findPendingOpByConversation` returns `undefined` on ambiguity).

## 3 Built-in drivers

- `agent`: dispatches through an injected `AgentPort` (`findByOperationId`, `spawn`, `send`, scoped by
  `(instanceId, operationId)` within a single Durable store; hosts spanning independent stores use separate port
  instances or store-prefixed keys) outside transactions. In `prepare`, the parent task atomically spawns an owned
  child `agent-dispatch` task (which performs lookup-first dispatch with a hard deadline and updates `conversationId`
  or signals dispatch failure), writes `PendingOpsDoc`, and enters `sleeping` on `AgentSettled.key(operationId)` with a
  default 15-minute timeout. Persisted checkpoint fields preserve dispatch target, profile, and timeout routing across
  reopen. Includes `scriptedAgentPort` for offline testing.
  Tests: `test/agent.test.ts`
  "dispatches outside tx, indexes PendingOpsDoc while sleeping, settles cleanly, and leaves zero ghost ops",
  "deduplicates spawn via findByOperationId after a crash between child dispatch and post-dispatch commit, and survives sleep reopen",
  "scopes lookup-first dedup and scripted results by (instanceId, operationId) across two net instances (1b)",
  "handles fast agent settling synchronously inside port.spawn without hanging (1c)",
  and "handles abort-vs-settle race safely and clears PendingOpsDoc on abort".
  Stateful model property: `test/signal-model.test.ts`
  "keeps task state, PendingOpsDoc, and net marking consistent across arbitrary delivery, timeout, abort, and reopen sequences".
- `human`: records decision prompt, options, and optional escalation deadline in `PendingOpsDoc` and sleeps on
  `HumanDecided.key(operationId)`.
  Tests: `test/human.test.ts`
  "publishes typed prompt/options in PendingOpsDoc, validates decisions, survives reopen, and settles cleanly" and
  "escalates automatically when deadline expires and handles abort-vs-decision race cleanly".
- `shell`: executes commands outside transactions through an injected `ShellRunner` with `AbortSignal` cancellation
  and `runtime.setTimer` timeouts (default 120s), caps inline output at 64 KiB (`maxInlineBytes <= 65_536`) via
  `boundOutput` from `@earendil-works/chord/output`, archives full output in `ArtifactStore` (marking synthetic
  unresponsive-timeout fallbacks `truncated: true` and `outputAbandoned: true` after a bounded 200ms cleanup grace),
  filters `config.env` fail-closed through `envAllowlist` (defaulting to `[]` so no `config.env` keys are forwarded
  unless explicitly listed; host `ShellRunner` owns process-level environment and `cwd` confinement), and maps exit
  codes or JSON stdout to declared variants (`ok`, `fail`, `timeout`).
  Tests: `test/shell-delay.test.ts`
  "bounds inline output with boundOutput at 64 KiB and stores full untruncated output in ArtifactStore",
  "caps maxInlineBytes at 64 KiB, filters config.env via envAllowlist, and enforces hard deadline across synchronous runner startup",
  and "supports parseJsonStdout, timer-driven timeout, and AbortSignal cancellation".
- `delay`: sleeps natively via `{ status: "sleeping", until: clock.now() + delayMs }` without writing `PendingOpsDoc`.
  Test: `test/shell-delay.test.ts`
  "sleeps natively until clock.now() + delayMs, survives reopen, and does not write PendingOpsDoc".

## 4 Limits

- Drivers obtain time, command execution, and agent transport only through injected seams (`Clock`, `ShellRunner`,
  `AgentPort`); this package imports no `node:*` builtins.
- If Pi Durable faults a task externally via `restartLimit` without running a task commit, the task's `PendingOpsDoc`
  entry is reconciled on read/delivery by `listPendingOps`, `deliverAgentResult`, and `deliverHumanDecision`; hosts that
  watch `PendingOpsDoc` directly should filter or reconcile entries against `harness.getTask`.
- See [api/drivers.api.md](api/drivers.api.md) for the complete public API surface.
