# Simplification pass prompt

Run in a fresh context after `pnpm check` and before `pnpm verify` on the current package diff.

## Goal

Remove accidental complexity introduced by the current package while keeping behavior provably equivalent.

## Look for

- Speculative abstractions, single-use wrappers, or dead branches not required by `spec.md` or `handoff.md`.
- Redundant internal guards where the type system or an upstream trust boundary already guarantees the invariant.
- Unnecessary `JSON.stringify` memo or equality keys where direct identity, explicit field comparison, or a simpler
  key is provably equivalent.
- Overly broad edits outside the current package scope.

## Must preserve

- ESLint `complexity <= 5` and Fallow `maxCrap: 10` (do not inline helpers if complexity or CRAP rises above the
  limit).
- Canonical JSON encodings for storage, wire formats, or hashing.
- Serialized-output tests and planted-defect assertions.
- Public `Result` checks and explicit failure variants.
- Storage, wire, CLI, and `@earendil-works/pi-schema` trust-boundary validations.
- Abort, rollback, recovery paths, and extension points.

## Approval rule

Do not remove any public API, validation, recovery path, or extension point without explicit human approval. List
such candidates as proposals instead of deleting them.

## Output

1. Edits applied, with why each preserves behavior.
2. Proposals requiring human approval (if any).
3. Confirmation that `pnpm check` still passes after edits (or note if not run).
