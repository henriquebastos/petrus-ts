# petri-net specification

Petrus uses the enabling rule from Jensen and Kristensen, _Coloured Petri Nets_ (2009), definition 4.2.
A consuming transition can start when its guard holds, its inputs are available and its tests pass.
Petrus separates that start from the choice of a result. [steps.md](steps.md) covers simultaneous starts.

## 1 Terms

- A **token** is a JSON value. `tokenKey` compares values regardless of object key order.
- A **colour set** is a type of tokens. `ColourSet` has a name and a membership test, `contains`.
- A **place** holds a multiset of tokens of its colour set. A `PlaceId` names it.
- A **marking** is a JSON object that lists tokens in arrival order for each nonempty place.
- A **net** lists places and transitions. Each entry in `Net.transitions` has an id, variables, a guard and input arcs.
  A `PlainTransition` gives `outputs` directly. A `HandlerTransition` groups outputs by result in `variants`.
- A **binding** gives each variable a value of its colour set and satisfies the guard.
  A transition and a binding form a **binding element**.
- A **variable input arc** takes one token per entry in its variable list. Each variable must occur on a variable input or read arc.
  The engine cannot infer values from guards or expressions.
- An **expression input arc** computes the tokens to take from the binding. Demands from the same place add up.
- A **read arc** binds like an input but takes no tokens. On one binding, input and read demands add up.
- An **inhibitor arc** blocks a binding when any token it lists occurs on its place.
- A **source** has no incoming arcs: no consuming, read or inhibitor arcs. Only the host or a manual simulation fires it.
  Every other transition must have a consuming input. Sinks consume tokens but produce none.
  Test: `test/handlers.test.ts` "reads and inhibitors require a consuming input even when a transition has outputs".
- A **result** names a variant and supplies a value of its colour set. `variantsOf` treats direct outputs as
  one variant with `DEFAULT_RESULT`, `{ variant: "done", value: null }`.
  An explicit variant's output expressions read the starting binding and the result value.
  Its optional `domain` lists values for analysis. Execution checks `value.contains`, not membership in `domain`.

Guards and arc expressions must be pure and deterministic. The indexed engine caches guards and input demands.
Use token values, not object identity, prototypes or frozen state.
Callbacks can inspect object key order, but state-space analysis requires them to ignore it.

## 2 Firing

- `fireSource` checks the binding, guard and result and adds the chosen outputs in one operation.
  It rejects consuming transitions. A source cannot reserve or complete separately.
  Tests: `test/handlers.test.ts` "classifies sources by absence of incoming arcs and distinguishes explicit variants",
  "fireSource and fireSourceIndexed fire typed and concise sources and reject non-sources" and
  "reserveTransition matches input consumption, records per-arc inputs, and rejects sources".
- `reserveTransition` consumes the inputs of one enabled automatic binding without evaluating outputs.
  A binding with zero consuming demand is not enabled, even if an input arc computes an empty list.
  Tests: `test/handlers.test.ts` "rejects automatic bindings that consume zero tokens, even with expression input arcs" and
  "reserveStep and reserveStepIndexed exclude sources, reject source selections, and never evaluate outputs".
- `completeTransition` checks the original binding and result, then adds only the chosen variant's outputs.
  It neither consumes inputs nor repeats the tests. The caller tracks which reservations remain active.
  Both operations return the new marking and the tokens moved on each nonempty arc in order.
  Parallel arcs have distinct ids. Tests: `test/handlers.test.ts`
  "captures actual FIFO consumed token representations per arc without rerunning input expressions and avoids arc ID collisions" and
  "completeTransition preserves parallel identical output arcs by stable arc ID and supports concise transitions and sinks".
- For a plain transition, `fire` combines consumption and production. It succeeds exactly for enabled bindings.
  Tests: `test/fire.test.ts` "fires exactly the bindings that enabledBindings lists",
  "moves exactly the tokens of the arcs" and "does not change the marking it reads".
  The model distinguishes missing expression inputs from an exact token count. Tests: `../../../test/gates/property.test.ts`
  "the model property finds the off-by-one that rejects an exact token count",
  "the model property finds the firing that ignores a nonempty expression input" and
  "both fixtures reject zero demand on automatic transitions but allow sources".

## 3 Bindings and markings

- Bindings use JSON zero for either sign of zero and ordinary objects for null-prototype records.
  Consumption evidence keeps the original tokens. Tests: `test/handlers.test.ts`
  "explicit bindings normalize zero once before guards, tests and outputs" and
  `test/indexed-step.test.ts` "retained bindings normalize nested null prototypes without changing the token taken".
- `enabledBindings` lists each enabled binding once, in variable declaration order.
  Values come from variable input arcs before read arcs, in arc order, then arrival order.
  Tests: `test/model.test.ts` "enabledBindings lists each binding the model enables, once" and
  `test/fire.test.ts` "lists each enabled binding once: variables in declaration order, values in arrival order",
  "takes a variable's values only from the places of its own arcs" and
  "takes a variable's values only from variable input arcs, in their order".
- Arc declarations follow indexed entries, not custom iterators. Test: `test/handlers.test.ts`
  "the indexed entries of %s supply bindings even with a different iterator".
- Tests do not move tokens. Tests: `test/fire.test.ts` "a read arc binds a variable and firing leaves its tokens",
  "read and input arcs from one place add up",
  "an inhibitor arc disables a binding while its place holds a token that the arc gives" and
  "an inhibitor expression must give tokens of its place".
- Reservations record the tested tokens, including empty lists, with stable arc ids.
  Tests: `test/handlers.test.ts` "a reservation binds a read and records the absent values without consuming them" and
  "a reservation records each test once and completion never repeats it".
- `matchesReadBinding` compares read tokens with the bound values in declaration order.
  Test: `test/handlers.test.ts` "variable reads match own binding values in order, including repetitions".
- Firing removes the first equal token and drops empty places.
  Tests: `test/fire.test.ts` "treats tokens with equal JSON values as equal, whatever the key order",
  "removes a place that has no tokens left" and `test/marking.test.ts`
  "keeps tokens in arrival order and removes the first equal token".
- Repeated variables require equal tokens for every occurrence.
  Tests: `test/fire.test.ts` "takes one token for each entry, so a variable listed twice takes two equal tokens" and
  "a variable on two input arcs needs an equal token on both places".
- An input expression runs only after the binding passes validation, including its guard.
  Tests: `test/fire.test.ts` "runs an expression input arc only for right values and a true guard",
  "takes the tokens that an expression input arc computes, and is enabled only when they are there" and
  "adds the tokens of an expression input arc to the tokens of a variable arc from the same place".
- Sequences of plain firings preserve the model's token order, even on places named `constructor` or `__proto__`.
  Test: `test/model.test.ts` "any sequence of firings matches the model".

## 4 Failures

- `not-a-binding` lists missing, extra or mistyped values, a false guard or zero demand on an automatic transition.
  `not-enabled` lists missing input and read tokens and any inhibitor matches. Tests: `test/fire.test.ts`
  "reports each wrong value as not-a-binding and does not run the guard",
  "reports a false guard as not-a-binding" and "reports the tokens that each input place lacks as not-enabled".
- An unknown variant or a value outside its colour set gives `not-a-result`.
  Test: `test/handlers.test.ts` "resultProblems checks declared own variants and concise default outcomes".
- An arc expression that gives a token outside its place's colour set is a net bug. It raises `TypeError`.
  Tests: `test/fire.test.ts` "throws a TypeError for an output token outside its place's colour set, a bug in the net" and
  "throws a TypeError for an input token outside its place's colour set, a bug in the net".
- `removeTokens` throws `RangeError` for a missing token.
  Test: `test/marking.test.ts` "refuses to remove a token that is not there, which only a bug can cause".
- `netProblems` checks ids, arc endpoints, variables, colour set identity, join keys and variant domains.
  A transition needs at least one consuming input or output arc across all variants.
  Tests: `test/handlers.test.ts` "netProblems validates transitions, isolation, duplicate ids, variant arcs, domains, variables, and joinKeys" and
  `test/net-problems.test.ts` "checks read variables and the places of read and inhibitor arcs" and
  "checks variables on variable input arcs only, and checks the place of an expression input arc".
- `markingProblems` checks place membership, nonempty token lists and token types.
  Test: `test/net-problems.test.ts` "reports a place outside the net, an empty place, and a token outside its colour set".

## 5 Cost

`enabledBindings` tries the product of the distinct candidate values for each variable.
An expression input arc adds no factor. It runs at most once per combination.
Test: `examples/classics/test/dining-philosophers.test.ts` "computes the forks once for each distinct hungry philosopher in one enabledBindings call".
