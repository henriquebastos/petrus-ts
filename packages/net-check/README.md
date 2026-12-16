# net-check

The check that an agent runs after it writes a net: it reads a `.pnet` file with `@petrus/net-text`, proves facts
on its state space or its incidence matrix with `@petrus/net-analysis`, and points each finding at a line of the
file. The package is
pure; `scripts/net-check.ts` is the command that reads files from disk.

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
    fire [stuck] l = "lock"
    expect (waiting) == "p1", "p2"
    expect (mutex) empty
    expect (busy) empty
    expect (done) empty
    expect quiescent
  a final marking holds a token on each place of one final alternative and no token on any other place
bad.pnet: failed (errors: 2, warnings: 0, notes: 3)
```

`checkNet(text, { maxStates, netFile, rules, read })` returns `CheckReport`, `checkLoweredNet` checks a `LoweredNet`,
`formatReport(file, report)` formats lines, and `netCheckCommand(args, read)` runs the CLI (resolving `use` via `read`).
PA301–PA305 are `CheckRule` plugins (`defaultCheckRules`) sharing one lazy `AnalysisContext` over `analysisNet`; pass
custom or subset rules via `options.rules`.

## 2 Findings

A file with errors gives only those errors (PT codes of `packages/net-text/README.md`). Otherwise there is one
finding for each check. Proved is a note, refuted an error, and could not decide a warning. A note of a proof ends
with how it was found, `(proved on the state space)` or `(proved structurally: each transition keeps the sum)`, and
its JSON has `proof: "state-space"` or `proof: "structural"`. A warning does not fail
the file, but the summary line says `passed, but a check did not decide; raise --max-states`. When the net is
unbounded, PA302–PA304 warnings say that a larger limit cannot complete the search: the net has infinitely many markings.

| Code | Check | Points at | Counterexample |
| ---- | ----- | --------- | -------------- |
| PA301 | the net is bounded | the net line; the unbounded place | `path` to a marking, `repeat` lines that add tokens |
| PA302 | it stops only in a final marking, or never without a final line | the final line, or the net line | a play to the dead marking |
| PA303 | no transition is dead | the net line; each dead transition | none: no reachable marking enables it |
| PA304 | each invariant holds | the invariant line | a play to a marking with another sum |
| PA305 | a minimal invariant that no line declares | the net line | none: the `invariant` line to paste, or a count of the others |

PA304 tries the incidence matrix first (`packages/net-analysis/README.md`): when each transition keeps the sum, the
invariant holds whatever the size of the state space. Otherwise the state space decides, and its warning names a
transition that changes the sum. PA305 lists each minimal P-semiflow that no invariant line declares in the same
ratios, with the sum of the initial marking as its constant, omitting any whose weights or constant exceed
`Number.MAX_SAFE_INTEGER`. Its name is the places, `"a + b"`, then `"a + b (2)"`,
`"a + b (3)"` and so on when an invariant of the file has it. It lists the semiflows on the fewest places first, then
in the order of Farkas' algorithm, at most 10 in a file; one more note counts the others, which the next check shows
once the lines are added. When Farkas' algorithm needs more than 1,000 rows, one PA305 note says that it cannot list
them; it is a note, as a larger `--max-states` does not help.

A `path` line is a binding element: `[transition] variable = token`. A play is the lines of a `.play` file of
`packages/net-play/README.md`: it fires the path and expects the tokens of each place that holds any. A play to
a dead marking also expects each other place to be empty, as a final marking needs. An agent pastes it into a file
next to the net, and `pnpm net-play` replays it. Paths to a deadlock and to a broken invariant are shortest ones
(`packages/net-analysis/README.md`).

## 3 Invariants

Paths are relative to this package.

- Each finding of the checks points at its line, with the counterexample of the analysis. Tests:
  `test/check.test.ts` "a lock that is never given back gives the shortest path to the deadlock and to the broken
  invariant", "finds the deadlock of the philosophers who each hold one fork, without a final line" and
  "points an unbounded place and a dead transition at their lines".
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
- The suggestions come fewest places first, and each name is new, so all of them paste without an error. Tests:
  `test/check.test.ts` "lists the suggestions on the fewest places first, each with a name that no invariant has"
  and "every suggested invariant has a name that no other invariant has, so the file reads with all of them pasted".
- A dead marking is final exactly when one alternative has each of its places marked and every other place empty.
  Tests: `test/check.test.ts` "the net stops only in a final marking exactly when each dead marking has one
  alternative's places marked and the others empty" and "a final alternative needs a token on each of its places
  and none elsewhere; a path names each variable", and `examples/classics/test/net-text.test.ts` "an order net
  without auto_approve leaves the small order in (received), which is not final, and plays it".
- The play of a counterexample passes with net-play. Test: `test/check.test.ts`
  "the play of a counterexample names the net file and passes with net-play".
- A file that reads gets one finding for each check and each invariant; a file that does not gets only its text
  errors. Test: `test/check.test.ts`
  "a file that reads gets one finding for each check and each invariant, each at a span of the file".
- The command's output and exit codes. Tests: `test/check.test.ts`
  "prints the findings of each file and a summary line, and exits 1 when one file fails" and
  "prints the usage and exits 2 for wrong arguments, and names a file it cannot read".
- `examples/classics/nets/mutual-exclusion.pnet` is the classical net of `examples/classics/src/mutual-exclusion.ts`
  as one closed net, and it passes. Test: `examples/classics/test/net-text.test.ts`
  "proves the mutual exclusion net of nets/mutual-exclusion.pnet bounded, free of deadlock and with one holder".
- PA301–PA305 compose as `CheckRule` plugins on `analysisNet` (`test/rules.test.ts` "runs a structural subset without
  triggering state-space exploration" and "checks composed nets via use/fuse and reports sub-module file paths and fuse
  spans").

## 4 Limits

- Proofs assume Jensen's interleaving semantics; a selection policy reaches a subset of markings. Thus PA301, PA302
  and PA304 proofs (and PA303 refutations) hold under any policy, whereas a PA303 proof or other refutations may depend
  on interleavings a policy never chooses.
- A marking is final when each place of one `final` alternative holds a token and every other place is empty
  (van der Aalst's proper completion); kept resources belong in the alternative, e.g. `final (done) + (mutex)`.
- `analysisNet` expands each `handler [t]` to `[t] -> (t:busy) -> [t:v]` and keeps plain transitions atomic.
  `@petrus/runtime` expands every plain transition via native execution and can encounter faults, so proofs cover the
  closed net up to declared variants, not runtime intermediate markings or faults.
