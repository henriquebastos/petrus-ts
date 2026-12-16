# net-text

A text format for coloured nets of `@petrus/petri-net`, so an agent can write a net, read the errors at their line
and column, and correct it. The package is pure: it imports `@petrus/petri-net` and one npm package,
`@marcbachmann/cel-js`, which has no dependencies and reads no clock, disk or random source. Files use the extension
`.pnet`. The surface follows Velocitron's `.petrinet` (chains of arcs, `marking`, `final`, `invariant`); the
inscriptions follow Jensen and Kristensen, _Coloured Petri Nets_ (2009), chapter 2.

## 1 The format

Each statement is on its own line. `//` starts a comment.

```text
net mutual_exclusion "Mutual exclusion"
colour Process = "p1" | "p2"
colour Lock = "lock"
place (waiting): Process
place (mutex): Lock
place (busy): Process
place (done): Process
(waiting) -p-> [enter] -p-> (busy) -p-> [leave] -p-> (done)
(mutex) -l-> [enter]
[leave] -"lock"-> (mutex)
marking initial (waiting) <- "p1", "p2"
marking initial (mutex) <- "lock"
final (done) + (mutex)
invariant "one holder" (mutex) + (busy) = 1
```

- `colour C = v | ...` declares a finite colour set of JSON values: strings, numbers, `true`, `false`, `null`,
  objects such as `{"id": 1, "tags": ["a"]}` and arrays. A key is a JSON string, once in each object. `UNIT` is
  built in; its one value is `()`, the token `null`.
- `colour Order = { id: Id, amount: Amount }` declares Jensen's record colour set: the objects with exactly these
  fields, each value in the colour set of its field, in any order of keys. A field names a colour set of a line
  above, which may be a record. Its values are the product of the field sets, at most 10,000 of them.
- `place (p): C` gives a place its colour set. A place that only a chain names has colour set `UNIT`.
- A chain joins places `(p)` and transitions `[t]` with arcs. An arc's inscription is a list of terms between `-`
  and `->`. A term is a variable or a JSON value, with an optional count: `2 * x, "a"` is Jensen's multiset
  ``2`x ++ 1`"a"``. A count is from 1 to 10,000. A bare `->` carries one `()`. Numbers are finite, as JSON has
  no infinity.
- A variable takes the colour set of the places it takes from; all of them must agree. An output arc may give only
  a variable that an input arc takes.
- A term of an output arc may be a CEL expression in backticks: ``-`n + 1`->``. It computes one token from the
  variables of the transition. A line ``guard [t] `n < 3` `` gives a transition a guard, also in CEL.
- `marking initial (p) <- terms` adds tokens to the initial marking.
- `final (a) + (b), (c)` lists final markings: one alternative is met when each of its places holds a token and
  every other place is empty, as in van der Aalst's proper completion.
- `invariant "name" (a) + 2 (b) - (c) = N` claims that the weighted token count is `N` in every reachable marking.

- `handler [t]` with `variant name: ...` declares a handler transition, and `use alias = "./sub.pnet"` with
  `fuse a.p = b.q` composes sub-nets by port fusion (`docs/handlers-and-composition.md`).

## 2 Expressions and handlers

A guard and a term of an output arc are CEL (`docs/expressions.md`). Declarative handlers and port fusion
(`use`/`fuse`) are in `docs/handlers-and-composition.md`.

## 3 The functions

- `parseNet(text)` gives a `NetDocument` and syntax errors; a bad line gives one error and is left out.
- `lowerNet(document)` builds a `LoweredNet`: the authored `net` (with first-class `net.handlers`), `handlers`,
  initial marking, finals, invariants (place weights and `handlerWeights`), plain `incidence`, `handlerIncidence`,
  and source spans (`places`, `transitions`, `variants`, `uses`, `fuses`).
- `readNet(text, options?)` parses and lowers; pass `{ file, readFile }` to resolve `use` imports purely.
- `printNet(document)` writes a document back as text, dropping comments and spacing.
- `src/reader.ts` (`readLines`, `readTerms`, `readPlace`, `readTransition`, …) shares lexing and PT101–PT104 with
  `packages/net-play`. `printTerms(terms)` prints terms.
- `whyNotIn(colourSet, token)` explains which record field failed. `formatDiagnostic(file, diagnostic)` prints
  `file:line:column: severity[code]: message` (using `span.file` when set) and indented details.

A span holds UTF-16 offsets, 1-based line and column, and optional `file` for imported modules. Codes:

- PT101 unclosed string/expression, PT102 unknown character, PT103 unexpected lexeme, PT104 duplicate key/field;
- PT201 duplicate declaration or `UNIT`, PT202 unknown colour set, PT203 arc between like nodes, PT204 variable with
  two colour sets, PT205 unbound output variable, PT206 output variable colour mismatch, PT207 token outside colour
  set, PT208 unknown place/transition, PT209 variable in marking;
- PT210 invalid/disallowed CEL, PT211 expression failure/wrong token, PT212 >10,000 bindings, PT213 expression on
  input arc or marking, PT214 unsafe invariant weight sum, PT215 record >10,000 values or nesting >32 deep;
- PT216 invalid `handler`/`variant`, PT217 missing/unreadable/cyclic `use`, PT218 incompatible `fuse` colour sets.

## 4 Invariants

Paths are relative to this package.

- Printing a document and parsing the text gives the same document.
  Test: `test/text.test.ts` "printing a document and parsing the text gives the same document".
- Any text gives a document or errors, never a throw, and each error's line and column match its offset.
  Test: `test/text.test.ts`
  "any text gives a document or errors, never a throw, and each error's line and column match its offset".
- A file that lowers is a well formed net: `netProblems` and `markingProblems` find nothing, and each enabled
  binding element fires. One `ColourSet` object stands for each declaration, because `netProblems` compares colour
  sets by identity. Test: `test/text.test.ts`
  "a valid file lowers to a well formed net of petri-net, with a marking of it, whose enabled elements all fire".
- A record colour set holds a token exactly when the token has each field once, with a value of the field's set,
  whatever the order of its keys, and the key order changes no binding or firing. Tests: `test/text.test.ts`
  "a record colour set holds a token exactly when it has each field once, with a value of the field's set" and
  "the order of the keys of a record token changes no guard, binding or firing".
- Each firing changes the token count of each place by the incidence matrix. Test: `test/text.test.ts`
  "each firing changes the number of tokens on each place by the incidence of its transition".
- Lowering checks an expression for each value of a record colour set, the product of the field sets.
  Test: `test/text.test.ts`
  "lowering checks an expression for each value of a record colour set, which are the product of its fields".
- Each error points at the text it is about. Tests: `test/text.test.ts`
  "reports each line that does not parse once, at the first lexeme it did not expect, and reads the others" and
  "reports each error of the net at the text it is about, in source order", and for records
  "a record colour set holds the objects with exactly its fields, each value in the set of its field" and
  "a record names only colour sets of lines above it, has at most 10,000 values, and a name of its own".
- `examples/classics/nets/order.pnet` is a workflow of record tokens with a guard on `o.amount`, an output that
  builds a record, a `final` line and the play `order.play`. Tests: `examples/classics/test/net-text.test.ts`
  "proves the order net of nets/order.pnet, whose tokens are records, bounded, free of deadlock and with its
  invariant" and "plays the scenario of nets/order.play, which fires and expects record tokens".

## 5 Limits

- The colour sets are finite: lists of values, and records of them. Jensen's product (tuple), list, union and
  subset colour sets, and a colour set of all the values of a schema, are not in the format: a proof needs a finite
  state space. Nor are an expression on an input arc, and read or inhibitor arcs.
- Variant result values in `handler [t]` carry `UNIT`; typed runtime payloads live outside the finite net tokens.
