# Quality workflow specification

Status: Accepted for implementation (owner rulings folded). Normative.

## Problem

Core packages (`petri-net` through `runtime`) landed in small, reviewed slices with local gates and 100% mutation
testing. Commit `d32a4b4` ("Wave 3") landed 254 files (+61,047 lines) across `drivers`, `host`, `antigravity`, and
`pr-readiness` in one commit.

Recent CI work (`0c7dbbc` through `ed3935c`) removed Husky git hooks, replaced serial scripts with parallel
`pnpm check` / `pnpm check:all` (`scripts/check.ts`) and unified `pnpm verify` (`scripts/verify.ts`), trimmed
`package.json` to 13 scripts, added `.github/workflows/ci.yml` running `pnpm verify` on `ubuntu-latest` with Node
`26.15.1` and SHA-pinned Actions, and stripped `FALLOW_AUDIT_BASE` and `GIT_*` in sandboxed gate runs
(`test/gates/tools.ts`).

Six gaps remain:

- `pnpm test` inherits the developer shell environment, uses Vitest's 5-second default timeout, and never runs
  Pi Durable with `documentRetentionMs: 0`.
- `scripts/check-entry-graphs.ts` uses `dependency-cruiser` with `doNotFollow: { path: "node_modules" }`, so a
  transitive npm dependency can statically import a Node builtin inside a browser-portable package undetected.
- Full `pnpm periodic` takes 30 to 50 minutes cold; no diff-scoped mutation command exists for local branches or
  pull requests.
- `.github/workflows/ci.yml` runs only `pnpm verify` without the isolated shell runner, cache eviction pass, or
  pull-request diff-scoped mutation check.
- `pnpm-workspace.yaml` commits `minimumReleaseAgeExclude` without committing `minimumReleaseAge`.
- Multi-model adversarial review, fresh-context simplification, and serial package sign-off are not codified.

## Terms

- **Normative spec (`spec.md`)**: Living architectural contract, invariants, footguns, and non-goals for one scope.
  Holds no temporary review records or build plans. Larger scopes split into narrower feature specs (`docs/spec.md`
  and `docs/<feature>/spec.md`), not arbitrary section splits. Each invariant names the test that proves it as
  `` `path` "test title" `` once implemented.
- **Ephemeral handoff (`handoff.md`)**: Temporary build order and review summary for one milestone (revises the
  current `AGENTS.md` rule prohibiting in-repo plans). Deleted after final sign-off.
- **Quality gate**: Mechanical check enforced by `pnpm check`, `pnpm verify`, `pnpm periodic`, or CI.
- **Planted defect and gate test**: A deliberately broken file in `fixtures/` paired with a test in `test/gates/`
  asserting exact findings, or a behavioral gate test in `test/gates/` asserting live failure behavior when a check
  operates on process environment or orchestration rather than static files.
- **Trust boundary**: Code accepting untrusted input (wire, disk, CLI, or user schemas), parsed with a schema of
  `@earendil-works/pi-schema` (`parseJson` in `scripts/json.ts`), as required by `AGENTS.md`.
- **Browser-portable package**: One of the 11 packages barred from reaching Node builtins: `petri-net`,
  `net-analysis`, `net-text`, `net-play`, `net-check`, `runtime`, `drivers`, `net-view-model`, `net-layout`,
  `runtime-replay`, and `net-viewer-react`.
- **Cache eviction pass**: Running tests with Pi Durable `documentRetentionMs: 0` so unobserved documents drop from
  memory after a microtask sweep and reload from storage on next access.
- **Mutation testing**: Modifying source code automatically (creating mutants) and running tests to prove at least
  one test detects each change. Stryker's `mutationScore` excludes `RuntimeError` as invalid and yields `NaN` on
  zero valid mutants, so explicit allowlist status checks are required alongside reporting `Timeout` and
  timeout-killed mutants separately.
- **Diff-scoped mutation**: Running Stryker via its JavaScript API on changed and affected core packages with
  `incremental: false` and separate report output paths.
- **CRAP score**: Change Risk Anti-Patterns, combining branch complexity with uncovered lines. Fallow fails changed
  functions at CRAP 10 or above (`maxCrap: 10`), aligned with ESLint's `complexity <= 5`.
- **Simplification pass (`.agents/prompts/deslop.md`)**: Fresh-context review before final verification that strips
  speculative abstractions, redundant in-memory guards, and unnecessary `JSON.stringify` memo/equality keys where
  behavior is provably equivalent, while preserving `complexity <= 5`, `maxCrap: 10`, canonical JSON encodings,
  serialized-output tests, public `Result` checks, and storage/schema validations.

## Non-trivial mechanisms

### 1. Pi Durable cache eviction (`documentRetentionMs: 0`)

**Problem**: Pi Durable 1.11.0 keeps loaded documents in memory for 600,000 ms by default and does not read
`PI_DURABLE_DOCUMENT_RETENTION_MS`; `Harness.open` reads `options.settings.documentRetentionMs` and silently falls
back to 600,000 ms on invalid values. Eviction at `0` runs via `queueMicrotask` (bypassing `setTimer`), skips
observed documents and uncommitted writes, and does not clear `@petrus/runtime`'s separate 8-entry
`NetInstanceCache`.

Scenario: A runtime test runs with `PI_DURABLE_DOCUMENT_RETENTION_MS=0` before and after wiring `settings`.

```ts excerpt
// Before wiring: Harness.open receives no settings object.
await Harness.open(storage, { models, registry, now: clock.now }, context);
// -> Uses 600_000 ms retention; unobserved documents stay cached for the whole test.

// After wiring: readRetentionEnv rejects invalid non-empty values and forwards valid integers.
const retentionMs = readRetentionEnv(process.env.PI_DURABLE_DOCUMENT_RETENTION_MS);
await Harness.open(
  storage,
  { models, registry, now: clock.now, ...(retentionMs !== undefined ? { settings: { documentRetentionMs: retentionMs } } : {}) },
  context,
);
// -> After the microtask sweep, unobserved documents drop and reload from Storage on next access.
```

**Solution**: Parse `PI_DURABLE_DOCUMENT_RETENTION_MS` strictly (empty/unset -> `undefined`; nonnegative safe
integer -> number; anything else -> throw) in `packages/runtime/test/disk.ts`, `packages/drivers/test/disk.ts`
(reused by `packages/drivers/test/sigkill-worker.ts`), and `packages/host/test/helpers.ts` (wiring
`documentRetentionMs?: number` on `OpenPetrusHostOptions` — updating `packages/host/api/host.api.md`, omitting
`settings` when `undefined`, validating nonnegative safe integer — and forwarding via `CliEnv.openHost` and
`runBin` in `packages/host/test/`). Add `test:evicting` to `package.json` running
`PI_DURABLE_DOCUMENT_RETENTION_MS=0 vitest run packages/runtime/test/ packages/drivers/test/ packages/host/test/`
**without `--coverage`** so it never clobbers `coverage/coverage-final.json` or substring-matches
`packages/runtime-replay`. Keep `pnpm test:evicting` standalone locally (not inside `scripts/verify.ts`) and run
it explicitly in CI.

**Necessary vs optional**: Strict parsing, no-coverage execution, and trailing `/test/` paths prevent silent
fallback, coverage loss, and unintended package selection. Wiring `examples/` or forcing `NetInstanceCache` to
`0` is out of scope.

### 2. Browser portability smoke check (`esbuild`)

**Problem**: `scripts/check-entry-graphs.ts` stops at `node_modules/`. A transitive npm dependency can import a
Node builtin undetected. Under `esbuild`, guarded literal imports (`try { require("node:fs") } catch {}`) also
bundle without failing while emitting external Node builtin references, and multi-entry build errors on symlinked
dependencies may omit the offending workspace entry point.

Scenario: `packages/drivers/src/index.ts` imports a transitive dependency that imports `node:fs` (directly or
inside a `try`/`catch` guard).

| Step | Event | Graph visibility | Result |
| --- | --- | --- | --- |
| 1 | `scripts/check.ts` runs `deps` (`scripts/check-entry-graphs.ts --with-rules`) | Stops at `node_modules/` | Exits 0; `node:fs` is unseen |
| 2 | `scripts/check.ts` runs `browser-smoke` (`scripts/check-browser-smoke.ts`) | Multi-entry `esbuild` (`platform: "browser"`, `metafile: true`) + external builtin check + per-entry attribution | Exits 1; names offending entry (`packages/drivers/src/index.ts`), dependency file, and `node:fs` |

**Solution**: Pin `esbuild` in root `devDependencies` within `@earendil-works/chord` 1.11.0's `^0.28.2` optional
peer range (published > 48 hours earlier). Import `esbuild` in `scripts/check-browser-smoke.ts`, bundle all 11
browser-portable entry points in one multi-entry ESM browser build with `write: false`, `metafile: true`, and zero
externals (`elkjs/lib/elk.bundled.js` bundles cleanly under `esbuild` 0.28.2). Fail on build errors or any emitted
external matching `node:module`'s `isBuiltin()`, attributing failures to the workspace entry, dependency file, and
builtin. Wire `"browser-smoke"` into `scripts/check.ts` (diff-scoped in local `pnpm check` via NUL-delimited,
deletion- and rename-aware git paths, keeping existing-file filtering only for Biome/ESLint arguments; always full
in `pnpm check:all`, `pnpm verify`, and CI) and register it in `knip.json` and `test/gates/check.test.ts`.

**Necessary vs optional**: Bundling through `node_modules` and checking `metafile` externals catches both unguarded
and guarded literal Node imports. Runtime-constructed dynamic imports (such as `"node:" + "fs"` in
`@earendil-works/pi-ai`) cannot be proved by static bundling.

### 3. Diff-scoped mutation testing (`scripts/mutate-changed.ts`)

**Problem**: Full `pnpm periodic` mutates 6 core packages (`petri-net`, `net-analysis`, `net-text`, `net-play`,
`net-check`, `runtime`) and takes 30 to 50 minutes cold. Naive CLI wrappers break on Stryker 10's positive-only
`--incremental` flag, report overwrites (`reports/mutation/mutation.{html,json}`), swallowed reporter write errors
in `BroadcastReporter`, `FileMatcher`'s `\`-to-`/` normalization and case-sensitive/dotfile matching,
`vitest.related: true` crashing on type-only files, `mutationScore` hiding `RuntimeError`, and cross-layer test
dependencies (higher-layer tests kill lower-package mutants).

Scenario: A developer edits `packages/runtime/test/handlers.test.ts` and adds an untracked
`packages/runtime/src/queue[1].ts`.

| Step | Invocation | Files mutated | Effect on `reports/mutation/` |
| --- | --- | --- | --- |
| 1 (broken CLI) | `stryker run --mutate ... --incremental=false` | None (exits 1) | Fails before running |
| 2 (safe JS API) | `new Stryker({ configFile: "stryker.config.json", mutate, incremental: false, vitest: { configFile: "vitest.mutation.config.ts", related: false }, htmlReporter: { fileName: "reports/mutation/changed.html" }, jsonReporter: { fileName: "reports/mutation/changed.json" } }).runMutationTest()` | `packages/runtime/src/**/*.ts` and `packages/petri-net/src/**/*.ts` | Writes verified `changed.{html,json}`; leaves `stryker-incremental.json` and `mutation.{html,json}` untouched |

**Solution**: `scripts/mutate-changed.ts` (`pnpm mutate:changed`) invokes Stryker's JS API with `incremental: false`,
`vitest.related: false` (without `allowEmpty: true`), and isolated `reports/mutation/changed.{html,json}` outputs:

- **Git isolation and cleanliness**: Strip git repository-selection variables (`GIT_DIR`, `GIT_WORK_TREE`, etc.)
  from git subprocesses, confirm the git worktree root equals `process.cwd()`, and validate revisions via
  `git rev-parse --verify --end-of-options <ref>^{commit}`. Working-tree mode (0 args: `origin/main` fallback
  `main`; 1 arg: `<base>`, no fallback) collects NUL-delimited `--no-renames` diff + untracked files. Commit-range
  mode (`<base> <head>`) requires `HEAD === <head>`, a completely clean working tree (`status --porcelain=v1 -z
  -uall` empty), no `skip-worktree`/`assume-unchanged` index overrides (`git ls-files -v -z`), and no git-ignored
  source/test files outside `.gitignore`'s exact generated/OS paths.
- **Target selection**: Export pure `selectMutationTargets`. Reject checkout paths with glob metacharacters,
  literal backslashes, Stryker-ignored path segments (dot-prefixed, case-insensitive `node_modules` or
  `*.tsbuildinfo`), and on-disk case mismatches across changed or tracked core sources (catching macOS
  `core.ignorecase=true` renames). Escape glob metacharacters (`[ ] * ? ( ) + @`) using bracket classes (never
  backslashes) and widen `{`, `}`, `!` to package `src/**/*.ts`. Expand any changed/added/deleted core test file to
  its own package plus all lower core dependencies. On root-config diffs (`rootInputs` from
  `scripts/mutation-inputs.ts`) or higher-layer test-only diffs, print a warning and skip (leaving full verification
  to manual `pnpm periodic --force` followed by `node scripts/mutate-changed.ts --validate-report
  reports/mutation/mutation.html reports/mutation/mutation.json`). Exit `0` without calling Stryker when targets
  are empty.
- **Report validation**: Delete stale `changed.{html,json}` pre-run; post-run validate the JSON report via
  `@earendil-works/pi-schema` (open structural schema covering consumed report fields) and verify non-empty HTML
  ending with `</html>`. Fail closed on any mutant status outside `Killed`/`Timeout`/`CompileError`/`Ignored`, any
  non-static `Timeout` with missing/empty `coveredBy`, or non-zero `process.exitCode` (allowing 0 valid mutants on
  type-only files). Expose `--validate-report <htmlPath> <jsonPath>` on `scripts/mutate-changed.ts` for manual full
  runs. Print `Timeout` and timeout-killed (`Test timed out`/`Hook timed out`) counts separately.

**Necessary vs optional**: The JS API, clean git isolation, glob/case guards, `vitest.related: false`, cross-layer
expansion, and allowlist status validation are necessary for soundness. Editing a test in `net-text` (2,551 of
5,914 mutants) still mutates that whole package; this command guarantees isolation and fast source-edit feedback,
not bounded latency on every test edit.

### 4. Documentation checker rules and TypeScript snippet compilation

**Problem**: `scripts/check-docs.ts` skips missing-path checks nowhere, `citationHolds` silently returns `true` for
unresolved or missing paths, `looksLikePath` rejects `../` relative citations (leaving existing `../test/...`
citations unchecked), and fenced `ts` snippets are not compiled.

**Solution**: Update `scripts/check-docs.ts` to:

- Ignore `docs/spec.md` and `docs/*/spec.md` completely (keeping existing package specs such as
  `packages/petri-net/docs/spec.md` and `packages/runtime/docs/spec.md` fully checked).
- Skip missing-path and word-limit checks on active `handoff.md` files (keeping outside-repo, containment, and
  strict citation checks).
- Skip missing-path checks under `.agents/prompts/` only (keeping word-limit, outside-repo, containment, and strict
  citation checks).
- Enforce strict citations and standalone repository-containment checks across all checked Markdown (including
  `.agents/prompts/` and `handoff.md`): support explicit relative paths (`./`, `../`, `.tsx`/`.jsx`) resolved from
  `dirname(file)`, reject any inline path or Markdown link resolving outside the repository root, and fail
  citations when a path-like token is unresolved or does not exist (avoiding duplicate errors when missing-path
  checks already report it).
- Compile fenced `ts` blocks (skipping compilation, not `// path` checks, on `ts excerpt`) in memory via aliased
  `typescript` (`npm:@typescript/typescript6@6.0.2`), reading `tsconfig.base.json` with `ts.readConfigFile`, setting
  `noUnusedLocals: false` and `moduleDetection: ts.ModuleDetectionKind.Force`, and resolving modules relative to each
  doc's workspace directory. Diff-scope snippet compilation in local `pnpm check` to `.md` or `tsconfig*.json`
  changes (full in `pnpm check:all` and `pnpm verify`).

**Necessary vs optional**: Package-relative module resolution, `ts.readConfigFile`, and standalone containment
checks are necessary for accurate snippet checking and dead-citation prevention. Tagging prose fragments as
`ts excerpt` keeps docs readable.

## Invariants

Each implementation package adds its exact `` `test/gates/<file>.test.ts` "test title" `` citations here before
final `pnpm verify`.

- **Gate verification**: Static-rule gates ship a planted defect in `fixtures/` and a gate test in `test/gates/`
  asserting exact findings. Orchestration and environment gates ship behavioral gate tests in `test/gates/`
  asserting live failure behavior.
- **Doc rules**: Checked Markdown stays at or below 1,500 words (except active `handoff.md`), avoids outside-repo
  references and path escapes, passes `markdownlint-cli2`, enforces strict test citations, and passes fenced `ts`
  compilation. `docs/spec.md` and `docs/*/spec.md` are ignored; `packages/*/docs/spec.md` remain checked;
  `handoff.md` skips missing-path and word-limit checks; `.agents/prompts/` skips missing-path checks only.
  Tests: `test/gates/docs.test.ts` "the docs of the real repository pass the docs check" and "the docs check reports
  each planted docs defect, in root docs and in package docs"; `test/gates/check.test.ts` "docsArgs compiles fenced
  TypeScript only on undefined, markdown, or tsconfig changes", "runs docs with fenced TypeScript compilation when a
  markdown file changed and skips it for non-doc changes", and "scripts/check.ts runs the agreed static gates and
  keeps knip ignored binaries wired".
- **Five-prompt kit**: `.agents/prompts/` holds `architect.md`, `adversarial-reviewer.md`, `package-builder.md`,
  `deslop.md`, and `docs-auditor.md`. `deslop.md` preserves `complexity <= 5`, `maxCrap: 10`, canonical encodings,
  serialized-output tests, public `Result` checks, and storage/schema validations, and requires human approval
  before removing public APIs, validations, recovery paths, or extension points.
- **Serial build, simplification before verification**: Each package follows: implement -> `pnpm check` ->
  simplification pass (`deslop.md`) -> `pnpm verify` -> parallel adversarial diff review (`oracle` Neon High +
  Codex `gpt-6.3-astra` `xhigh`) -> apply fixes and add quoted gate-test citations to `spec.md` -> re-run
  `pnpm verify` -> human sign-off. `docs-auditor.md` deletes `handoff.md` after final package sign-off.
- **Cache eviction pass**: `pnpm test:evicting` runs `runtime`, `drivers`, and `host` test suites with
  `PI_DURABLE_DOCUMENT_RETENTION_MS=0` and no `--coverage` (standalone locally; explicit step in CI).
  `OpenPetrusHostOptions` accepts optional nonnegative safe integer `documentRetentionMs` (reflected in
  `packages/host/api/host.api.md`). Tests: `test/gates/evicting.test.ts` "package.json defines standalone
  test:evicting without coverage and trailing /test/ paths", "readRetentionEnv parses nonnegative safe integers
  strictly and rejects malformed values", "planted unwired eviction fixture fails under
  PI_DURABLE_DOCUMENT_RETENTION_MS=0", and "wiring PI_DURABLE_DOCUMENT_RETENTION_MS=0 forces Storage.findDocument
  reloads across runtime, drivers, sigkill-worker, host, and cli"; `test/gates/scripts.test.ts` "package.json has
  exactly the agreed script names and shadows no pnpm built-in"; `packages/host/test/teardown-scope.test.ts`
  "openPetrusHost rejects invalid documentRetentionMs (including -0) before acquiring storage locks".
- **Timeouts, stuck-wait diagnostics, and teardown**: Main `vitest.config.ts` sets `testTimeout: 120_000` and
  `hookTimeout: 120_000` (keeping `isolate: false` and `maxWorkers`); `vitest.mutation.config.ts` explicitly sets
  `testTimeout: 5_000` and `hookTimeout: 10_000` with `isolate: true` (both asserted in `test/gates/check.test.ts`).
  Wait diagnostics track active waits per test (`expect.getState().currentTestName` + `testPath`) and dump labels on
  failure or timeout before teardown closes resources. One per-test teardown scope across
  `packages/runtime/test/disk.ts`, `packages/drivers/test/disk.ts`, and `packages/host/test/helpers.ts` owns
  end-of-test cancellation, gate release (`proc.onBeforeClose` also releases gates before `inProcess()`'s `finally`
  close so assertion failures never turn into timeouts), in-flight opens (rejecting late opens once teardown begins
  and propagating abort into host opens/locks), closing servers -> hosts/harnesses (with memoized `close` promises
  and `withoutAbortSignal(context)` on rollback cleanup in `packages/host/src/`), and removing temp dirs last.
  `waitQuiescent` wraps both direct host waits and CLI-opened hosts, and `cli-dispatch.test.ts` cleans up its
  detached CLI and plugin processes before temp-dir removal. Tests: `test/gates/check.test.ts` "vitest.config.ts and
  vitest.mutation.config.ts enforce their explicit timeouts and isolation settings"; `test/gates/evicting.test.ts`
  "Vitest timeout inside inProcess dumps active wait labels, runs deterministic teardown order, and leaks zero wait
  labels to the next test"; `packages/runtime/test/teardown-scope.test.ts` "releases gated handler via
  proc.onBeforeClose before inProcess finally close on assertion failure", "rejects late opens and temp-dir
  creation once teardown starts, isolates per-scope diagnostics, and orders cleanup deterministically", "shares the
  in-flight async beforeClose barrier and preserves server-before-harness ordering across concurrent close and
  teardown", and "reports teardown cleanup errors, diagnostic failures, and failing beforeClose hooks while still
  closing every resource and temp dir"; `packages/host/test/teardown-scope.test.ts` "aborts a real locked SQLite
  open promptly without hanging and allows reopen after holder closes", "rolls back mid-open abort after SQLite open
  and during sensor rehydration so locks and sensors are released", "stops all sensors, closes harness and storage,
  handles reentrant close, and cancels in-flight sensors and git polls on close", "memoizes concurrent close
  promises on PetrusHost and PetrusServer, rejects delayed host restart, and preserves server-before-host teardown
  order", and "cancels CLI run blocked in waitUntilQuiescent on scope teardown and dumps active wait label".
- **Isolated shell runner**: `scripts/run-isolated.sh` runs the wrapped command in its own process group (`set -m`
  only around launch so normal exits emit no job notices), traps `EXIT` once to delete `/tmp/p-XXXXXX`, and on
  `INT`/`TERM` signals the wrapped command's process group (`TERM`, bounded ~1 s grace poll, `KILL` fallback, then
  `wait`) and exits `130`/`143`. It sets short temp `HOME`/`TMPDIR`/`XDG_*`, `TZ=UTC`, `LANG=C`, `LC_ALL=C`,
  `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `npm_config_userconfig=/dev/null`; preserves `PATH`;
  forwards only allowlisted non-secret vars when set (`CI`, `FALLOW_AUDIT_BASE`,
  `PI_DURABLE_DOCUMENT_RETENTION_MS`, `PETRUS_COVERAGE_FILE`, `NODE_COMPILE_CACHE`, `PNPM_HOME`,
  `npm_config_store_dir`); and strips caller `GIT_*`, `NODE_OPTIONS`, and secrets. Never wraps `verify:e2e`'s
  Chromium step. `childEnv` in `test/gates/tools.ts` restores `GIT_CONFIG_NOSYSTEM=1` and
  `GIT_CONFIG_GLOBAL=/dev/null` after stripping `GIT_*`. Tests: `test/gates/isolation.test.ts` "strips secrets,
  GIT_*, and NODE_OPTIONS, forwards only set allowlisted vars, and cleans up /tmp/p-XXXXXX", "isolates grandchild
  git config from host GIT_CONFIG_GLOBAL and childEnv restores git isolation vars", "supports a live Unix domain
  socket inside isolated TMPDIR and deletes the socket dir on exit", "propagates non-zero exit codes, emits no
  job-control noise, and rejects empty invocation", and "terminates wrapped process group (including active
  grandchild, TERM-ignoring child, and repeated signals) and cleans up on INT and TERM".
- **Browser portability**: All 11 portable roots bundle cleanly via `scripts/check-browser-smoke.ts` in
  `scripts/check.ts` with `metafile: true`, rejecting build failures and emitted external Node builtins via
  `isBuiltin()` with per-entry attribution. Tests: `test/gates/browser-smoke.test.ts` "bundles all 11
  browser-portable package roots cleanly with zero external Node builtins", "catches an unguarded transitive
  node:fs import that check-entry-graphs misses and attributes entry, vendor file, and builtin", "catches a
  guarded try { require('node:fs') } catch {} transitive import via metafile and attributes entry, vendor file,
  and builtin", "attributes only emitted external builtins (bare and node:-prefixed) and ignores tree-shaken
  exports in shared dependencies", "preserves multi-entry build errors that individual entry builds cannot
  reproduce (even alongside an entry builtin leak)", and "rejects unknown CLI flags"; `test/gates/check.test.ts` "browserSmokeArgs runs only on undefined
  or browser-portable package, lockfile, tsconfig, or script changes", "handles deletion-only, staged rename-out,
  tracked/untracked newline filenames, and --all/CI browser-smoke propagation", and "scripts/check.ts runs the
  agreed static gates and keeps knip ignored binaries wired".
- **Diff-scoped mutation**: `scripts/mutate-changed.ts` uses Stryker's JS API with `incremental: false` and
  `vitest.related: false`, expands test diffs across lower core dependencies, warns and skips on root-config or
  higher-layer test-only diffs, validates fresh complete `reports/mutation/changed.{html,json}`, fails closed on
  statuses outside `Killed`/`Timeout`/`CompileError`/`Ignored` or uncovered non-static `Timeout`, and leaves
  `stryker-incremental.json` and `mutation.{html,json}` untouched. Tests: `test/gates/mutation.test.ts`
  "coreLowerDependencies matches stryker.config.json core packages and their transitive @petrus workspace
  dependencies", "selectMutationTargets escapes glob metacharacters, widens brace/bang and config diffs, expands
  test diffs across lower core deps, and handles warn-and-skip cases", "selectMutationTargets rejects unsafe
  checkout paths, normalized-backslash and ignored core sources (even alongside rootInputs), and on-disk case
  mismatches while allowing valid case-only renames", "parseCliArgs validates modes and rejects unknown flags or
  wrong arity", "collectChangedPaths enforces worktree root, safe ref resolution, working-tree diffs, and strict
  commit-range cleanliness guards", "validateMutationReports enforces HTML completion, pi-schema structure, status
  allowlist, covered non-static Timeouts, and separates Timeout from timeout-killed counts", "executeMutationRun
  isolates per-run reports from concurrent overwrites and fails on in-memory RuntimeError or non-zero exitCode",
  and "scripts/mutate-changed.ts runs Stryker on queue[1].ts and a type-only file without mutating untouched
  queue1.ts or touching pre-existing incremental/full reports"; `test/gates/scripts.test.ts` "package.json has
  exactly the agreed script names and shadows no pnpm built-in".
- **Release-age floor**: `pnpm-workspace.yaml` commits `minimumReleaseAge: 2880`, preserving `allowBuilds` and
  `minimumReleaseAgeExclude`. Tests: `test/gates/manifests.test.ts` "pnpm-workspace.yaml enforces minimumReleaseAge
  >= 2880 while preserving allowBuilds and minimumReleaseAgeExclude, and rejects policy-weakening overrides".
- **Reproducible CI**: `.github/workflows/ci.yml` runs on `ubuntu-latest` only with `.node-version` (`26.15.1`),
  `packageManager`, `pnpm install --frozen-lockfile`, commit-existence check for `FALLOW_AUDIT_BASE`, SHA-pinned
  Actions, isolated `scripts/run-isolated.sh pnpm verify`, isolated `scripts/run-isolated.sh pnpm test:evicting`,
  and a pull-request-only `pnpm mutate:changed` step passing base/head SHAs via `env:`. Full `pnpm periodic` stays
  manual and `pnpm verify:e2e` stays deferred to a dedicated follow-up. Tests: `test/gates/manifests.test.ts`
  ".github/workflows/ci.yml runs isolated verify, isolated test:evicting, and PR-only mutate:changed on
  ubuntu-latest with SHA-pinned actions and valid pnpm scripts, and rejects planted or bypassed workflows".
- **Minimal script vocabulary**: `test/gates/scripts.test.ts` matches `package.json` exactly and shadows no pnpm
  built-in (`pnpmBuiltins` shared via `test/gates/tools.ts`). Only `test:evicting` and `mutate:changed` are added
  (13 -> 15 scripts). Tests: `test/gates/scripts.test.ts` "package.json has exactly the agreed script names and
  shadows no pnpm built-in".

## Verification matrix

| Gate or suite | Entry | Runs in | Gate test and defect proof |
| --- | --- | --- | --- |
| Docs and fenced TS | `scripts/check-docs.ts` | `pnpm check`, `pnpm verify`, CI | `test/gates/docs.test.ts` (`fixtures/docs/`) |
| Browser smoke | `scripts/check-browser-smoke.ts` | `pnpm check`, `pnpm verify`, CI | `test/gates/browser-smoke.test.ts` (`fixtures/browser-smoke/`) |
| Static orchestration | `scripts/check.ts` | `pnpm check`, `pnpm verify`, CI | `test/gates/check.test.ts` (behavioral) |
| Script vocabulary | `package.json` | `pnpm verify`, CI | `test/gates/scripts.test.ts` (behavioral) |
| Cache eviction pass | `pnpm test:evicting` | Standalone local, CI (`ubuntu-latest`) | `test/gates/evicting.test.ts` (`fixtures/eviction/`) |
| Isolated shell runner | `scripts/run-isolated.sh` | Standalone local, CI (`ubuntu-latest`) | `test/gates/isolation.test.ts` (behavioral) |
| Diff-scoped mutation | `pnpm mutate:changed` | Manual, CI PRs (`ubuntu-latest`) | `test/gates/mutation.test.ts` (unit + 1 sandbox run) |
| Full mutation | `pnpm periodic` | Manual | `test/gates/mutation.test.ts` (`fixtures/mutation/`) |
| Release-age and CI | `pnpm-workspace.yaml`, `.github/workflows/ci.yml` | `pnpm install`, CI | `test/gates/manifests.test.ts` (`fixtures/manifests/`) |

## Assumptions

- Package 1 adds exact-pinned `mdast-util-from-markdown` (`2.1.0`, built on `micromark` already in `pnpm-lock.yaml`)
  to root `devDependencies` for CommonMark AST parsing in `scripts/check-docs.ts`; Package 3 adds exact-pinned
  `esbuild` (`^0.28.2`, > 48 hours old) to root `devDependencies`; Package 5 adds exact-pinned `yaml` (`2.9.1`,
  already in `pnpm-lock.yaml`) to root `devDependencies` for parsing `pnpm-workspace.yaml` and
  `.github/workflows/ci.yml` into `@earendil-works/pi-schema` schemas.
- `scripts/mutate-changed.ts` mutates whole changed files rather than line hunks and updates the stale 2-package
  comment in `scripts/mutation-inputs.ts`.
- Non-standalone snippets in `docs/style-guide.md`, `packages/runtime/README.md`, and `packages/drivers/README.md`
  are tagged `ts excerpt`; `packages/petri-net/README.md` compiles as checked `ts`.
- `packages/antigravity/src/ui/live-canvas.tsx` (`JSON.stringify` memo/layout keys) waits for Wave-3 stabilization.

## Footguns

- `pi-durable` 1.11.0 ignores `PI_DURABLE_DOCUMENT_RETENTION_MS`, silently falls back to `600_000` ms on invalid
  values, evicts via `queueMicrotask`, and skips observed documents. `NetInstanceCache` (8 entries) is separate.
- `dependency-cruiser` skips `node_modules`; `esbuild` without `metafile` accepts guarded literal `node:` imports.
  In `test/gates/browser-smoke.test.ts`, place fake packages outside `packages/` (e.g., `<sandbox>/vendor/node_modules`)
  and symlink them so `scripts/check-entry-graphs.ts`'s file budgets are unaffected.
- Stryker 10 rejects `--incremental=false`/`--no-incremental`; `FileMatcher` normalizes `\` to `/` and skips
  dotfiles; `BroadcastReporter` swallows write errors; `vitest.related: true` fails type-only files while
  `allowEmpty: true` skips reports on empty suites; `mutationScore` excludes `RuntimeError`.
- `vitest.mutation.config.ts` merges `vitest.config.ts`: override timeouts explicitly (`5_000`/`10_000`).
- Vitest 4.1 runs `onTestFinished` in reverse (LIFO) order on a copied hook snapshot; `harness.close(context)`
  requires `context` and waits on active abort handlers; `ChordStore.close(context)` skips awaiting close if
  `context` is already aborted (mandatory rollback cleanup must use `withoutAbortSignal(context)`).
- `env -i` without an allowlist wipes `FALLOW_AUDIT_BASE`, `CI`, and `PI_DURABLE_DOCUMENT_RETENTION_MS`; `exec env -i`
  skips `trap EXIT`; blocking `wait` before `SIGKILL` hangs on `TERM`-ignoring children; detached subprocesses leave
  the wrapped command's process group; nested macOS temp dirs overflow the 104-byte Unix socket `sun_path` limit.
- `vitest run packages/runtime` substring-matches `packages/runtime-replay`; always pass trailing `/test/`.
- `tsconfig.base.json` has `//` comments (`ts.readConfigFile`, not `JSON.parse`); `tsc` 7 lacks a compiler API.
- `scripts/verify-e2e.ts` has no skip-browser flag; its Chromium step settles review #2 for the Stop hook step.

## Non-goals

- Re-introducing Husky git hooks or raising ESLint `complexity <= 5` / Fallow `maxCrap: 10`.
- Expanding `stryker.config.json` beyond 6 core packages, running full `pnpm periodic` in CI, or wiring
  `documentRetentionMs: 0` into `examples/`.
- Running CI on `macos-latest` or running `pnpm verify:e2e` in CI (deferred to follow-up).
- Lockfile commit guard, daily `pnpm audit` CI workflow, or authoring the `.pnet` workflow (follow-up).
- `CHANGELOG.md`, `tsconfig.build.json`, runtime-dep, or consumer install smoke checks (until leaving `"private"`).
- Numbered `test/examples/` ladder, Wave-3 (`d32a4b4`) specs/`deslop`/conformance harness, or permanent ADRs/worklogs.

## Open questions

None left.
