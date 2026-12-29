# Petrus TS

Petrus runs coloured Petri nets as durable programs. A host delivers outside events to source transitions.
Sources have no incoming arcs. A batch fires in order in one commit.
A scheduler then reserves consuming inputs in a separate commit. Read arcs require tokens without taking them.
Inhibitor arcs require tokens to be absent. Both tests apply only at reservation.
For each firing, a coordinator starts an owned task and waits for it to finish before committing the outputs.
The viewer can show each revision without running the net again.
It runs on Pi Durable (`@earendil-works/pi-durable`), the durable task and document
library of [Pi](https://github.com/earendil-works/pi). The [Python Petrus](https://github.com/henriquebastos/petrus)
is a separate implementation; nothing is ported from it.

## Status

Early, not released. `petri-net` has coloured nets, bindings with input arc expressions, Jensen steps and
selection policies. `runtime` runs net instances on Pi Durable 1.12.0: source events, owned native execution,
task-defined cancellation and sleeps, terminal result settlement, and a durable limit on internal starts.
The clock is a seam. Examples run on it, with count budgets for scale. Every quality gate has a planted defect
in `fixtures/` and a test in `test/gates/` that shows the gate still fails on it.

Known limits are in the "Limits" sections of the package docs. The open work and the design proposals are the
[GitHub issues](https://github.com/henriquebastos/petrus-ts/issues) of this repository.

The [Pi Roam plugin](packages/pi-roam/README.md) lets people and agents check and run nets beside chat.
Try the [review](examples/roam-workflows/review/README.md) or [two-session maintenance](examples/roam-workflows/homelab/README.md) example.

## Packages

| Package | Role | May import | Docs |
| ------------------- | ------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------- |
| `@petrus/petri-net` | A coloured Petri net: places, bindings, firing. Pure. | nothing | [README](packages/petri-net/README.md), [spec](packages/petri-net/docs/spec.md) |
| `@petrus/net-analysis` | State spaces and proofs: bounds, deadlocks, dead transitions, invariants. Pure. | `petri-net` | [README](packages/net-analysis/README.md) |
| `@petrus/net-text` | The `.pnet` text format: parse, errors at a line and column, CEL guards and arc expressions, lowering, print. Pure. | `petri-net`, `@marcbachmann/cel-js` | [README](packages/net-text/README.md) |
| `@petrus/net-play` | The `.play` scenario format: fire, inject and expect steps on a `.pnet` net; `pnpm net-play`. Pure. | `petri-net`, `net-text` | [README](packages/net-play/README.md) |
| `@petrus/net-check` | Checks a `.pnet` file: proofs as findings at its lines; `pnpm net-check`. Pure. | `petri-net`, `net-analysis`, `net-text`, `net-play` | [README](packages/net-check/README.md) |
| `@petrus/runtime` | Net instances on Pi Durable: sources, steps, handlers. | `petri-net`, Pi Durable, Chord, pi-schema | [README](packages/runtime/README.md), [spec](packages/runtime/docs/spec.md) |
| `@petrus/drivers` | Extensible Pi Durable drivers (`agent`, `human`, `shell`, `delay`), `PendingOpsDoc`, `ArtifactStore`. | `petri-net`, `net-text` types, `runtime`, Pi Durable, Chord, pi-schema | [README](packages/drivers/README.md) |
| `@petrus/net-view-model` | Display data, net projection, marking inspection and change. | `petri-net`, pi-schema | [README](packages/net-view-model/README.md) |
| `@petrus/net-layout` | Automatic node placement and arc routes. | `net-view-model` types, ELK | [README](packages/net-layout/README.md) |
| `@petrus/runtime-replay` | Replay from individual net revisions. | `petri-net`, `net-view-model`, `runtime` types | [README](packages/runtime-replay/README.md) |
| `@petrus/net-viewer-react` | Canvas, rail, replay and live controls. | `net-view-model`, React, React Flow | [README](packages/net-viewer-react/README.md) |
| `@petrus/pi-roam` | Native session worker, project sharing and side pane. | Net, analysis, text, check, play, runtime, drivers, replay, view, layout, Pi Roam, pi-schema, React | [README](packages/pi-roam/README.md), [spec](docs/roam/spec.md) |
| `@petrus/host` | Portable SQLite/Chord v2 host, ingress sensors, Pi adapter, `petrus` CLI. | `petri-net`, `net-text`, `net-check`, `net-play`, `runtime`, `drivers`, `net-view-model`, `runtime-replay`, Pi Durable, Chord, pi-schema | [README](packages/host/README.md) |
| `@petrus/antigravity` | Antigravity plugin bundle, Sidecar Web UI, MCP server, `Stop` hook. | `petri-net`, `net-text`, `net-view-model`, `net-layout`, `net-viewer-react`, `runtime`, `runtime-replay`, `drivers`, `host`, Pi Durable, Chord, pi-schema, React | [README](packages/antigravity/README.md) |

`examples/comment-replies` is a host app on these packages: GitHub webhook deliveries in, delivery keys, Durable's
JSONL storage. See its [README](examples/comment-replies/README.md). `examples/classics` runs nets from the
literature with handler transitions and checks each net's invariant at every commit. See its
[README](examples/classics/README.md). `examples/markdown-chat` is a chat with an assistant in one Markdown file:
a net whose handler transitions read the file, ask a Durable conversation and write the answer back. See its
[README](examples/markdown-chat/README.md).
The [PR review demo](examples/pr-review/README.md) adopts new commits during a scripted review and skips revisions
superseded before selection. Its recordings use the same viewer as the classical nets. Its `petrus review` command
monitors one GitHub pull request with that net and, when asked, publishes the reviews.
An example imports packages only through their root, and no package imports an example.

## Commands

Requirements: Node 26.15.1 (`.node-version`), pnpm 11.5.2 (`npm install -g pnpm@11.5.2`) and git.
`pnpm install` needs the npm registry: it fetches the `@earendil-works/*` 1.12.0 packages.

```sh
pnpm install
pnpm check         # parallel static checks; Biome and ESLint scope to files changed against origin/main
pnpm check:all     # parallel static checks across the whole repository
pnpm verify        # static checks, tests with coverage, Fallow audit, and gate tests
pnpm roam:demo     # try a draft decision in a temporary Pi with visible Chrome
pnpm roam:verify   # load a packed plugin in temporary Pi Roam sessions with Chromium and scripted agents
pnpm roam:pack     # build a new plugin directory
pnpm roam:deploy   # verify and promote a local folder build without calling Apply
pnpm roam:rollback # swap the previous and current folder builds without changing data
pnpm verify:e2e    # separate end-to-end checks with Chromium, SQLite and local Git
pnpm test          # unit and property tests with coverage
pnpm test:evicting # runtime, drivers, and host tests with documentRetentionMs: 0
pnpm test:gates    # planted defects: each gate must still fail on its fixture
pnpm mutate:changed # diff-scoped Stryker mutation testing, report in reports/mutation/changed.{html,json}
pnpm periodic      # full Stryker mutation testing, report in reports/mutation/
pnpm scale         # time two classical nets at larger sizes (examples/classics/docs/scale.md); not in verify
pnpm format        # format code with Biome and fix Markdown with markdownlint
```

See [End-to-end verification](docs/verification.md) for browser setup, the cold replay check and failure diagnostics.

`pnpm check` runs, in parallel (`scripts/check.ts`): Biome format check, browser portability smoke check
(`esbuild`), incremental `tsc` 7 on each package and on the tests, ESLint, dependency-cruiser with the entry-graph
budgets in one pass, the api-extractor reports, knip, markdownlint, and the docs check. Locally, Biome, ESLint,
browser-smoke, and docs TypeScript compilation scope to files changed against `origin/main`; `pnpm check:all`
(and `CI`) checks every file.

`pnpm verify` (`scripts/verify.ts`) runs `check:all`, `vitest run --coverage`, `fallow audit` (config in
`.fallowrc.json`) reusing that coverage file, and `test:gates` reusing the same coverage file.
`.github/workflows/ci.yml` runs `scripts/run-isolated.sh pnpm verify` and `scripts/run-isolated.sh pnpm test:evicting`
on pushes and pull requests to `main`, plus PR-only `pnpm mutate:changed`. Fallow fails when a change brings a function in
`packages/*/src`, `examples/*/src`, or `examples/*/viewer` to CRAP 10 or more, and when duplication exceeds 0.1% of
the code. knip and dependency-cruiser cover dead code and architecture, so the audit skips those parts. There are no
git hooks; run `pnpm check` while iterating and `pnpm verify` before pushing.

`pnpm mutate:changed` (`scripts/mutate-changed.ts`) runs diff-scoped Stryker via its JS API with `incremental: false`
and isolated `reports/mutation/changed.{html,json}` outputs. With no arguments it compares the working tree against
`merge-base(origin/main, HEAD)` (falling back to `main`); pass `<base>` for working-tree diffs against
`merge-base(<base>, HEAD)`, `<base> <head>` for clean commit ranges, or `--validate-report <htmlPath> <jsonPath>`
to validate any Stryker HTML and JSON report pair.

`pnpm periodic` runs StrykerJS on the `src` of `packages/petri-net`, `packages/net-analysis`, `packages/net-text`,
`packages/net-play`, `packages/net-check` and `packages/runtime`. It fails below a mutation score of 100: each surviving mutant needs a test, or a reasoned Stryker disable comment when it is equivalent.
It runs 3 workers (`concurrency` in `stryker.config.json`): with Stryker's default of one less than the cores, each
worker with its own Vitest pool, the load passed 50 on 11 cores and tests timed out before their assertions failed.
It keeps an incremental file in `reports/mutation/`, which git ignores. A full run, as on a fresh clone, takes about
30 minutes on 11 cores; a later run tests only the mutants that a change affects, in about a minute.
In an orb, `.agents/setup` keeps that file current in the project snapshot, 10 minutes of Stryker per setup at most.

## TypeScript versions

`tsc` is TypeScript 7 (package `@typescript/native`). The `typescript` package is an alias of TypeScript 6
(`@typescript/typescript6`), because typescript-eslint, dependency-cruiser and the Stryker TypeScript checker need
the compiler API, which TypeScript 7.0 does not have. api-extractor 7.60 bundles its own TypeScript 6.
Remove the alias when those tools support TypeScript 7.1.

## Documents

- [AGENTS.md](AGENTS.md): how to change this repository safely, and which doc to read for each topic.
- [docs/style-guide.md](docs/style-guide.md): the code rules that no tool checks.
- Each package has a README and docs in its `docs/` folder; the package table above links them.
  `AGENTS.md` lists each doc by topic.
