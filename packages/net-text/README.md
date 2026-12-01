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
final (done)
invariant "one holder" (mutex) + (busy) = 1
```

- `colour C = v | ...` declares a finite colour set of plain JSON values: strings, numbers, `true`, `false` and
  `null`. Objects and arrays are not tokens. `UNIT` is built in; its one value is `()`, the token `null`.
- `place (p): C` gives a place its colour set. A place that only a chain names has colour set `UNIT`.
- A chain joins places `(p)` and transitions `[t]` with arcs. An arc's inscription is a list of terms between `-`
  and `->`. A term is a variable or such a value, with an optional count: `2 * x, "a"` is Jensen's multiset
  ``2`x ++ 1`"a"``. A count is from 1 to 10,000. A bare `->` carries one `()`. Numbers are finite, as JSON has
  no infinity.
- A variable takes the colour set of the places it takes from; all of them must agree. An output arc may give only
  a variable that an input arc takes.
- A term of an output arc may be a CEL expression in backticks: ``-`n + 1`->``. It computes one token from the
  variables of the transition. A line ``guard [t] `n < 3` `` gives a transition a guard, also in CEL.
- `marking initial (p) <- terms` adds tokens to the initial marking.
- `final (a) + (b), (c)` lists final markings: one alternative is met when each of its places holds a token.
- `invariant "name" (a) + 2 (b) - (c) = N` claims that the weighted token count is `N` in every reachable marking.

## 2 Expressions

An expression is CEL (Common Expression Language), as `@marcbachmann/cel-js` 8.0.0 reads it. Lowering does these
things to keep the rules of `packages/petri-net/docs/spec.md`: guards and arc expressions are pure, deterministic
and stop.

- A token goes into CEL with the keys of each object sorted, so equal tokens give equal results. A safe integer is
  a CEL `int` and any other number a `double`. CEL does not mix them: `n + 1` fails for `n = 1.5`, and `n / 2` is
  integer division for `n = 7`. A result that JSON cannot hold, such as an integer above 2^53 − 1, infinity, bytes
  or a timestamp, is a failure.
- An expression may call only `has`, `size`, `contains`, `startsWith`, `endsWith`, `int`, `double`, `string`,
  `bool` and the comprehensions `all`, `exists`, `exists_one`, `map` and `filter`. A comprehension may hold one
  more, not two; a chain such as `l.filter(x, x > 0).map(x, x)` is not nested.
  `matches` can backtrack for a very long time, and the time zone functions read data of the host.
- A variable may not have a name that CEL keeps for itself, such as `type`, `map` or `for`, on a transition with an
  expression.
- Colour sets are finite, so lowering evaluates each expression for each binding of the variables that it and the
  guard read, at most 10,000 of them. An output expression is evaluated only where the guard is true. A failure, a guard that does
  not give true or false, or a token outside the colour set of the output place is an error at the expression. So a
  net that lowers never fails in an expression at run time.

## 3 The functions

- `parseNet(text)` gives a `NetDocument` and the syntax errors. A line with an error gives one error and is left
  out; the other lines are read.
- `lowerNet(document)` builds a `LoweredNet`: the `Net`, its initial marking, the finals, the invariants and the
  span of each place, transition and fact. Otherwise it lists every error, in source order.
- `readNet(text)` does both. When a line does not parse, it returns only the syntax errors.
- `printNet(document)` writes a document back as text. It drops comments and spacing.
- The line reader (`readLines`, `readTerms`, `readPlace`, `readTransition` and the others of `src/reader.ts`)
  reads lines of the same lexemes with the same PT101 to PT103 errors; `packages/net-play` reads plays with
  them. `printTerms(terms)` writes terms as a marking does.
- `formatDiagnostic(file, diagnostic)` gives `file:line:column: severity[code]: message` and the detail lines.

A span holds offsets in UTF-16 code units, and a line and a column from 1. The codes are PT101 (an unclosed
string), PT102 (a character with no meaning), PT103 (a lexeme the parser did not expect), PT201 (a name declared
twice, or a colour set named `UNIT`), PT202 (an unknown colour set; its place gives no more errors), PT203 (an arc between two places or two transitions), PT204 (a variable with
two colour sets), PT205 (an output variable that no input takes), PT206 (an output variable of another colour
set), PT207 (a token outside the colour set of its place), PT208 (an unknown place or transition), PT209 (a name in a
marking), PT210 (an expression that is not valid CEL or calls a function that is not allowed), PT211 (an expression
that fails or gives a wrong token for a binding), PT212 (more than 10,000 bindings to check), PT213 (an
expression on an input arc or in a marking) and PT214 (weights of one place in an invariant that add up to more
than a safe integer). PT101 is also an expression without its closing backtick.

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
- A token goes into CEL and comes back equal; CEL equality is token equality; equal tokens give equal results,
  whatever the order of their keys. Tests: `test/cel.test.ts` "a token goes into CEL and comes back equal",
  "CEL equality is token equality" and "equal tokens give equal results, whatever the order of their keys".
- A net that lowers never fails in an expression for a binding of its colour sets. Tests: `test/text.test.ts`
  "in a net that lowers, each guard gives true or false, and where it is true the output lands in its colour set"
  and "an expression that fails, or gives a wrong value, for one binding is an error at the expression".
- Each error points at the text it is about. Tests: `test/text.test.ts`
  "reports each line that does not parse once, at the first lexeme it did not expect, and reads the others" and
  "reports each error of the net at the text it is about, in source order".

## 5 Limits

- The colour sets are finite lists of values. A record colour set, an expression on an input arc, and read or
  inhibitor arcs are not in the format.
- A transition with handlers (`packages/runtime/docs/handlers.md`) is written as its expansion: a start
  transition, a busy place and an end transition.
