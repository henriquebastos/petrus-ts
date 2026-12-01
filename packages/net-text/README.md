# net-text

A text format for coloured nets of `@petrus/petri-net`, so an agent can write a net, read the errors at their line
and column, and correct it. The package is pure: it imports only `@petrus/petri-net`. Files use the extension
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
final (done)
invariant "one holder" (mutex) + (busy) = 1
```

- `colour C = v | ...` declares a finite colour set of JSON values. `UNIT` is built in; its one value is `()`, the
  token `null`.
- `place (p): C` gives a place its colour set. A place that only a chain names has colour set `UNIT`.
- A chain joins places `(p)` and transitions `[t]` with arcs. An arc's inscription is a list of terms between `-`
  and `->`. A term is a variable or a JSON value, with an optional count: `2 * x, "a"` is Jensen's multiset
  ``2`x ++ 1`"a"``. A count is from 1 to 10,000. A bare `->` carries one `()`. Numbers are finite, as JSON has
  no infinity.
- A variable takes the colour set of the places it takes from; all of them must agree. An output arc may give only
  a variable that an input arc takes. There are no guards and no computed expressions yet.
- `marking initial (p) <- terms` adds tokens to the initial marking.
- `final (a) + (b), (c)` lists final markings: one alternative is met when each of its places holds a token.
- `invariant "name" (a) + 2 (b) - (c) = N` claims that the weighted token count is `N` in every reachable marking.

## 2 The functions

- `parseNet(text)` gives a `NetDocument` and the syntax errors. A line with an error gives one error and is left
  out; the other lines are read.
- `lowerNet(document)` builds a `LoweredNet`: the `Net`, its initial marking, the finals, the invariants and the
  span of each place, transition and fact. Otherwise it lists every error, in source order.
- `readNet(text)` does both. When a line does not parse, it returns only the syntax errors.
- `printNet(document)` writes a document back as text. It drops comments and spacing.
- `formatDiagnostic(file, diagnostic)` gives `file:line:column: severity[code]: message` and the detail lines.

A span holds offsets in UTF-16 code units, and a line and a column from 1. The codes are PT101 (an unclosed
string), PT102 (a character with no meaning), PT103 (a lexeme the parser did not expect), PT201 (a name declared
twice, or a colour set named `UNIT`), PT202 (an unknown colour set; its place gives no more errors), PT203 (an arc between two places or two transitions), PT204 (a variable with
two colour sets), PT205 (an output variable that no input takes), PT206 (an output variable of another colour
set), PT207 (a token outside the colour set of its place), PT208 (an unknown place) and PT209 (a name in a marking).

## 3 Invariants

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
- Each error points at the text it is about. Tests: `test/text.test.ts`
  "reports each line that does not parse once, at the first lexeme it did not expect, and reads the others" and
  "reports each error of the net at the text it is about, in source order".

## 4 Limits

- The colour sets are finite lists of values, and arcs carry variables and values. A guard, a computed arc
  expression, a record colour set and read or inhibitor arcs are not in the format.
- A transition with handlers (`packages/runtime/docs/handlers.md`) is written as its expansion: a start
  transition, a busy place and an end transition.
