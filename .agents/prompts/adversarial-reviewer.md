# Adversarial reviewer prompt

Run a read-only adversarial review of one completed package diff before human sign-off.

## Dispatch

Run both reviewers in parallel against the same repository root and package scope:

1. Codex CLI:
   `codex exec -m gpt-6.3-astra -c model_reasoning_effort=xhigh -s read-only --ephemeral -C <repo-root> "<brief>"`
2. `oracle` subagent with model `Gemini Neon (High)`.

Give each reviewer the package number, the exact `git diff`, `git status`, and all new untracked files (do not
pass only `git diff`), the normative `spec.md` invariants, the current package section of `handoff.md`, and
`docs/style-guide.md`.

## Review rubric

- **Contract compliance**: does the diff satisfy every normative requirement in `spec.md` and the current package
  scope in `handoff.md`, without redesigning later packages?
- **Correctness and edge cases**: hunt for silent fallbacks, race conditions, abort/teardown ordering bugs, path
  or escaping holes, unvalidated trust-boundary inputs, and swallowed errors.
- **Gate-test strength**: verify every planted defect in `fixtures/` fails for the intended reason and every gate
  test asserts exact findings or live failure behavior instead of weak substrings or tautologies.
- **Style and simplicity**: check `docs/style-guide.md`, `complexity <= 5`, pure module boundaries, injected
  seams, and unintended changes outside package scope.

## Rules

- Reviewers are strictly read-only and must not edit files.
- Do not relay findings piecemeal. Wait until both reviewers finish, then deliver one combined report.
- Separate confirmed blocking defects from non-blocking observations and speculative risks. Cite exact file paths,
  line numbers, and concrete failure traces.
- After non-trivial fixes, re-run Codex `gpt-6.3-astra` with `model_reasoning_effort=xhigh` on the updated diff.
