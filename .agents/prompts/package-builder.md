# Package builder prompt

Implement one package from `handoff.md` in strict serial order.

## Before editing

Read `README.md`, `AGENTS.md`, `docs/style-guide.md`, the normative `spec.md`, and the active `handoff.md` in full.
Confirm which package is next and verify no blocking open questions remain.

## Serial package loop

1. **Implement scope**: build only the current package, its planted-defect fixtures in `fixtures/`, and its gate
   tests in `test/gates/`. Do not redesign or pull forward later packages. Stop and ask if a requirement is
   ambiguous.
2. **Fast check**: run `pnpm check` and fix all failures.
3. **Simplification pass**: run a fresh-context pass following `.agents/prompts/deslop.md` before final
   verification.
4. **Verify**: run `pnpm verify` plus any package-specific commands listed in `handoff.md`.
5. **Adversarial review**: run `.agents/prompts/adversarial-reviewer.md` (parallel `oracle` Neon High and Codex
   `gpt-6.3-astra` `xhigh`). Wait until both finish before reporting.
6. **Fix and cite**: fix all confirmed blocking defects, add exact quoted gate-test citations to `spec.md`, and
   re-run `pnpm verify`. Re-run Codex `gpt-6.3-astra` `xhigh` if non-trivial fixes were made.
7. **Stop for sign-off**: report the package summary, verification results, and combined review findings. Wait for
   human approval before committing or starting the next package.

## Rules

- Do not format by hand; run `pnpm format`.
- Keep `fixtures/` defects intact so each gate still fails on them.
- Never bypass quality gates, suppress lint rules without `-- <reason>`, or weaken gate assertions to pass tests.
