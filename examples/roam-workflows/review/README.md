# Review one pull request revision

This example prepares a manual response. It never publishes, edits code or starts a CI job.
Unlike the [local readiness workflow](../../pr-readiness/README.md), it uses one run per commit.

The code review finishes before the continuous integration (CI) checks.

| Event | State | Effect |
| --- | --- | --- |
| Start | Four active checks | The repository probe, code review, test review and CI check start together. |
| Code agent reports a finding | CI still pending | A person can read the report and dismiss the finding. |
| Reopen, then CI fails | One investigation | The agent reports the cause or lack of evidence. Approval stays blocked. |
| Person chooses a response | Proposal only | Compare the destination head with the reviewed commit. A mismatch discards the proposal as stale. |

Only a detected repository and three clear results enable approval. A failed Git probe can look like a missing repository. Both block approval. A person can still comment, change code or request changes.
The final comparison is manual. It cannot protect an automatic write against a later change at the destination.

## Check offline

```sh
pnpm net-check examples/roam-workflows/review/workflow.pnet
pnpm net-play examples/roam-workflows/review/*.play
pnpm exec vitest run packages/pi-roam/test/review-flow.test.ts
```

The test captures `./workflow.pnet`, its three modules, all three plays and the mapping in `examples/roam-workflows/review/bindings.json`.
It uses ten starts at most. All agent replies and the repository read are local fakes.
Reports, diagrams and test evidence stay outside the marking. Each agent returns a summary and a reference for its firing.

To adapt the bundle, replace the example commit in `./target.pnet` and `./workflow.pnet` with the same full commit ID.
Set the agent conversation IDs in the binding map to active targets in the owner session.
The example uses `1` for the main conversation and `2` and `3` for two subagents.
