# @petrus/antigravity

Antigravity integration for Petrus TS: an `AgentPort` over Antigravity's `ConversationService` and `agentapi`, a
Control Panel Web UI built on `@petrus/net-viewer-react`, a thin stdio MCP server validated with
`@earendil-works/pi-schema`, a fail-open `Stop` hook, and a plugin bundle generator with Custom Agent validation and
doctor checks.

## 1 Agent dispatch (`createAntigravityAgentPort`)

- Without `profile`, `spawn` calls `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation`
  with tags `petrus:op:<operationId>` and `petrus:instance:<instanceId>`, `projectId`, `model`, `title`, and a prompt
  carrying `petrus_settle` instructions. `findByOperationId` queries `ListConversations` by tags first (then by title
  marker) so a crash before the dispatch checkpoint reuses the existing conversation.
- With `profile`, `spawn` invokes `agentapi new-conversation --profile=<profile> --title="[petrus:op:<id>] ..."`.
- Continuations (`send`) invoke `agentapi send-message --as-user "<convId>" "<prompt>"`.
- When `ANTIGRAVITY_LS_ADDRESS` or `ANTIGRAVITY_CSRF_TOKEN` is absent, the port falls back to `agentapi` and relies on
  `petrus_settle` idempotency. All HTTP and CLI calls sit behind injected seams and redact secrets from errors.

Tests: `test/agent-port.test.ts`
"creates a tagged conversation in the project with the model, title and settle instructions",
"finds the conversation of an operation by its tags after a crash before the dispatch checkpoint",
"starts a Custom Agent with agentapi --profile and finds it again by its title",
"wakes a conversation with agentapi send-message --as-user",
"falls back to agentapi new-conversation and relies on petrus_settle idempotency",
and "never repeats the CSRF token from a failed answer, a network error or agentapi stderr".

## 2 Control Panel Web UI and sidecar server

- `ControlPanel` (`src/ui/control-panel.tsx`) renders **Needs You** (human decisions with typed variant buttons and
  notes, agent operations with **Open Chat**, faulted operations with resolve/abort, paused budgets with raise start
  limit, and Stop-hook alerts), **Instances** (live list, in-flight operations, **Open Chat**, **Open .pnet**, archive),
  and **Live Canvas** (`Viewer` from `@petrus/net-viewer-react` fed by SSE frames and ELK layout).
- `ui/main.tsx` binds `window.sidecar?.fetch ?? fetch` and `window.sidecar?.ui` so the same bundle runs inside
  Antigravity's `AUX_PANE` and standalone in a browser.
- `startAntigravitySidecar` (`src/sidecar.ts`) opens `@petrus/host` on SQLite with `AntigravityAgentPort`, serves IPC
  on the Unix socket, and serves the Control Panel + SSE + token-gated RPC via `openControlPanelServer`
  (`src/control-panel-server.ts`).

Tests: `test/ui/control-panel.test.tsx`
"a human decision sends the chosen variant with its trimmed note, and an empty note is left out",
"the instances list opens the selected instance's in-flight chat and .pnet file, and archives it",
and "standalone, with no bridge, the panel hides Open Chat and Open .pnet";
`test/ui/live-canvas.test.tsx`
"the canvas shows the net of the instance's live feed and follows its frames"
and "the canvas's controls decide, abort, resolve, raise the start limit and open the chat of this instance";
`test/sidecar-and-panel-server.test.ts`
"serves Control Panel assets, preload, API, SSE, RPC with sidecar token and IPC over SQLite".

## 3 Thin MCP server and `Stop` hook

- `createPetrusMcpServer` (`src/mcp-server.ts`) and `serveMcpLines` expose six tools (`petrus_check`, `petrus_play`,
  `petrus_deploy`, `petrus_enqueue`, `petrus_settle`, `petrus_status`) over stdio JSON-RPC 2.0, validated strictly with
  `@earendil-works/pi-schema`, proxying to the sidecar socket with optional local-host fallback (`connectToPetrus`).
- `handleStopHook` (`src/stop-hook.ts`) checks pending agent operations for `conversationId` within a `150ms` IPC
  timeout (strictly fail-open). On the first `NO_TOOL_CALL` stop with pending work it returns
  `{"decision":"continue","reason":"..."}`; on a second stop (`continuationActive: true`) it appends an alert via
  `openAlertLog` and allows the stop.

Tests: `test/antigravity-loop.test.ts`
"dispatches a tagged conversation, holds its Stop once, alerts on the second, and settles exactly once";
`test/stop-hook.test.ts`
"fails open on malformed input, IPC errors, unexpected inbox shapes and timeouts"
and "allows stop on non-NO_TOOL_CALL termination reasons and records an alert on a second stop".

## 4 Plugin bundle, Custom Agents, and doctor

- `writeAntigravityPlugin` (`src/plugin-bundle.ts`) generates the plugin manifest, `sidecars/petrus/sidecar.json`
  (`has_web_ui: true`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`, `restart_policy: "always"`, `agent_permissions`), MCP config
  with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`, `Stop` hook config (2 s timeout), `skills/petrus-architect/SKILL.md`, and
  the `agents/pr-reviewer.md` and `agents/ci-fixer.md` Custom Agents.
- `validateCustomAgentFrontmatter` (`src/custom-agents.ts`) checks YAML frontmatter and rejects unmapped Antigravity
  tool names; `runAntigravityDoctor` (`src/doctor.ts`) verifies installation, sidecar configuration, `projectId`,
  agents, and host health.

Tests: `test/plugin-and-doctor.test.ts`
"writes the full Antigravity plugin bundle with valid manifests, hooks, skill and Custom Agents",
"rejects missing frontmatter, unknown keys, bad enums and unknown Antigravity tools",
and "passes every check on a complete, enabled, running installation".

## 5 Limits

- All clocks, timers, nonces, HTTP clients, command runners, and browser APIs in `src/` are injected seams; only the
  composition roots in `bin/` and `ui/main.tsx` bind process or browser globals.
- See [api/antigravity.api.md](api/antigravity.api.md) for the complete public API surface.
