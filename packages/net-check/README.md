# net-check

`net-check` reads a `.pnet` file with `@petrus/net-text` and checks it with `@petrus/net-analysis`.
Each finding points to a line of the file. `scripts/net-check.ts` reads files from disk.

## 1 Use

```text
pnpm net-check [--json] [--max-states N] FILE...
```

The command prints one compiler line for each finding, the detail lines below it, and a summary line for each file.
The usage and the files it cannot read go to standard error.
`--json` prints one object, `{ passed, files: [{ file, passed, diagnostics }] }`, with the spans of
`packages/net-text/README.md`. `--max-states` limits each search (default 10,000 states; at most 9,007,199,254,740,991). The exit code is 0 when
every file passed, 1 when one failed, and 2 for wrong arguments or a file that cannot be read.

```text
bad.pnet:13:1: error[PA302]: the net stops in a marking that is not final
  play:
    net "bad.pnet"
    reserve [stuck] l = "lock"
    complete [stuck] done l = "lock"
    expect (waiting) == "p1", "p2"
    expect (mutex) empty
    expect (busy) empty
    expect (done) empty
    expect quiescent
  a final marking holds a token on each place of one final alternative and no token on any other place
bad.pnet: failed (errors: 2, warnings: 0, notes: 3)
```

`checkNet(text, { maxStates, netFile, rules, read })` returns a `CheckReport`. `checkLoweredNet` accepts a `LoweredNet`.
`formatReport(file, report)` formats findings. `netCheckCommand(args, read)` resolves imports via `read`.
The `defaultCheckRules` share one lazy `AnalysisContext`. Pass custom rules or a subset in `options.rules`.
Custom rules can read the [authored state space](../net-analysis/README.md) with `context.analysis.stateSpace()`.

## 2 Findings

A file with text errors gives only those errors (see `packages/net-text/README.md`). Otherwise checks start from
`marking initial` and assume **no host arrivals**. Sources never fire during the search. An enabled source cannot
prevent a deadlock. A route that needs a future arrival can therefore appear dead.
A source has no incoming arcs. If it adds a request, put reads and inhibitors on the transition that consumes it.
Use a [play](../net-play/README.md) to check a specific sequence of external events.

Each consuming transition reserves inputs and completes separately, including plain routes and sinks.
`(p)` counts tokens on a place. `[t]` counts active firings between reservation and completion.
For `(inbox) -> [route] -> (done)`, the conserved count is `(inbox) + [route] + (done)`.
Omit `[route]` and the sum drops when `route` reserves a token.

A proof gives a note with `proof: "state-space"` or `proof: "structural"` in JSON. A refutation gives an error.
An undecided check gives a warning and does not fail the file. Increasing `--max-states` cannot complete an unbounded search.

| Code | Check | Points at | Counterexample |
| ---- | ----- | --------- | -------------- |
| PA301 | bounded tokens and active firings | net, unbounded place or transition | `path` and repeatable `repeat` steps |
| PA302 | stops only in a final state | `final` or net line | a play to the dead state |
| PA303 | every consuming transition and explicit internal variant can occur | net, dead transition or variant | none |
| PA304 | each declared invariant holds | invariant line | a play to a different sum |
| PA305 | missing minimal invariants | net line | none, suggests `invariant` lines |

PA303 can prove its claim before the search finishes. It needs one reservation per consuming transition
and one completion per explicit variant, not one per result value.

PA304 first checks the initial sum and the changes at every reservation and variant completion.
If this structural proof fails, it tries the state space. PA305 suggests [minimal P-semiflows](../net-analysis/README.md):
nonnegative conservation laws that use no unnecessary places or active counts. It skips proportional declarations
and weights or constants above `Number.MAX_SAFE_INTEGER`. Suggestions use the initial sum and a unique name.
It lists at most 10, fewest terms first. One note counts the rest. If Farkas' algorithm exceeds 1,000 rows,
PA305 reports that limit instead. Raising `--max-states` does not change the row limit.

A `path` or `repeat` line gives one `reserve` or `complete` step. A counterexample play follows a shortest path
and checks the resulting tokens and active counts. A deadlock play also checks empty places and, if no firing
remains active, quiescence. Save the lines under `play:` next to the net and run `pnpm net-play` on that file.

## 3 Invariants

Paths are relative to this package.

- Each finding of the checks points at its line, with the counterexample of the analysis. Tests:
  `test/check.test.ts` "a lock that is never given back gives the shortest path to the deadlock and to the broken
  invariant", "finds the deadlock of the philosophers who each hold one fork, without a final line" and
  "points an unbounded place and a dead transition at their lines".
- The checks distinguish sources, consuming transitions and explicit variants. Tests: `test/rules.test.ts`
  "PA303 proves a variant from one retained result at the three-state limit",
  "points dead handler, dead variant and unbounded handler findings at handler and variant spans" and
  "deadlock counterexample with in-flight activations omits expect quiescent so it remains replayable".
- If a sequence adds tokens but cannot repeat because of an inhibitor, a PA301 warning names the arc.
  Test: `test/check.test.ts` "PA301 names the inhibitor that stops a sequence from repeating".
- An invariant's sums are exact for any weights the text accepts. Test: `test/check.test.ts`
  "an invariant with weights near 2^53 is refuted by its exact sum, and weights beyond them are an error".
- An invariant that each transition keeps is proved structurally, even on an unbounded net, and the JSON says so.
  Tests: `test/check.test.ts`
  "proves an invariant of an unbounded net by its incidence, which no state space can, and says how in the JSON"
  and "a check that cannot decide warns and still passes; an invariant it cannot decide says so".
- Each minimal invariant that the file does not declare is a line that, pasted, proves it; at most 10 are listed and
  one note counts the others; past the row limit one note says so. Tests: `test/check.test.ts`
  "lists each minimal invariant that the file does not declare as a line to paste, which then proves it" and
  "cannot list the invariants past the row limit of Farkas' algorithm, and lists at most 10 just below it".
- Suggestions use unique names and come in order of increasing term count. Tests: `test/rules.test.ts`
  "PA305 sorts semiflows by places + handlers, prints weighted [h] terms, and ignores zero handler weights" and
  `test/check.test.ts` "lists the suggestions on the fewest places first, each with a name that no invariant has"
  and "every suggested invariant has a name that no other invariant has, so the file reads with all of them pasted".
- A final state has no active firing and tokens on exactly the places of one alternative.
  Tests: `test/check.test.ts` "the net stops only in a final marking exactly when each dead marking has one
  alternative's places marked and the others empty" and "a final alternative needs a token on each of its places
  and none elsewhere; a path names each variable", and `examples/classics/test/net-text.test.ts` "an order net
  without auto_approve leaves the small order in (received), which is not final, and plays it".
- The play of a counterexample passes with net-play. Test: `test/check.test.ts`
  "the play of a counterexample names the net file and passes with net-play".
- Findings point inside the source file. A file with text errors gets no analysis findings.
  Tests: `test/check.test.ts` "a self-inhibiting source fails at its test arc before analysis",
  "a file with errors gives only the errors of its text and fails" and
  "a file that reads gets one finding for each check and each invariant, each at a span of the file".
- The command's output and exit codes. Tests: `test/check.test.ts`
  "prints the findings of each file and a summary line, and exits 1 when one file fails" and
  "prints the usage and exits 2 for wrong arguments, and names a file it cannot read".
- `examples/classics/nets/mutual-exclusion.pnet` is the classical net of `examples/classics/src/mutual-exclusion.ts`
  as one closed net, and it passes. Test: `examples/classics/test/net-text.test.ts`
  "proves the mutual exclusion net of nets/mutual-exclusion.pnet bounded, free of deadlock and with one holder".
- PA301–PA305 compose as `CheckRule` plugins. Tests: `test/rules.test.ts` "runs a structural subset without triggering
  state-space exploration", "custom rules see only the authored net, bindings and steps" and
  "checks composed nets via use/fuse and reports sub-module file paths and fuse spans".

## 4 Limits

- The search considers all internal orders. A policy can restrict those choices. Proofs do not cover worker faults.
- Without `final`, any dead state is a deadlock. Include retained resources in the alternative, as in `final (done) + (mutex)`.
- If a consuming variant lacks a finite result domain, state-space checks cannot decide. Structural checks can still succeed.
