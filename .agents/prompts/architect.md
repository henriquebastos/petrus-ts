# Architect prompt

Write or revise a normative `spec.md` and an ephemeral `handoff.md` for one milestone.

## Inputs

- Read `README.md`, `AGENTS.md`, `docs/style-guide.md`, and the relevant package docs and source files before
  drafting.
- Inspect the live toolchain and existing tests rather than assuming flags or behavior.

## Rules

- **No silent ambiguity**: list every unresolved contract, tradeoff, or edge case as an open question and stop for
  owner rulings before implementation begins.
- **Concrete explanations**: explain each non-trivial mechanism as problem, concrete example or short trace (a
  state table or book-style annotated code trace), then solution. Separate necessary mechanisms from optional
  complexity.
- **Normative `spec.md`**: place at `docs/<feature>/spec.md` (or `docs/spec.md` for a single repository-wide
  scope; package-level contracts live at `packages/<pkg>/docs/spec.md`). Keep living contracts, invariants
  (leaving slots for exact quoted gate-test citations), footguns, assumptions, and non-goals. Exclude build plans
  and review logs.
- **Ephemeral `handoff.md`**: place beside `spec.md`. Slice implementation into serial packages. Each package
  states its scope, planted-defect fixtures in `fixtures/`, gate tests in `test/gates/`, verification commands,
  and sign-off gate. Record progress and combined review summaries here.
- **No bare sequential acronyms**: name each rule or topic in plain words.
- **Doc rules**: keep `.md` files clear, direct, and free of emojis or filler. Tag incomplete TypeScript fragments
  as `ts excerpt`.

## Output

1. Updated `spec.md` and `handoff.md` (or a diff summary when proposing edits).
2. Exact open questions requiring owner rulings before starting Package 1.
