# End-to-end verification

Run commands from the repository root. Use `pnpm check` for fast static checks while editing.
Before sign-off, run `pnpm verify` for all static checks, tests with coverage, the audit and gate tests.
Neither `pnpm verify` nor CI runs `pnpm verify:e2e`. Run it separately to check the programs together.

## Prepare the machine

Use Node 26.15.1, pnpm 11.5.2 and Git on a Unix system with a shell, Unix sockets and loopback access.
Use a short, writable temporary directory that allows executable files.
Install the workspace dependencies with registry access:

```sh
pnpm install --frozen-lockfile
```

Both end-to-end modes require the `agent-browser` CLI on `PATH`. The workspace does not install it.
Check with `agent-browser --version`. Only if Chromium is missing, run `agent-browser install` to download it.
Run the checks as the same user so the browser can find its cache.

The harness gives the services a temporary home and isolated Git settings.
It seeds fresh databases and creates the test commits itself. No running services, GitHub access or model credentials are necessary.

## Watchdog without a browser

```sh
pnpm net-check examples/classics/nets/watchdog.pnet
pnpm net-play examples/classics/nets/watchdog.play
```

The [watchdog](../examples/classics/docs/watchdog.md) play checks that the clock can advance during expiry.
An answer blocks expiry for that job alone.

## Focused check: cold replay

```sh
pnpm verify:e2e --cold-frame
```

Both end-to-end modes check eight nets and run ten plays, including the watchdog.
They then check cold replay: a new reader opens SQLite after the writer exits.
The focused run stops after the standalone Chromium check.

A warehouse order goes on hold while dispatch waits for a decision.

| Event | What the harness checks |
| --- | --- |
| Payment arrives | Dispatch takes the paid and packed tokens. It reads approval and tests that no hold exists. |
| A hold arrives | The net revokes approval. Dispatch keeps both original tests. |
| The harness approves dispatch | Dispatch produces a shipment and two identical audit tokens. A later firing consumes the shipment. |
| The reader requests the dispatch completion | It reads only that revision, with the shipment still present. It does not evaluate guards or arc expressions. |
| Chromium opens the frame | The inspector shows two inputs, two historical tests and three outputs. Hiding the second audit token must fail the visibility check. |

## Full check: services and live browser

```sh
pnpm verify:e2e
```

After cold replay, the harness checks these integrations:

- The `petrus` CLI drives a SQLite daemon over a Unix socket. It submits an order, approves it and checks the published token.
- The harness builds the Control Panel and starts the sidecar. It calls all six MCP tools over standard input and output.
- The [PR readiness workflow](../examples/pr-readiness/README.md) runs a local check in a temporary Git repository.
  The harness waits for the Git sensor to record the baseline before it commits a failing check.
  It kills the sidecar with `SIGKILL` and checks that the restart preserves tokens and pending operations without duplicate dispatches.
- A temporary `agentapi` executable logs calls and returns conversation IDs. The harness commits a fix and supplies agent results through MCP.
  No live agent or Antigravity editor participates.
- Chromium waits for the live feed, checks that approval appears without a reload and opens Live Canvas.
  It selects **Publish report**. The harness matches the local report's single marker to the instance, completed firing and fixed commit.
- A third commit triggers the Stop hook checks. The hook must continue once and alert on the next stop.
  Missing or stale sockets must allow the stop.
- The harness installs the plugin in a temporary directory and runs its doctor.
  It checks external commands on `PATH` and in a simulated consumer's local binaries.

## Evidence and diagnostics

Require exit code zero and the correct final line:

- Focused: `[E2E] PASS: formal CLI and cold playback only`
- Full: `[E2E] ALL 6 ENTRY POINTS VERIFIED CLEANLY`

In the `[Cold frame]` JSON, `reads` must contain only `seq` and `engineCalls` must be zero.
`seekMs` and `bytes` are measurements, not limits.

To retain evidence, use a fresh screenshot directory:

```sh
pnpm verify:e2e --keep-temp --screenshots reports/e2e
```

`--screenshots` overrides `PETRUS_E2E_SCREENSHOT_DIR`. Without either, screenshots stay in the temporary directory.
The cold check writes `04-cold-dispatch.png` first. The live checks write `01-needs-you.png`, `02-live-canvas.png`
and `03-after-publish.png`. A failed run can leave partial screenshots. Save the command, exit code and terminal output with them.

- Startup timeout: read the child error output. The harness waits for startup JSON from the daemon and sidecar on system-assigned ports.
- Later timeout: use the named condition to identify the missing event. Check the retained SQLite databases, `agentapi-calls.jsonl` and local report as available.
- Browser error: check the failing `agent-browser` command and the browser cache for the current user.

## Reset

By default, the harness removes its temporary directory even on failure.
With `--keep-temp`, find the retained path after `[E2E] Keeping temporary directory:` in the startup output.
Remove only that run's retained directory and screenshots after inspection. Rerun the same command for fresh state.
The full run also replaces the ignored Control Panel build in the checkout.

## Native Pi Roam plugin

Run `pnpm roam:verify` separately from the commands above. This check uses Node's test runner,
Pi Roam's public test server and Chrome or Chromium. Set `CHROMIUM_BIN` to the executable if Pi cannot find it.
It does not need `agent-browser`, a live Pi installation, model credentials or GitHub access.

The script packs a new plugin directory, runs Pi's plugin check, then runs the packed tests with a temporary
home. It checks tool permissions, recovery, the live pane in Chromium, the review and homelab examples,
and replacement of the plugin's facets. Require exit code zero, no plugin findings and no skipped tests.
The [plugin guide](../packages/pi-roam/README.md) describes the supported execution modes.

## Local plugin development

Run `pnpm roam:demo` for an interactive draft. Only the demo needs a visible window. Use `pnpm roam:verify` for headless tests.
The upgrade test loads two execution versions in one session and leaves a decision open across a worker restart.

1. Run `pnpm roam:deploy` to verify the candidate and move that build to `~/.local/share/petrus/current`.
2. On first use, choose **Plugins**, **Add plugin**, enter the printed folder and enable **Petrus**.
3. After later deployments, check all pending changes. Wait for active calls to finish. Choose **Apply**.
4. Check the Plugins page for errors. Open **Petrus** from the session add menu and try the draft in the plugin guide.
5. To restore the last build, run `pnpm roam:rollback` and apply again. Data stays in Pi. Older runs can resume if their execution version matches.

Do not edit deployed files or apply during a swap. If a process stops between renames, inspect `~/.local/share/petrus/.deploy`
before trying again. Its `old` folder can hold the last working build.
