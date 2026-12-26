# Quality workflow handoff

`spec.md` is normative. Implement these 5 packages in strict serial order. Per package: implement -> `pnpm check` ->
simplification pass (`.agents/prompts/deslop.md`) -> `pnpm verify` -> parallel adversarial diff review (`oracle`
Neon High + Codex `gpt-6.3-astra` `xhigh`) -> apply fixes and add quoted gate-test citations to `spec.md` -> re-run
`pnpm verify` -> stop for human sign-off. Do not redesign later packages while implementing the current one. After
final sign-off on Package 5, `.agents/prompts/docs-auditor.md` deletes this file.

## Pre-implementation gate

Cleared — all eight owner rulings are folded into `spec.md` (`## Open questions` reads `None left.`) and this
handoff. Ready for go-ahead to start Package 1.

## Package 1: Doc checker, `.agents/prompts/`, `AGENTS.md`, and `docs/style-guide.md`

### Package 1 scope

- Update `scripts/check-docs.ts`:
  - Ignore `docs/spec.md` and `docs/*/spec.md` completely (keeping `packages/*/docs/spec.md` checked).
  - Skip missing-path and word-limit checks on active `handoff.md` files (keeping outside-repo, containment, and
    strict citation checks).
  - Skip missing-path checks on `.agents/prompts/**` only.
  - Enforce strict citations and standalone repository-containment checks across all checked Markdown (including
    `.agents/prompts/` and `handoff.md`): support `./` and `../` relative paths (including `.tsx`/`.jsx`) resolved
    from `dirname(file)`, and reject inline paths or Markdown links resolving outside the repository root.
  - Compile checked fenced `ts` blocks in memory via aliased `typescript` (`6.0.2`), reading `tsconfig.base.json`
    via `ts.readConfigFile`, setting `noUnusedLocals: false` and `moduleDetection: ts.ModuleDetectionKind.Force`,
    and resolving modules relative to each doc's workspace directory. Skip compilation (not `// path` checks) on
    `ts excerpt`.
  - Tag non-standalone snippets in `docs/style-guide.md`, `packages/runtime/README.md`, and
    `packages/drivers/README.md` as `ts excerpt`; keep `packages/petri-net/README.md` compiling as checked `ts`.
- Diff-scope fenced TypeScript checks in `scripts/check.ts` on local `pnpm check` (trigger on `.md` or
  `tsconfig*.json`; full on `--all` and CI).
- Create `.agents/prompts/`: `architect.md`, `adversarial-reviewer.md` (Codex `gpt-6.3-astra` `xhigh` + `oracle`
  Neon High), `package-builder.md`, `deslop.md` (preserving `complexity <= 5`, `maxCrap: 10`, canonical JSON,
  serialized-output tests, public `Result` checks, and storage/schema validations), and `docs-auditor.md`.
- Update `AGENTS.md` (keeping `<= 1,500` words) and `docs/style-guide.md` with normative `spec.md` vs ephemeral
  `handoff.md`, `.agents/prompts/` links, serial sign-off, internal-guard, unnecessary `JSON.stringify` memo/key,
  and no-silent-ambiguity rules.

### Package 1 fixtures and gate tests

- Update `test/gates/docs.test.ts` sandbox (`tsconfig.base.json`, `package.json`) and `fixtures/docs/`: ignored
  `docs/<feature>/spec.md` vs checked `packages/<pkg>/docs/spec.md`; `handoff.md` skipping missing-path/word-limit
  while catching dead citations and outside-repo escapes; `.agents/prompts/` template-path pass +
  word-limit/outside-repo/escape/dead-citation failures; misspelled top-folder citation (`tset/...`);
  passing/failing relative `.tsx` citations and existing out-of-sandbox escape; broken fenced `ts` snippet; passing
  `ts excerpt`; and `ts excerpt` with missing `// path`.

- **Package 1 sign-off**: `pnpm check` -> `deslop.md` -> `pnpm verify` -> adversarial diff review -> add citations
  to `spec.md` -> `pnpm verify` -> STOP.

## Package 2: Cache eviction pass, timeouts, stuck-wait diagnostics, and isolated runner

### Package 2 scope

- Add strict `readRetentionEnv` in `packages/runtime/test/disk.ts`, `packages/drivers/test/disk.ts` (reused by
  `sigkill-worker.ts`), and `packages/host/test/helpers.ts`. Add `documentRetentionMs?: number` to
  `OpenPetrusHostOptions` (validate nonnegative safe integer; omit `settings` when `undefined`; update
  `packages/host/api/host.api.md` via `pnpm lint:api --update`) and wire through host/CLI test helpers (`openHost`
  and `openServer` on `CliEnv` / `NodeCliEnvOptions` / `BinIo`).
- Add standalone `test:evicting` to `package.json`: `PI_DURABLE_DOCUMENT_RETENTION_MS=0 vitest run
  packages/runtime/test/ packages/drivers/test/ packages/host/test/` (no `--coverage`; not added to
  `scripts/verify.ts`). Fix any cache-masking bugs exposed.
- Set `testTimeout: 120_000` and `hookTimeout: 120_000` in `vitest.config.ts` (keeping `isolate: false` and
  `maxWorkers`), set explicit `testTimeout: 5_000` and `hookTimeout: 10_000` in `vitest.mutation.config.ts`, and
  assert both configs' timeouts in `test/gates/check.test.ts`.
- Implement per-test stuck-wait diagnostics (`expect.getState().currentTestName` + `testPath`) and one uniform
  per-test teardown scope across `packages/runtime/test/disk.ts`, `packages/drivers/test/disk.ts`, and
  `packages/host/test/helpers.ts`:
  - Sole owner of end-of-test resource closure (replacing manual `onTestFinished(() => ... close(...))` hooks,
    using `proc.onBeforeClose(fn)` so gates release both before `inProcess()`'s `finally` close on assertion
    failures and during timeout teardown).
  - Guard against late opens/temp-dir creation once teardown starts; track in-flight opens before awaiting;
    propagate abort into host opens/locks and `waitQuiescent` (including CLI-opened hosts); memoize in-flight
    `close` in `packages/host/src/{host-engine,server,storage}.ts` and use `withoutAbortSignal(context)` on
    rollback cleanup; close servers -> hosts/harnesses -> temp dirs last; and clean up detached CLI + plugin
    subprocesses in `packages/host/test/cli-dispatch.test.ts`.
- Add `scripts/run-isolated.sh` (own process group via `set -m` around launch, `EXIT` temp-dir cleanup, `INT`/`TERM`
  process-group `TERM` -> bounded ~1 s poll -> `KILL` -> `wait` -> exit `130`/`143`, short `HOME`/`TMPDIR`/`XDG_*`,
  allowlisted non-secret env forwarding, stripped `GIT_*`/`NODE_OPTIONS`/secrets) and restore git isolation vars in
  `test/gates/tools.ts` `childEnv`.
- Update `test/gates/scripts.test.ts` for `test:evicting`.

### Package 2 fixtures and gate tests

- `fixtures/eviction/` + `test/gates/evicting.test.ts`: asserts `test:evicting` script shape, `readRetentionEnv`
  rejections, and backing storage `findDocument` reload counts (default vs `0` retention) across `runtime`,
  `drivers`, `sigkill-worker`, `host`, and `cli`.
- `test/gates/isolation.test.ts`: verifies stripped secrets/`GIT_*`/`NODE_OPTIONS`, allowlist forwarding,
  grandchild git isolation, live Unix socket in isolated `TMPDIR`, temp-dir cleanup and process-group termination on
  `INT`/`TERM` (active grandchild + `TERM`-ignoring direct child, exit `130`/`143`), and exit-code propagation.
- Stuck-wait and teardown regressions: prompt assertion failure with gated handler (no timeout), timeout inside
  `inProcess()` verifying deterministic cleanup order and zero retained labels, CLI timeout cancellation, and
  delayed-restart / locked-SQLite / mid-open abort rollback regressions.

- **Package 2 sign-off**: `pnpm test:evicting` + `scripts/run-isolated.sh pnpm test` -> `deslop.md` -> `pnpm verify`
  -> adversarial diff review -> add citations to `spec.md` -> `pnpm verify` -> STOP.

## Package 3: Browser portability smoke gate (`esbuild`)

### Package 3 scope

- Add exact-pinned `esbuild` (`^0.28.2`, > 48 hours old) to root `devDependencies`, commit `pnpm-lock.yaml` (and any
  `pnpm-workspace.yaml` `allowBuilds` entry), and verify `pnpm install --frozen-lockfile`.
- Add `scripts/check-browser-smoke.ts` bundling all 11 portable roots in one multi-entry browser ESM build
  (`write: false`, `metafile: true`, zero externals), failing on build errors or emitted `isBuiltin()` externals
  with per-entry attribution. Fix any literal `node:` leak found.
- Wire `"browser-smoke"` into `scripts/check.ts` (NUL-delimited `--no-renames` diff + `ls-files -z`, keeping
  existing-file filtering only for Biome/ESLint arguments and skipping them on 0 files; full on `--all` and CI), add
  to `knip.json`, and update `test/gates/check.test.ts` (including rename-out, newline filename, and deletion-only
  regressions).

### Package 3 fixtures and gate tests

- `fixtures/browser-smoke/leaky-pkg/` (unguarded `node:fs`) and `fixtures/browser-smoke/guarded-leaky-pkg/`
  (`try { require("node:fs") } catch {}`) symlinked from `<sandbox>/vendor/node_modules/` in
  `test/gates/browser-smoke.test.ts`: assert `check-entry-graphs.ts` exits 0 while `check-browser-smoke.ts` exits 1
  naming `packages/drivers/src/index.ts`, the vendor file, and `node:fs`, plus real-repo pass.

- **Package 3 sign-off**: `pnpm install --frozen-lockfile` -> `deslop.md` -> `pnpm verify` -> adversarial diff
  review -> add citations to `spec.md` -> `pnpm verify` -> STOP.

## Package 4: Diff-scoped Stryker mutation testing

### Package 4 scope

- Keep `stryker.config.json`'s 6 core packages and `concurrency: 3`; export `rootInputs` and fix the stale comment
  in `scripts/mutation-inputs.ts`.
- Add `scripts/mutate-changed.ts` (`pnpm mutate:changed`) using Stryker's JS API (`incremental: false`,
  `vitest.related: false`, `reports/mutation/changed.{html,json}`):
  - Clean git subprocess env + worktree-root equality; safe ref parsing; working-tree, single-base, and strict
    commit-range modes (clean working tree, no `skip-worktree`/`assume-unchanged`, no git-ignored source/test files
    outside `.gitignore`'s exact generated/OS paths).
  - Pure `selectMutationTargets`: glob/backslash/dotfile/`node_modules`/`*.tsbuildinfo`/case-mismatch guards,
    bracket escaping + `{`/`}`/`!` widening, lower core dependency expansion on test diffs, and warn-and-skip on
    `rootInputs` or higher-layer test-only diffs (directing to manual `pnpm periodic --force` +
    `node scripts/mutate-changed.ts --validate-report reports/mutation/mutation.html reports/mutation/mutation.json`).
  - Shared report validation (`--validate-report`: open `@earendil-works/pi-schema`, HTML tail check, status
    allowlist + uncovered non-static `Timeout` rejection, separate `Timeout` and timeout-killed counts).
- Add `mutate:changed` to `package.json`, update `test/gates/scripts.test.ts`, and document in `AGENTS.md` and
  `README.md` (`<= 1,500` words).

### Package 4 fixtures and gate tests

- Extend `test/gates/mutation.test.ts`: unit tests covering `selectMutationTargets`, git/worktree/cleanliness guards
  (staged, `examples/`, `skip-worktree`, `assume-unchanged`, `.git/info/exclude` including nested `dist/` and viewer
  near misses), root-config and higher-layer test warn-and-skip behavior, report/status validation, plus ONE real
  sandboxed `scripts/mutate-changed.ts` run verifying metacharacter filename (`queue[1].ts` vs `queue1.ts`),
  type-only file handling, and byte-identical preservation of pre-existing `stryker-incremental.json` and
  `mutation.{html,json}`.

- **Package 4 sign-off**: `pnpm mutate:changed` -> `deslop.md` -> `pnpm verify` -> adversarial diff review -> add
  citations to `spec.md` -> `pnpm verify` -> STOP.

## Package 5: Supply-chain release-age floor and GitHub Actions CI expansion

### Package 5 scope

- Add `minimumReleaseAge: 2880` to `pnpm-workspace.yaml` (preserving `allowBuilds` and `minimumReleaseAgeExclude`).
- Add exact-pinned `yaml` (`2.9.1`) to root `devDependencies`, move `pnpmBuiltins` to `test/gates/tools.ts`, and
  validate `pnpm-workspace.yaml` and `.github/workflows/ci.yml` via `@earendil-works/pi-schema` in
  `test/gates/manifests.test.ts`.
- Extend `.github/workflows/ci.yml` on `ubuntu-latest` only: preserve concurrency, `fetch-depth: 0`, SHA-pinned
  Actions, `.node-version`, `pnpm install --frozen-lockfile`, and `FALLOW_AUDIT_BASE`; run
  `scripts/run-isolated.sh pnpm verify` and `scripts/run-isolated.sh pnpm test:evicting`; and add a pull-request
  step (`if: github.event_name == 'pull_request'`) passing `${{ github.event.pull_request.base.sha }}` and
  `${{ github.sha }}` via `env:` to `pnpm mutate:changed`. Keep full `pnpm periodic` manual and defer CI
  `verify:e2e` to a follow-up.

### Package 5 fixtures and gate tests

- `fixtures/manifests/workspace-low-release-age.yaml` + `fixtures/manifests/ci-bad-script.yml`: assert
  `minimumReleaseAge >= 2880`, planted fixtures fail, every CI `pnpm <script>` matches `package.json` or
  `pnpmBuiltins`, and required CI commands (`scripts/run-isolated.sh pnpm verify`,
  `scripts/run-isolated.sh pnpm test:evicting`, and PR `pnpm mutate:changed`) are present.

- **Package 5 sign-off**: `pnpm install --frozen-lockfile` + `scripts/run-isolated.sh pnpm verify` +
  `pnpm test:evicting` -> `deslop.md` -> `pnpm verify` -> adversarial diff review -> add citations to `spec.md` ->
  `pnpm verify` -> STOP; then `.agents/prompts/docs-auditor.md` deletes `docs/quality-workflow/handoff.md`.

## Progress

| Package | Status | Sign-off | Blocking open questions |
| --- | --- | --- | --- |
| 1. Doc checker, prompts, constitution | Done | Signed off | None |
| 2. Eviction, timeouts, stuck waits, `env -i` | Done | Signed off | None |
| 3. Browser smoke gate (`esbuild`) | Done | Signed off | None |
| 4. Diff-scoped Stryker mutation | Done | Signed off | None |
| 5. Release age and CI expansion | In progress | — | None |

## Review summary

- **Rounds 1–6 (3 `oracle` models + Codex `gpt-6.3-astra` `xhigh`)**: Caught contract and tooling defects across
  Stryker 10 CLI/API flags, report schemas, Pi Durable `harness.close(context)` and LIFO teardown ordering,
  `esbuild` `metafile` guarded-import checks and sandbox budgets, `scripts/run-isolated.sh` signal/process-group
  forwarding, and `scripts/check-docs.ts` TS6 resolution.
- **Rounds 7–14 (`oracle` Neon High + Codex `gpt-6.3-astra` `xhigh`, closed by owner)**: Hardened `run-isolated.sh`
  trap ordering, unified per-test teardown scope and `withoutAbortSignal` rollback cleanup, strict commit-range git
  hygiene, and relative Markdown citation/containment checks; tightened both docs to contract altitude and folded
  all 8 owner rulings.
