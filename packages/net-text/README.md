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
  and an arrow (`->`, `->?` or `->0`). A term is a variable or a JSON value, with an optional count: `2 * x, "a"` is Jensen's multiset
  ``2`x ++ 1`"a"``. A count is from 1 to 10,000. A bare arc denotes one `()`. Numbers are finite, as JSON has
  no infinity.
- A read arc `(p) -x->? [t]` binds like an input arc but leaves its tokens in place.
  Reads and inputs of one binding on one place add up.
- An inhibitor arc `(p) -x->0 [t]` blocks a binding if the place holds any token the inscription gives.
  No term may have a count. A bare `->0` tests for the absence of `()`, so it tests a `UNIT` place for emptiness.
- Input and read arcs bind variables. Their places must agree on each variable's colour set.
  Output and inhibitor arcs can use these variables or CEL expressions in backticks: ``-`n + 1`->``.
  A line ``guard [t] `n < 3` `` gives a transition a guard.
- `marking initial (p) <- terms` adds tokens to the initial marking.
- `final (a) + (b), (c)` lists final markings: one alternative is met when each of its places holds a token and
  every other place is empty, as in van der Aalst's proper completion.
- `invariant "name" (a) + 2 (b) - (c) = N` claims that the weighted token count is `N` in every reachable marking.

## 2 Expressions

`docs/expressions.md` lists the CEL functions, token conversions and checks for each binding.

## 3 The functions

- `parseNet(text)` gives a `NetDocument` and the syntax errors. A line with an error gives one error and is left
  out; the other lines are read.
- `lowerNet(document)` builds a `LoweredNet`: the `Net`, its initial marking, the finals, the invariants, the
  incidence matrix and the span of each place, transition and fact. Otherwise it lists every error, in source order.
  In the incidence matrix, each ordinary term moves `count` tokens. Read and inhibitor arcs contribute zero.
- `readNet(text)` does both. When a line does not parse, it returns only the syntax errors.
- `printNet(document)` writes a document back as text. It drops comments and spacing.
- `packages/net-play` shares the line reader in `src/reader.ts` and `printTerms(terms)` for markings.
- `whyNotIn(colourSet, token)` names the incorrect field of a record token.
- `formatDiagnostic(file, diagnostic)` gives `file:line:column: severity[code]: message` and the detail lines.

A span holds offsets in UTF-16 code units, and a line and a column from 1. The codes are:

- PT101 an unclosed string or expression, PT102 a character with no meaning, PT103 a lexeme the parser did not
  expect, PT104 a key twice in an object or a field twice in a record;
- PT201 a name declared twice, or a colour set named `UNIT`; PT202 an unknown colour set (a place of it gives no
  more errors), or one that a record field names before its line; PT203 an arc between two places or two
  transitions; PT204 a variable with two colour sets; PT205 an unbound variable on an output or inhibitor arc;
  PT206 an output or inhibitor variable of another colour set; PT207 a token outside its place's colour set;
  PT208 an unknown place or transition; PT209 a name in a marking;
- PT210 an expression that is not valid CEL or calls a function that is not allowed, PT211 an expression that
  fails or gives a wrong token for a binding, PT212 more than 10,000 bindings to check, PT213 an expression on an
  input or read arc or in a marking;
- PT214 weights of one place in an invariant that add up to more than a safe integer, PT215 a record colour set
  with more than 10,000 values;
- PT216 a read or inhibitor arc that does not go from a place to a transition, PT217 a count on an inhibitor arc.

## 4 Invariants

Paths are relative to this package.

- Only arcs from places to transitions can read or inhibit. Tests: `test/text.test.ts`
  "reads `->?` and `->0` only from a place to a transition" and
  "an inhibitor term with a count or an unbound variable is an error".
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

- Colour sets are finite lists of values or records of them. Input and read arcs cannot use CEL.
- A transition with handlers (`packages/runtime/docs/handlers.md`) is written as its expansion: a start
  transition, a busy place and an end transition.
