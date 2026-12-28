# Agent instructions

Read `README.md` first. Then read the doc for the topic you change, in full:

| Topic                                                 | Read                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Colour sets, bindings, markings, firing, validation   | `packages/petri-net/docs/spec.md`                                                            |
| Steps of a net, selection policies, allocation        | `packages/petri-net/docs/steps.md`                                                           |
| State spaces, proofs: bounds, deadlocks, invariants   | `packages/net-analysis/README.md`                                                            |
| The `.pnet` text format, its errors and lowering      | `packages/net-text/README.md`                                                                |
| CEL guards and output expressions in a `.pnet` file   | `packages/net-text/docs/expressions.md`                                                      |
| Checking a `.pnet` file, findings, `pnpm net-check`   | `packages/net-check/README.md`                                                               |
| Plays: scenarios of a net, `pnpm net-play`            | `packages/net-play/README.md`                                                                |
| Enqueues, commits, steps, crashes, concurrency        | `packages/runtime/docs/spec.md`                                                              |
| Handler transitions, operations, handler tasks        | `packages/runtime/docs/handlers.md`                                                          |
| Delayed results, Durable sleeps                       | `packages/runtime/docs/delays.md`                                                            |
| Host aborts into the `aborted` variant                | `packages/runtime/docs/aborts.md`                                                            |
| Faulted tasks, bugs in a stored instance              | `packages/runtime/docs/broken-instances.md`                                                  |
| A host app: request ids, the edge, a Harness, storage | `examples/comment-replies/README.md`                                                         |
| Classical nets with handlers and their invariants     | `examples/classics/README.md`                                                                |
| A workflow net with cancellation                      | `examples/classics/docs/order-process.md`                                                    |
| Scale runs, count budgets                             | `examples/classics/docs/scale.md`                                                            |
| A chat in one Markdown file: file and assistant seams | `examples/markdown-chat/README.md`                                                           |
| Code style                                            | `docs/style-guide.md`                                                                        |
| A lint, type, dependency or test gate                 | the config file and its comments, the gate test in `test/gates/`, its fixture in `fixtures/` |

## Communication

- Technical prose only: short and direct.
- No emojis and no filler anywhere (chat, docs, commits, issues, PRs, or code).
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Open every trace with a one-sentence scenario, avoid invented abbreviations (`P1`, `r1`), and show only the relevant data fields and concrete side effects using either:
  - a **state table** (steps, who/event, relevant fields, side effects/return), or
  - a **book-style annotated code trace** (one continuous snippet with boundary type annotations and inline `// ->` comments for outputs and side effects).
- Never use bare sequential acronyms as shorthand in docs, handoffs, or chat; state what each rule or topic is
  about in plain words.
- When a requirement, contract, or edge case is ambiguous, stop and ask instead of choosing an interpretation
  silently.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.
- When reviewers report while others are still reviewing, do not relay findings piecemeal. Wait until every report is in, then give one combined report.

## Design rules

- Use Pi Durable for storage, tasks, sleeps and aborts. Do not build a runner, a queue or a store of your own.
- Use the words and the structure of the Petri-net literature (Jensen, van der Aalst) where Petrus need not differ.
- Test a new runtime feature on a classical net in `examples/classics` before an application uses it.
- Build primitives first. A net is plain data. The text formats, `.pnet` (`packages/net-text`) for nets and `.play`
  (`packages/net-play`) for their scenarios, exist because agents write nets and need errors at a line to correct
  them. A net file lowers to that data; code never needs it.
- Keep each module pure where it can be, simple, and with one job. The imports form a tree with no cycles.

## Done means green

- Run `pnpm check` while iterating and `pnpm verify` before you say a change is done. Report the result.
- For end-to-end checks, read [docs/verification.md](docs/verification.md) before running or diagnosing `pnpm verify:e2e`.
- `.github/workflows/ci.yml` runs isolated `pnpm verify` and `pnpm test:evicting` on pushes and pull requests to
  `main`, plus PR-only `pnpm mutate:changed`. There are no git hooks.
- A behaviour change comes with a test that fails without it. Prefer a fast-check property when a rule holds for all inputs.
- Run `pnpm format` to format. Do not format by hand.
- A change to a package's public API fails `lint:api`. If the change is intended, run `pnpm lint:api --update` and commit the report diff in `packages/*/api/`.
- Follow the serial package loop using the prompts in `.agents/prompts/`:
  [architect](.agents/prompts/architect.md) ->
  [package-builder](.agents/prompts/package-builder.md) -> `pnpm check` ->
  [deslop](.agents/prompts/deslop.md) -> `pnpm verify` ->
  [adversarial-reviewer](.agents/prompts/adversarial-reviewer.md) (`oracle` Neon High and Codex `gpt-6.3-astra`
  `xhigh`) -> fixes and quoted gate-test citations in the spec -> `pnpm verify` -> human sign-off before commit.
- Run `pnpm mutate:changed` on changed core packages (or `pnpm periodic` for a full run, break score 100) after
  changing core `packages/*/src` listed in `stryker.config.json`, and read surviving mutants.

## Docs

- Docs describe the code as it is now. Change a doc in the same commit as the code it describes; delete text that
  is no longer true. Open work lives in GitHub issues (`gh issue list`); read the issue first and close it from
  the commit that does it.
- Keep normative specs (docs/spec.md, `docs/<feature>/spec.md`, `packages/*/docs/spec.md`) free of build plans and
  review logs. Active handoff.md files hold the temporary serial build order and review summary;
  [docs-auditor](.agents/prompts/docs-auditor.md) deletes handoff.md after final package sign-off.
- Put a reason close to the code: a failing test first, then a tool error, then a comment at the setting.
- A spec names the test that proves each invariant as a path and quoted test title.
- Checked Markdown stays at or below 1,500 words (except active handoff.md). `scripts/check-docs.ts` (run by
  `pnpm check` and `pnpm verify`) checks words, outside-repo text, repo containment, paths (skipped on
  handoff.md and `.agents/prompts/`), strict citations, and fenced `ts` blocks. It ignores docs/spec.md and
  `docs/<feature>/spec.md`, while `packages/*/docs/spec.md` stay checked.

## Rules that are easy to break

- `fixtures/` holds planted defects. Each file must keep failing its gate. Do not fix, format or lint-clean it.
  When you change a gate config, update the fixture and its expected output in the same change.
- `packages/petri-net` stays pure: no Node builtins, no npm packages, no time, no randomness. It must run anywhere.
- Code in `packages/*/src` gets time, timers and randomness from injected seams, never from `Date`, `setTimeout` or
  `Math.random`, so tests and simulations control them.
- Import another package only through its root (`@petrus/petri-net`), and only from a lower layer.
- Every `eslint-disable` and `@ts-expect-error` has a reason on the same line, after `--`.
- Parse untrusted input with a schema of `@earendil-works/pi-schema`, the schema library Pi uses. `scripts/json.ts`
  has `parseJson`. Do not cast it with `as`, and do not add a second schema library. Its objects are closed;
  open one (`{ open: true }`) only for a value of which the code reads a part, such as a tool's output.
- Tests pass typed fakes in; do not use `vi.mock`.
- Commit messages say why. Do not push or rewrite history without approval.

## Tool choices

Each was tried against the planted defects. Do not change one without a new trial: run the new tool on `fixtures/`
and the gate tests, and put the result as a reason at the setting.

- Keep ESLint with typescript-eslint; do not move to oxlint. oxlint matches the fixtures only through its alpha JS
  plugin interface, it obeys `oxlint-disable` comments (a new bypass), and the eslint-comments plugin crashes under it.
  It saves about 1.4 s. Revisit when oxlint JS plugins are stable.
- Keep Vitest 4.1. StrykerJS vitest-runner 10 builds test filters that Vitest 5 does not match, so every mutant
  runs no test and survives with exit code 0. `test/gates/mutation.test.ts` fails if this comes back.
- Keep Fallow for CRAP and duplication; do not add crap-score. crap-score exits 0 at CRAP 72 and cannot scope to
  changed code. Fallow's dead-code and architecture checks stay off: knip and dependency-cruiser find more.
  Fallow's 0.1% duplication limit is a share of the whole project; lower it when the code passes about 60k lines.
- Do not add type-coverage. ESLint already fails `as any`, and its strict mode fails library defaults.
- Do not format Markdown with Biome. Its formatter removes the blank line before a list, which markdownlint requires.
- Keep `exactOptionalPropertyTypes`. It goes beyond Pocock's recommended flags; it found real defects in another project.
