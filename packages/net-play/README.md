# net-play

A `.play` file tests a scenario on a `.pnet` net. Each step reads the marking and active firings left by the previous
step. The play starts at the initial marking with no active firings. Nothing runs between steps.
Write one step per external arrival, reservation or completion that the scenario needs.

## 1 The format

In this scenario, one process takes the lock, returns it, then joins the waiting processes again.
Save the play next to `examples/classics/nets/mutual-exclusion.pnet`.

```text
play takes_turns "The lock passes from one process to the next"
net "mutual-exclusion.pnet"
reserve [critical] process = "p2"
expect [critical] count 1
expect (mutex) empty
expect not enabled [critical]
complete [critical] left
expect (finished) == "p2"
inject (waiting) <- "p2"
expect (waiting) == "p1", "p2", "p3"
```

- `play name "title"` names the play. It is optional.
- `net "file.pnet"` names the net, relative to the play. The command needs it.
- `fire [t] x = "a", y = 1` fires a plain transition in one step, including a plain source.
- `reserve [t] x = "a"` consumes inputs and records an active firing without producing outputs.
  It works for any consuming transition, including a plain route or sink.
- `complete [t] ok x = "a" <- token` completes one active firing with the given variant and value.
  Omit `<- token` for `null`. A plain transition takes `done` with `null`.
  For a source, `complete` fires it directly. If the source declares variants, use `complete`, not `fire`.
- `inject (p) <- terms` adds tokens to a place: the terms of a `.pnet` marking, such as `2 * "a", ()`. A token
  may be an object or an array, such as `{"id": 1, "amount": 50}`; the order of its keys does not count.
- `expect` checks one condition without changing state. `(p) == terms` compares tokens in any order.
  `(p) empty` and `(p) count N` check place counts. `[t] empty` and `[t] count N` check active firings, never sources.
  `enabled [a] [b]` and `not enabled [a] [b]` check each named transition, including sources.

A source has no incoming arcs. For conditional processing, let a source add a request to the net.
A second transition checks the condition and consumes the request at reservation. Completion does not repeat the test.

Binding assignments can be partial. For `fire` and `reserve`, they must identify one enabled binding.
For a consuming `complete`, they must identify one distinct active binding. If several firings have that same binding,
completion removes the first one.

`expect quiescent` requires no enabled consuming transition and no active firing. An enabled source does not count.
For example, this scenario uses the [typed source and route](../net-text/docs/handlers-and-composition.md) saved as `orders.pnet`:

```text
net "orders.pnet"
expect enabled [arrive]
expect quiescent
complete [arrive] ok <- "a"
expect (paid) == "a"
reserve [route] o = "a"
expect (paid) empty
expect [route] count 1
complete [route] done o = "a"
expect (done) == "a"
expect quiescent
```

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

`parsePlay(text)` returns a document and syntax errors. `runPlay(document, lowered)` checks the names and tokens
against `lowered.net` before running any steps. Use `alias.name` for imported nodes. A fused place keeps its aliases.
`printPlay(document)` writes the play as text. `netPlayCommand(args, read)` reads the play, its net and imports via `read`.

`counterexamplePlay({ net, path, marking, inFlight, quiescent, empty })` writes a replayable path with expectations
for the tokens and active counts. `net-check` uses it for deadlocks and broken invariants.

## 3 Diagnostics

Syntax errors use PT101 to PT104 from `packages/net-text/README.md`. The following errors also prevent execution:

| Code | Meaning |
| ---- | ------- |
| PL104 | a second `play` or `net` line |
| PL105 | a variable with two values in one binding |
| PL201 | no `net` line, or a net file that cannot be read or has errors; the details are the errors of the net |
| PL202 | a place that is not in the net |
| PL203 | unknown transition or variant, `fire` on explicit variants, or reservation or active count on a source |
| PL207 | a token outside the colour set of its place, variable or variant |
| PL209 | a variable that the transition does not have; the message lists its variables |
| PL210 | a variable or an expression where a play needs a token |

A play that runs stops at the first step that fails:

| Code | Meaning | Details |
| ---- | ------- | ------- |
| PL301 | transition disabled or no active firing to complete | enabled elements for a disabled transition |
| PL302 | no matching binding or multiple distinct matches | enabled or active bindings of the transition |
| PL307 | a condition does not hold | actual tokens, active firings or enabled transitions |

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
- A `fire` can name a variable from a read arc. The token stays on its place. An inhibitor excludes only
  the bindings for which its place holds a matching token. Test: `test/play.test.ts`
  "a fire can name a read variable and an inhibitor blocks only the matching binding".
- Completion does not retest a reservation. Test: `test/play.test.ts`
  "completion keeps the original read binding after the read leaves and a blocker arrives".
- A failing step gives one error with what the net can do instead. Tests: `test/play.test.ts`
  "stops at a transition that is not enabled and lists what is",
  "refuses to guess between two bindings, and names a binding that is not enabled" and
  "reports each condition that does not hold with what the marking has".
- Sources fire directly and do not block quiescence. Active counts include plain routes. Tests: `test/play.test.ts`
  "a play rejects a source with a read arc before running any step",
  "supports two-phase reserve/complete on plain consuming transitions, typed sources, and source-aware quiescence" and
  "plays reserve, complete, and in-flight handler expectations with clear diagnostics".
- Plays support composed nets, fused place aliases and large counterexamples. Tests: `test/play.test.ts`
  "plays a net with declarative handlers and a composed net using use and fuse",
  "rejects reserving a guard-violating binding on a handler and rejects legacy :busy places" and
  "counterexample plays split counts above 10,000 and round-trip 32-deep handler busy bindings".
- The scenarios of `examples/classics/nets/mutual-exclusion.play` and `order.play` pass. Tests:
  `examples/classics/test/net-text.test.ts` "plays the scenario of nets/mutual-exclusion.play on the net it names" and
  "plays the scenario of nets/order.play, which fires and expects record tokens".

## 5 Limits

- `expect` takes one condition. Write one line for each.
- Unlike Velocitron, `fire` uses variable assignments instead of `with (p) {…}` clauses and rejects ambiguous bindings.
  The format omits `update`, `advance`, `assume`, `has`, `next`, templates, labels and paths.
- Paths split at `/` only, as on POSIX systems.
