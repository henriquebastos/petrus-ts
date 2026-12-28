# net-text

The `.pnet` format describes coloured nets of `@petrus/petri-net` and reports errors by line and column.
The package is pure. It imports only `@petrus/petri-net` and `@marcbachmann/cel-js`.
The syntax follows Velocitron's `.petrinet` and Jensen and Kristensen, _Coloured Petri Nets_ (2009), chapter 2.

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
invariant "one holder" (mutex) + [enter] + (busy) + [leave] = 1
```

- `colour C = v | ...` declares a finite colour set of JSON values: strings, numbers, `true`, `false`, `null`,
  objects such as `{"id": 1, "tags": ["a"]}` and arrays. A key is a JSON string, once in each object. `UNIT` is
  built in; its one value is `()`, the token `null`.
- `colour Order = { id: Id, amount: Amount }` declares Jensen's record colour set: the objects with exactly these
  fields, each value in the colour set of its field, in any order of keys. A field names a colour set of a line
  above, which may be a record. Its values are the product of the field sets, at most 10,000 of them.
- `place (p): C` gives a place its colour set. A place that only a chain names has colour set `UNIT`.
- A chain joins places `(p)` and transitions `[t]` with arcs. An arc's inscription is a list of terms between `-`
  and an arrow (`->`, `->?` or `->0`). A term is a variable or a JSON value, with an optional count: `2 * x, "a"` is Jensen's multiset
  ``2`x ++ 1`"a"``. A count is from 1 to 10,000. A bare arc denotes one `()`. Numbers are finite, as JSON has
  no infinity.
- A read arc `(p) -x->? [t]` binds like an input arc but leaves its tokens in place.
  Reads and inputs of one binding on one place add up.
- An inhibitor arc `(p) -x->0 [t]` blocks a binding if the place holds any token the inscription gives.
  No term may have a count. A bare `->0` tests for the absence of `()`, so it tests a `UNIT` place for emptiness.
- Input and read arcs bind variables. Their places must agree on each variable's colour set.
  Output and inhibitor arcs can use these variables or CEL expressions in backticks: ``-`n + 1`->``.
  A variant output can also use its result parameter.
  A line ``guard [t] `n < 3` `` gives a transition a guard.
- `marking initial (p) <- terms` adds tokens to the initial marking.
- `final (a) + (b), (c)` lists alternatives. A final state has no active firing. Each place in one alternative
  holds at least one token, and every other place is empty.
- `invariant "name" (a) + 2 [t] - (c) = N` claims a constant weighted sum. `(a)` counts tokens, `[t]` active firings.
- `use alias = "./sub.pnet"` imports a net. `fuse a.p = b.q` merges two places.

## 2 Sources and results

A source has no incoming arcs. Only the host or a simulation fires it.
A transition with read or inhibitor arcs must consume an input.
It tests the marking at reservation, never at completion.
In the example, `enter` holds the lock after reservation, before `busy` receives a token.
That is why the invariant counts `[enter]` and `[leave]` as well as the two places.

Direct output arcs mean one result, `done` with value `()`. Use `handler [t]` and `variant` lines for named
outcomes or typed payloads. See [variants and composition](docs/handlers-and-composition.md) and
[CEL expressions](docs/expressions.md).

## 3 The functions

- `parseNet(text)` gives a `NetDocument` and syntax errors; a bad line gives one error and is left out.
- `lowerNet(document)` builds a `LoweredNet` with one `net.transitions` list. `handlers` selects the entries with
  explicit variants. The result includes the initial marking, finals, invariants, token count changes and spans.
  Read and inhibitor arcs never contribute to token counts.
- `readNet(text, options?)` parses and lowers; pass `{ file, readFile }` to resolve `use` imports purely.
- `printNet(document)` writes a document back as text, dropping comments and spacing.
- `packages/net-play` shares the line reader in `src/reader.ts` and `printTerms(terms)`.
- `lowered.whyNotIn(colourSet, token)` explains which record field failed. `formatDiagnostic(file, diagnostic)` prints
  `file:line:column: severity[code]: message` (using `span.file` when set) and indented details.

A span holds UTF-16 offsets, 1-based line and column, and optional `file` for imported modules. Codes:

- PT101 unclosed string/expression, PT102 unknown character, PT103 unexpected lexeme, PT104 duplicate key/field;
- PT201 duplicate declaration, `UNIT` redefinition or parameter shadowing, PT202 unknown colour set,
  PT203 arc between like nodes, PT204 variable with two colour sets, PT205 unbound output or inhibitor variable,
  PT206 output or inhibitor variable colour mismatch, PT207 token outside colour set, PT208 unknown place or transition
  or source in an invariant, PT209 variable in marking;
- PT210 invalid/disallowed CEL, PT211 expression failure/wrong token, PT212 >10,000 bindings, PT213 expression on
  input or read arc or marking, PT214 unsafe invariant weight sum, PT215 record >10,000 values or nesting >32 deep;
- PT216 invalid handler, misplaced variant or isolated transition, PT217 import failure or cycle, PT218 incompatible fused colour sets;
- PT219 wrong test arc direction, PT220 count on an inhibitor term (even `1 *`), PT221 test arc on a variant output,
  PT222 test arc without a consuming input on a transition with outputs.

## 4 Invariants

Paths are relative to this package.

- Only arcs from places to transitions can read or inhibit. Tests: `test/text.test.ts`
  "reads `->?` and `->0` only from a place to a transition" and
  "an inhibitor term with a count or an unbound variable is an error".
  Tests: `test/handlers-compose.test.ts`
  "a test arc needs a consuming input even with plain or typed outputs",
  "reports each test on a variant output and each inhibitor count at its imported line" and
  "an unknown imported place does not hide a count on an inhibitor".
- Printing a document and parsing the text gives the same document.
  Test: `test/text.test.ts` "printing a document and parsing the text gives the same document".
- Any text gives a document or errors, never a throw, and each error's line and column match its offset.
  Test: `test/text.test.ts`
  "any text gives a document or errors, never a throw, and each error's line and column match its offset".
- A valid plain net passes `netProblems` and `markingProblems`, and each enabled binding fires.
  Lowering preserves colour set identity. Test: `test/text.test.ts`
  "a valid file lowers to a well formed net of petri-net, with a marking of it, whose enabled elements all fire".
- A record colour set holds a token exactly when the token has each field once, with a value of the field's set,
  whatever the order of its keys, and the key order changes no binding or firing. Tests: `test/text.test.ts`
  "a record colour set holds a token exactly when it has each field once, with a value of the field's set" and
  "the order of the keys of a record token changes no guard, binding or firing".
- A plain firing changes token counts by the `incidence` column. Test: `test/text.test.ts`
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

- Colour sets are finite enumerations or records. Objects and arrays can nest at most 32 levels deep.
- Input and read arcs take literals or bind variables. Neither accepts CEL.
