# Petrus

Ask the main agent in a Pi Coding session to check and start a workflow. Open **Petrus** beside the chat to
inspect the run and make decisions. The session stores each definition and its runs in Pi Durable.

## Try a human decision

A draft needs a person's approval. This workflow records the choice without publishing anything.
With Petrus and Code Mode enabled, ask the main agent to run this JavaScript in Code Mode:

```js
const source = `net draft
(ready) -> [review]
handler [review]
  variant approve: -> (approved)
  variant revise: -> (changes)
marking initial (ready) <- ()
final (approved), (changes)
invariant "one draft" (ready) + [review] + (approved) + (changes) = 1`;
const play = `net "workflow.pnet"
reserve [review]
expect (approved) empty
complete [review] approve
expect (approved) count 1
expect quiescent`;
const bundle = {
  source, plays: [play], startLimit: 1,
  bindings: { review: { driver: "human", config: { prompt: "Approve this draft?" } } }
};
const report = await tools.petrus__check({ bundle });
if (!report.passed || report.inconclusive) return report;
const saved = await tools.petrus__define({ bundle });
if (!saved.definition) return saved;
return await tools.petrus__start({ definition: saved.definition, request: "draft-review" });
```

The `.play` text simulates approval. In the live run, `[review]` takes the token from `(ready)` and waits.
The start call returns a `run` ID before the person decides.

1. In the session's add menu, choose **Petrus**. Select the ID under **Run** and open **Pending**.
2. Read the prompt. Choose **approve** or **revise**. Only a person with Send permission can decide. Buttons show the actual variant before any custom label.
   The only way past a human decision is to choose a variant.
   If you're looking at an earlier frame, select **Go live** first.
3. Under **Node**, expand **About this recording**. The committed marking (tokens by place) should show
   one token in `approved` or `changes`. The live history is bounded and can have gaps.

The main agent can call `await tools.petrus__list({})` to find the run, then `await tools.petrus__inspect({ run })`
to read its marking, pending operations, reports and start budget. An idle scheduler can still have a pending decision.
Retry a start from the same conversation with the same definition and request to recover its run ID.
Use a new request for a new run. Reusing a request with a different definition fails.

## Check a workflow before starting it

Put the text of the entry net in `source`. Petrus calls it `workflow.pnet`. Map relative module names to their
text in `modules` and supply each play as a string in `plays`. Bind each consuming handler by its full name,
such as `code.review`. Give each human choice a separate variant that accepts `null`.
`startLimit` caps internal starts per run (1 to 10,000, default 500).

Keep sensitive data out of bundles, including prompts, tokens, scripts and plays. Petrus saves the whole JSON
bundle (up to 256 KiB). Use references instead of private evidence in reports.

For a new workflow, replace everything after the check with `return report;` for the first pass.
Both `petrus__check` and `petrus__play` check the net and bindings and simulate all supplied plays
without running the handlers.
Review `diagnostics`, `bindingError`, `noArrivals`, `scenario` and each entry in `plays`.

- `passed: false`: fix the reported errors or failing plays and check again.
- `passed: true` and `inconclusive: false`: ready to define. Review the prompts, targets and effects before starting.
- `passed: true` and `inconclusive: true`: a warning remains, for example because the search hit its limit.
  Review what remains unproved. Only if you accept it, call `await tools.petrus__define({ bundle, acknowledge: true })`.
  Acknowledgment cannot override a failure.

Only `petrus__define` saves a version. Start it with the returned `definition`. Editing a file later does not
change a run. If workers are still registering, retry the start in a new Code Mode call.

## Adapt the repository examples

### Review one pull request revision

In `examples/roam-workflows/review/`, capture `workflow.pnet`, the modules `target.pnet`, `lens.pnet` and
`ci.pnet`, and all three plays. Parse `examples/roam-workflows/review/bindings.json` into `bindings`.
Set `startLimit: 10`. Replace the example commit in both `target.pnet` and `workflow.pnet` with the same full ID.

Replace each agent's `config.conversationId` with a string ID from the current session. Use the root conversation
(`(await tools.petrus__capabilities({})).conversation` in the main agent) or an existing active subagent.
Pi can prepare a fresh or forked subagent first. Petrus does not spawn agents or target specialists in other sessions.

The repository probe checks for a repository in the root conversation's folder. It does not verify the commit. If Pi cannot detect a repository, the probe returns `undetected`, which blocks approval.
Each target must follow its prompt and call `await tools.petrus__report({ run, operation, variant, value })`.
Include `summary` and an `artifact` reference in the call to share evidence.
A chat reply alone leaves the operation pending. Read **Reports and artifacts** before choosing a response.
Compare the destination head to the reviewed commit. Choose **changed** if they differ or you cannot verify it.
The workflow proposes a manual action. It has no automatic step to post a review, edit code or start a build.

### Coordinate two homelab sessions

Follow `examples/roam-workflows/homelab/README.md` in two sessions of one project. Start `check.pnet` in the
inspection session. In maintenance, capture `workflow.pnet` with `inspection.pnet` and `window.pnet`, the text of
`scenario.pnet` in `scenario` and `maintenance.play` in `plays`.

A source transition has no incoming arcs. A workflow with a source needs a finite scenario (`marking initial`
lines and an optional `final`) and a passing play that fires or completes a source on `workflow.pnet`.
The scenario adds tokens for analysis only. Without an inspection report, `window.record` cannot fire.
This explains why `noArrivals` can report a dead transition even when the overall check passes.
A finite scenario does not prove that every sequence of arrivals is safe.

In **Project runs**, share the maintenance run with the inspection session and allow `inspection.report` from
the inspection run. The operator sends the report. Sharing alone does not deliver it or verify the inspection.
If an owner is offline, the pane reports it unavailable. Pi may reconnect a dropped link to a new worker.
The new worker cannot accept the old request. Inspect again and retry the same report if necessary.

## Grant a stored script

Only a model can call Pi Roam 1.12.0's built-in Code Mode. Petrus cannot run it independently.
A `script` binding needs `config` fields `target` (a conversation ID as above), `code`, `allowedTools` and
`timeoutMs`. The script reads `input.binding` and returns `{ variant, value }`. Petrus checks each nested call
against the target's current tools. Scripts cannot call Petrus, Code Mode or the built-in subagent tools.

1. A person reviews the target, operation, input, code, allowed tools and timeout in the live pane.
   Check what each tool can do, including indirect effects. Select **Grant** for this operation only.
2. The grant does not start the script. Ask the target agent to call `await tools.petrus__execute({ run, operation })`
   with the displayed IDs. The operation has a 15-minute deadline. Only one script can run per session at a time.
   Limits per script: 30 seconds, 64 MiB of heap, 32 allowed tool names, 32 nested calls and a 64 KiB JSON result.
3. If execution stops after a claim, an outside effect may already have happened. Inspect the destination before
   taking further action. Petrus does not restore the grant or replay the script.

## Use a local build

In the Petrus repository, run `pnpm roam:demo` for a temporary draft session with scripted replies.
For your own Pi, run `pnpm roam:deploy`. In **Plugins**, add the printed folder and turn on **Petrus**.
On later deployments, check pending edits before **Apply**. It loads changes to other plugins too.
`pnpm roam:rollback` swaps the last two builds. Apply again. This does not undo data or actions.

An incompatible run stays listed but cannot resume. Define the workflow again and start a new request.
Compare `executionVersion` in `petrus__capabilities` and `petrus__list`. Before replacing a worker, let active calls finish.

## Try the packed plugin in isolation

From the repository root after `pnpm install`, run `pnpm roam:verify` to pack and check a temporary copy.
The tests use a temporary home and a scripted model. The browser test needs Chrome or Chromium
(set `CHROMIUM_BIN` if necessary).

For an interactive session, give Pi Roam 1.12.0 its own data and plugin directory. Pack into a new folder
rather than linking the source workspace. Petrus defaults to off.

```sh
roam=packages/pi-roam/node_modules/.bin/pi-roam
trial=$(mktemp -d /tmp/petrus-roam.XXXXXXXX) &&
  pnpm roam:pack "$trial/plugins/petrus" &&
  "$roam" start --dir "$trial" --port 0 &&
  "$roam" plugin on henriquebastos.petrus --dir "$trial"
```

Keep the owner link private. Use a test project and a model you trust. A separate data directory does not
restrict access to machine tools. When finished, run `"$roam" stop --dir "$trial"` in the same shell.
