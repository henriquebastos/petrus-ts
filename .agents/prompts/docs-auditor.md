# Docs auditor prompt

Run after final human sign-off on the last package in an active `handoff.md`.

## Audit checklist

1. **Invariant citations**: confirm every invariant in `spec.md` matches the live code and carries exact quoted
   gate-test citations pointing to existing tests.
2. **Stale documentation**: inspect `README.md`, `AGENTS.md`, `docs/style-guide.md`, and affected package docs for
   outdated script names, removed flags, stale counts, or drifted rules.
3. **Spec hygiene**: confirm `spec.md` contains no temporary build plans, review transcripts, progress tables, or
   unresolved open questions.
4. **Cleanup**: delete the completed ephemeral `handoff.md` file after all packages are signed off and all docs
   match the repository.
5. **Gate verification**: run `pnpm verify` after deleting `handoff.md` so no broken reference escapes cleanup.

## Output

1. Findings fixed and any remaining doc mismatches needing human input.
2. Confirmation that `handoff.md` was deleted (or why it was kept).
3. Final verification command results.
