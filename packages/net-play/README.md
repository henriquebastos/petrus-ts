# net-play

Plays are scenarios of a `.pnet` net: an agent writes the steps it expects the net to take, and a play that fails
points at the step and says what the marking holds. The format is after Velocitron's `.play` language (`fire`,
`inject`, `expect`), on the lexemes, spans and diagnostics of `@petrus/net-text`; §5 lists where it differs. The package is pure; it
imports `@petrus/petri-net` and `@petrus/net-text`. `scripts/net-play.ts` is the command that reads files from disk.

## 1 The format

```text
play takes_turns "The lock passes from one process to the next"
net "mutual-exclusion.pnet"
fire [critical] process = "p2"
expect (critical_busy) == "p2"
expect not enabled [critical]
fire [critical_left]
inject (waiting) <- "p2"
expect (waiting) == "p1", "p2", "p3"
```

- `play name "title"` names the play. It is optional.
- `net "file.pnet"` names the net, relative to the play. The command needs it.
- `fire [t] x = "a", y = 1` fires one binding element of plain transition `t`. The values pick it among the enabled
  ones; the play fails when no enabled binding has them, or when more than one has them. A play does not guess.
- `reserve [h] x = "a"` starts an in-flight activation of handler `h` with a matching enabled binding.
- `complete [h] variant x = "a"` (with optional `<- token` when the variant carries a non-unit value) completes one
  matching in-flight activation of handler `h`, producing the variant's output tokens.
- `inject (p) <- terms` adds tokens to a place: the terms of a `.pnet` marking, such as `2 * "a", ()`. A token
  may be an object or an array, such as `{"id": 1, "amount": 50}`; the order of its keys does not count.
- `expect` checks one condition and changes nothing: `(p) == terms` (exactly these tokens, in any order),
  `(p) empty`, `(p) count N`, `[h] empty`, `[h] count N`, `enabled [a] [b]`, `not enabled [a] [b]`, or `quiescent`
  (no transition is enabled and no handler is in flight).

Each step plays against the marking that the step before it left, from the initial marking of the net.

## 2 Use

```text
pnpm net-play [--json] FILE...
```

The command prints the error of each play that fails, its details, and a summary line for each play. The exit code
is 0 when every play passed, 1 when one failed, and 2 for wrong arguments or a play that cannot be read.

```text
bad.play:2:1: error[PL301]: transition leave is not enabled
  enabled now:
    [enter] p = "p1", l = "lock"
bad.play: failed (0 steps played)
```

`parsePlay(text)` gives a document and the syntax errors. `runPlay(document, lowered)` plays it directly on
`lowered.net` (firing plain transitions and reserving/completing first-class handlers, with composed `alias.name`
nodes) and gives a `PlayReport`. `netPlayCommand(args, read)` is the command: it reads each play, its net and any
`use`d sub-nets via `read`. `printPlay(document)` writes a document back as text.
`counterexamplePlay({ net, path, marking, inFlight, quiescent, empty })` gives the lines of a play that replays a
boundary path and expects the tokens of each place, in-flight handler counts, and `empty` for each place of `empty`
that holds none; net-check writes each deadlock and broken invariant with it.

## 3 Diagnostics

A line that does not parse gives a PT101 to PT103 error of `packages/net-text/README.md`. A play whose names or
tokens are not in the net does not run, and it lists each problem:

| Code | Meaning |
| ---- | ------- |
| PL104 | a second `play` or `net` line |
| PL105 | a variable with two values in one `fire` |
| PL201 | no `net` line, or a net file that cannot be read or has errors; the details are the errors of the net |
| PL202 | a place that is not in the net |
| PL203 | a transition that is not in the net |
| PL207 | a token outside the colour set of its place or variable; for a record, the field that is wrong |
| PL209 | a variable that the transition does not have; the message lists its variables |
| PL210 | a variable or an expression where a play needs a token |

A play that runs stops at the first step that fails:

| Code | Meaning | Details |
| ---- | ------- | ------- |
| PL301 | the transition is not enabled | the binding elements that are enabled now |
| PL302 | no enabled binding, or more than one, has the given values | the enabled bindings of the transition |
| PL307 | a condition does not hold | the message says what the place holds, or what is enabled |

PL104, PL201, PL202, PL203, PL207, PL301 and PL307 mean what Velocitron's SC codes of the same number mean.

## 4 Invariants

Paths are relative to this package.

- The play of any walk of the mutual exclusion net passes, and printing and parsing it gives the same play. Test:
  `test/play.test.ts` "the play of any walk of the net passes, and printing and parsing it gives the same play".
  Every kind of statement prints as it parses. Test: `test/play.test.ts`
  "printing a play gives its text, and each statement parses to what it says".
- A counterexample play expects `empty` for each place it is given that holds no token. Test: `test/play.test.ts`
  "a counterexample play expects each place it is given that holds no token to be empty".
- A play is checked against the net before it runs. Test: `test/play.test.ts`
  "finds every name and token of the play in the net before it plays a step".
  A record token is found with any order of keys, and a wrong one names its field. Test: `test/play.test.ts`
  "plays a net of records, and a token with a wrong field names the field".
- A failing step gives one error with what the net can do instead. Tests: `test/play.test.ts`
  "stops at a transition that is not enabled and lists what is",
  "refuses to guess between two bindings, and names a binding that is not enabled" and
  "reports each condition that does not hold with what the marking has".
- Plays support first-class handlers (`reserve [h]`, `complete [h] variant`, `expect [h] count N` / `empty`), composed
  nets (`use`/`fuse`, fused place aliases, normalized relative paths), and counterexamples with >10,000 tokens or
  32-deep tokens. Tests: `test/play.test.ts`
  "plays a net with declarative handlers and a composed net using use and fuse",
  "rejects reserving a guard-violating binding on a handler and rejects legacy :busy places" and
  "counterexample plays split counts above 10,000 and round-trip 32-deep handler busy bindings".
- The scenarios of `examples/classics/nets/mutual-exclusion.play` and `order.play` pass. Tests:
  `examples/classics/test/net-text.test.ts` "plays the scenario of nets/mutual-exclusion.play on the net it names" and
  "plays the scenario of nets/order.play, which fires and expects record tokens".

## 5 Limits

- Velocitron's `update`, `advance`, `assume`, `has`, `next`, templates, labels and paths are not in the format.
  Petrus nets have no clocks of their own; a guard is CEL, which a play does not need to assume.
- `expect` takes one condition. Write one line for each.
- Where it differs from Velocitron: `fire` gives values of variables (`x = v`), not `with (p) {…}` clauses; when
  more than one binding fits, the play fails (PL302) where Velocitron fires the first; the `play` line is optional;
  terms may have counts (`2 * "a"`). PL105, PL209, PL210 and the second case of PL302 are petrus codes.
- Paths split at `/` only, as on POSIX systems.
