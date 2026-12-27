# Expressions in a net file

A guard and a term of an output arc may be CEL (Common Expression Language), as `@marcbachmann/cel-js` 8.0.0 reads
it. Lowering does these things to keep the rules of `packages/petri-net/docs/spec.md`: guards and arc expressions
are pure, deterministic and stop. Paths are relative to `packages/net-text`.

## 1 Rules

- A token goes into CEL with the keys of each object sorted, so equal tokens give equal results. A safe integer is
  a CEL `int` and any other number a `double`. CEL does not mix them: `n + 1` fails for `n = 1.5`, and `n / 2` is
  integer division for `n = 7`. A result that JSON cannot hold, such as an integer above 2^53 − 1, infinity, bytes
  or a timestamp, is a failure.
- A guard reads a field of a record as `o.amount`. An output expression such as `{"id": o.id, "amount": 500}`
  builds an object, and its values may have different types.
  CEL drops the keys `__proto__`, `constructor` and `prototype` from an object it builds, so a record with such a
  field gets PT211 "field … is missing" for an output expression that writes it. Use another field name.
- An expression may call only `has`, `size`, `contains`, `startsWith`, `endsWith`, `int`, `double`, `string`,
  `bool` and the comprehensions `all`, `exists`, `exists_one`, `map` and `filter`. A comprehension may hold one
  more, not two; a chain such as `l.filter(x, x > 0).map(x, x)` is not nested.
  `matches` can backtrack for a very long time, and the time zone functions read data of the host.
- A variable may not have a name that CEL keeps for itself, such as `type`, `map` or `for`, on a transition with an
  expression.
- A guard reads only input variables. A variant output can also read its result parameter.
  For example, `variant paid(receipt: Receipt):` makes `receipt` available only on that variant's output arcs.
  A parameter cannot reuse an input variable's name.
- Lowering counts combinations of values for the variables that the expression and its guard read.
  This includes the result parameter if the expression reads it. More than 10,000 combinations gives PT212,
  even if the guard rejects some. Lowering checks each output only where the guard holds.
  Evaluation failure, a non-boolean guard or a token outside the output colour set gives PT211 at the expression.

## 2 Invariants

- A token goes into CEL and comes back equal; CEL equality is token equality; equal tokens give equal results,
  whatever the order of their keys. Tests: `test/cel.test.ts` "a token goes into CEL and comes back equal",
  "CEL equality is token equality" and "equal tokens give equal results, whatever the order of their keys".
- A net that lowers never fails in an expression for a binding of its colour sets. Tests: `test/text.test.ts`
  "in a net that lowers, each guard gives true or false, and where it is true the output lands in its colour set"
  and "an expression that fails, or gives a wrong value, for one binding is an error at the expression".
- A variant parameter cannot hide an input variable used by a guard. Test: `test/handlers-compose.test.ts`
  "supports typed variant payloads, typed sources, plain [t] invariants, and rejects source [s] invariants and isolated transitions".
- A guard reads the field of a record, and an output that builds a record outside the colour set of its place is
  an error that names the field. Test: `test/text.test.ts`
  "a guard reads a field, and an output expression builds a record, checked for each binding".
