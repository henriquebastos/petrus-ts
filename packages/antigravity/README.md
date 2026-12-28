# @petrus/antigravity

The Petrus plugin runs a [host](../host/README.md) in an Antigravity sidecar. The sidecar keeps workflows
in SQLite and serves the Control Panel on loopback HTTP. The MCP server, the `Stop` hook and the `petrus`
CLI connect to the host over a Unix socket.

## 1 Install and check the plugin

Build the panel from the repository root with `pnpm --filter @petrus/antigravity build:ui`.
`petrus-antigravity install` writes the plugin manifest, sidecar settings, MCP configuration, `Stop` hook,
`petrus-architect` skill and two Custom Agents: `pr-reviewer` and `ci-fixer`. Use `--target` to choose the
plugin directory. `--mcp-auto-start <db>` lets the MCP server open a local host if the sidecar does not answer.

`petrus-antigravity doctor` checks the installation, sidecar configuration, project ID, agents and host health.
`validateCustomAgentFrontmatter` rejects unknown settings and tool names in Custom Agent files.

Test: `test/plugin-and-doctor.test.ts` "passes every check on a complete, enabled, running installation".

## 2 Use the MCP tools

`createPetrusMcpServer` and `serveMcpLines` expose six tools over standard input and output. The server
validates arguments with `pi-schema` before it calls the host.

- `petrus_check` checks a net. `petrus_play` runs a scenario against it. Give `netFile` or `pnetSource`.
- `petrus_deploy` accepts `manifestFile` or a net with `workflowId` and driver bindings. Set `start: true`
  to start the deployed version. `initialTokens` supplements the initial marking only at startup.
- `petrus_deliver` fires an ordered batch of sources on an existing instance.
- `petrus_settle` reports the result of one pending agent operation. It does not fire a source.
- `petrus_status` with `instanceId` returns a snapshot, including active firings, pending operations,
  scheduling and budget. Without an ID it returns the inbox and instance list. If listing fails, the reply
  still includes the inbox and `instanceListError`.

Test: `test/mcp-and-connect.test.ts` "status returns the inbox when a broken instance prevents listing".

### Deliver a source event

A source has no incoming arcs. Do not bind it to a driver. To fire a `submit` source whose `done`
variant accepts `null`, pass these arguments to `petrus_deliver`:

```json
{
  "instanceId": "42",
  "deliveryKey": "ticket-87",
  "events": [{ "transition": "submit" }]
}
```

For a typed result, supply `result` with `variant` and `value` on the event. Include `binding` if needed.
The host commits all events together or none. Acceptance requests scheduling, not completion of downstream work.
After a lost reply, retry the same ordered events with the same key. The receipt belongs to this instance and
the `antigravity.mcp` integration. A different payload or order conflicts. Sending the same key through
`petrus emit` uses a different integration and can fire the source again.

## 3 Dispatch an agent task

A consuming `handler` with the `agent` driver runs as a worker owned by that firing's coordinator.
The worker creates a dispatch task and waits for a result. The sidecar can include summaries of prior
results for the same instance and transition in the prompt.

`createAntigravityAgentPort` uses the language server when both `ANTIGRAVITY_LS_ADDRESS` and
`ANTIGRAVITY_CSRF_TOKEN` are available. Before dispatch, `findByOperationId` checks the project for tags
`petrus:op:<operationId>` and `petrus:instance:<instanceId>`. If no tags match, it checks up to 100 titles
for the operation marker and instance ID. This can recover a conversation after a crash before checkpointing.

- With the language server and no profile, the port calls `CreateConversation` with the project, model, tags,
  title and prompt.
- With a Custom Agent profile it runs `agentapi new-conversation --profile=<profile>`.
- Without the language server it uses `agentapi` and cannot look up prior dispatches. A retry can create a
  second conversation. The host accepts only one result for the operation.
- To continue an existing conversation, `send` uses `agentapi send-message --as-user`.

Call `petrus_settle` with the prompt's `instanceId`, `operationId` and an allowed `variant`. Supply the
matching JSON `value` if the variant requires one. You can include `summary` and `artifactId`. Acceptance
signals the worker. The coordinator publishes the outputs only after the worker reaches terminal state.

### If the agent stops early

`handleStopHook` checks the inbox for agent operations in the current conversation without an accepted signal.
On `NO_TOOL_CALL` with pending work, it asks the agent to continue and call `petrus_settle`. If work remains
when the continuation stops, the hook records an alert and allows the stop. It also allows the stop on bad
input, an invalid reply, a connection error or a host timeout (150 ms by default).

Test: `test/antigravity-loop.test.ts`
"dispatches a tagged conversation, holds its Stop once, alerts on the second, and settles exactly once".

## 4 Operate the Control Panel

`startAntigravitySidecar` serves the panel in the auxiliary pane or a standalone browser. The panel uses
`window.sidecar.fetch` when available. It polls the inbox and live frames with short HTTP requests so cached
panes do not hold open browser connections. The server also supports server-sent events. When configured,
the sidecar token is required for RPC requests.

**Needs You** shows pending decisions, agent work, faults, budget pauses, broken instances and `Stop` alerts.
The host reads a consistent inbox for each instance, not one snapshot across all instances. The panel keeps
notes and values separate even when two instances have the same operation ID.

- For a decision that needs a value, enter JSON here. A rejected decision keeps the value and note.
- For a paused budget, raise the absolute start limit. Ordinary routes and sinks also spend start credit.
- For a faulted scheduler, fix the cause before choosing **Retry scheduling**. The host checks the displayed
  task ID before replacing the task. A blocked task needs its definition restored, not a replacement.
- **Abort** requests cancellation. **Resolve** supplies a result for an unresolved firing after its tasks end.
  It does not run the worker again.

**Instances** lists workflow instances and shows the selected instance's active firings. Archive an idle instance here.
**Open Chat** and **Open .pnet** require the Antigravity bridge. The standalone panel hides those buttons.

Test: `test/ui/control-panel.test.tsx` "only a faulted scheduler offers retry, fenced by the displayed task ID".

## 5 Inspect a revision

**Live Canvas** follows the selected instance on one graph. A source batch, an internal reservation step and
a completion each have their own revision. A completion records the original inputs and actual outputs, so
the panel can display it without replaying earlier firings.

1. Choose **List revisions**. Use **Next revisions** to page through stored sequence numbers.
2. Select a sequence or enter one directly. Sequences can have gaps.
3. Choose **Go to revision**. The panel fetches only that frame. It checks the sequence, graph version,
   tested inputs and bound read values against the live graph.
4. Choose **Back to live** to return to the current view.

While you inspect a revision, the live feed continues separately. The historical canvas omits live actions,
pending operations and live notes. A reconnect does not replace the selected frame with a startup placeholder.

On the live canvas, operation cards and badges use the graph ID of the transition or handler.
A place with the same name gets no badge. If the transition is missing, the canvas omits the operation.
**Needs You** still lists the host's requests.

Tests: `test/ui/live-canvas.test.tsx`
"pending, running and faulted operations select only their transition or handler, never a namesake place",
"a missing transition leaves the decision in Needs You without a canvas target",
"a direct seek rejects a read that contradicts its binding without leaving the live feed",
"seeking outside the live window reads only the chosen revision and keeps following separately" and
"a reconnect placeholder does not replace the selected revision".
See the [Antigravity API](api/antigravity.api.md).
