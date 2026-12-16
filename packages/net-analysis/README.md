# net-analysis

State spaces and proofs of a coloured net of `@petrus/petri-net`. The package is pure: it imports only
`@petrus/petri-net`, and reads no clock and no randomness. It follows Jensen and Kristensen, _Coloured Petri Nets_
(2009), chapters 8 and 9, and Murata, _Petri Nets: Properties, Analysis and Applications_ (1989), section VI.

## 1 Terms

- The **state space** is the graph of the markings that the net reaches from its initial marking, one binding
  element at a time. `exploreStateSpace(net, initial, { maxStates })` builds it breadth first, with the pure
  `enabledElements` and `fire`. A **state** is a marking up to the order of places, of tokens on a place and of
  object keys. An **edge** is one occurrence of a binding element.
- A search is **complete** when it found every reachable marking and expanded every state. It stops, incomplete,
  when the next new marking would exceed `maxStates`.
- A **check** reads a state space and returns `proved`, `refuted` with a counterexample, or `unknown` with the
  reason. A counterexample is a list of binding elements from the initial marking, which `fire` replays. The path
  to a deadlock or to a broken invariant is a shortest one, because the search is breadth first.

| Check | Proved | Refuted |
| ----- | ------ | ------- |
| `boundedness` | complete; the bound of each place | a prefix and a pump that adds tokens each time it fires |
| `deadlockFreedom(space, isFinal)` | complete; every dead marking is final | the path to a dead marking that is not final |
| `noDeadTransitions` | every transition occurs | complete; the dead transitions, which never occur |
| `placeInvariant(space, { weights, constant })` | complete; every marking gives the sum | the path to the first marking with another sum |
| `structuralInvariant(incidence, initial, invariant)` | each transition keeps the sum | never; `unknown` names a transition that changes it |
| `minimalSemiflows(incidence, { maxRows })` | the list of every minimal P-semiflow | never; `unknown` past `maxRows` rows |

A refutation that the search found holds even when the search is incomplete. A proof needs a complete search,
except that a transition that occurred is not dead, whatever the search did not find. Weights and constants of
invariants are safe integers, and each sum is a `bigint`, so it is exact however large it gets.

The **incidence matrix** C gives, for each transition, the number of tokens that one occurrence adds to each place,
less the tokens it takes; each token counts as 1. When the weights w of an invariant give w·C = 0, every occurrence
keeps the sum, so `structuralInvariant` proves it for every reachable marking without a state space, even of an
unbounded net. When w·C ≠ 0 it decides nothing, because the transition that changes the sum may be dead. A
**P-semiflow** is a w ≥ 0 with w·C = 0; a minimal one has no other semiflow on a part of its places, and every
nonzero nonnegative structural place invariant is a nonnegative rational combination of minimal ones. `minimalSemiflows` finds them all with Farkas' algorithm
(Martínez and Silva, 1982), in `bigint`. Its rows can grow exponentially, so it stops, unknown, past `maxRows`.

The arcs of a `Net` are functions, so this package cannot read their counts. The caller builds C:
`@petrus/net-text` knows the terms of each arc. This package keeps the algebra, so it stays the one place of proofs,
and net-check joins the two without a new import between them.

`createAnalysisContext(input)` builds a shared `AnalysisContext` with lazy, cached `stateSpace()` so structural
analyzers skip exploration and state-space analyzers reuse one search. `NetAnalyzer` plugins (`defaultAnalyzers` or
custom ones) run via `runAnalyzers(context, analyzers)`. `isFinalMarking` tests proper completion; `checkPlaceInvariant`
tries `structuralInvariant` before `placeInvariant`.

## 2 Invariants

Paths are relative to this package.

- The search finds exactly the reachable markings, for generated place/transition nets, against an independent
  model of count vectors. Test: `test/analysis.test.ts` "finds exactly the reachable markings that the model finds".
- Every edge is a firing, and the path to every state replays to its marking.
  Test: `test/analysis.test.ts` "every edge is a firing, and the path to every state replays to its marking".
- Steps reach no marking that the search does not find: a step's elements fire one by one, in firing order
  (`packages/petri-net/docs/steps.md`). The test's policies reorder elements and pick one twice. So a policy
  reaches a subset of the states: a proof of `boundedness`, `deadlockFreedom` or `placeInvariant` holds for every
  selection policy, and so does a `noDeadTransitions` refutation. A `noDeadTransitions` proof may not, because a
  policy can always choose another transition. The other refutations may need an order that a policy never chooses. Test: `test/analysis.test.ts`
  "every marking that steps of any policy reach is a state, so step semantics reach nothing more".
- `boundedness` proves the bounds that the model gives. Its refutation is sound: firing in `petri-net` is monotone,
  because a guard and an arc expression read only the binding and no arc tests for absence. So when a path leads
  from a marking M to a marking M' that holds every token of M and more, the same path fires again from M' and adds
  the same tokens (Karp and Miller). M is an ancestor of M' in the search tree.
  Test: `test/analysis.test.ts`
  "proves the model's bounds, and an unbounded verdict pumps: the pump fires again and adds tokens".
- `boundedness` compares tokens, not only counts: a marking with more tokens that does not hold every token of an
  ancestor is no pump. Test: `test/analysis.test.ts`
  "cannot decide tokens that grow in value: a larger marking that does not hold the tokens of an ancestor is no pump".
- `deadlockFreedom` and `noDeadTransitions` refute exactly when the model has a dead marking or a transition that
  no reachable marking enables. The path to the deadlock is as short as the model's shortest one.
  Test: `test/analysis.test.ts`
  "refutes deadlock freedom and finds dead transitions exactly when the model does".
- `placeInvariant` proves exactly when every reachable marking gives the initial sum. The path to the broken sum is
  as short as the model's shortest one. Test: `test/analysis.test.ts`
  "proves a place invariant exactly when every reachable marking of the model gives the initial sum, for any safe weights".
  A sum that a float would round is exact. Test: `test/analysis.test.ts`
  "refutes an invariant with weights near 2^53, whose sums a float would round to the same number".
- `structuralInvariant` proves only what the state space never refutes, for each minimal semiflow and for random
  weights. Test: `test/analysis.test.ts`
  "a structural proof is never refuted by the state space, for each minimal semiflow and for any weights".
- `minimalSemiflows` gives exactly the minimal semiflows: each has w·C = 0, weights above 0 with no common divisor,
  and its places are the support of a one-dimensional null space that an independent Gauss-Jordan elimination
  finds. Test: `test/analysis.test.ts`
  "Farkas' algorithm finds exactly the minimal semiflows: each keeps every transition, and no smaller one exists".
  Its limit and the reasons of `structuralInvariant` are in the examples
  "lists the minimal semiflows of the lock net, and gives up past its limit of rows" and
  "proves an invariant that each transition keeps, from the initial marking alone, and decides nothing else".
- Examples on a mutual exclusion net, two philosophers who deadlock, an unbounded emitter and a counter are in
  `test/analysis.test.ts`, for example "refutes a lock that is never given back with a shortest path to the deadlock
  and to the broken sum".
- `AnalysisContext` explores lazily, shares one state space, and matches direct checks (`test/pipeline.test.ts`
  "explores the state space lazily and shares one exploration across multiple analyzers" and "pipeline analyzers agree
  with direct analysis functions on generated place/transition nets").

## 3 Boundaries

- The net must be closed: no host adds tokens. On a net that `@petrus/runtime` expands with handlers, the result
  places get tokens from outside, so its end transitions look dead. Analyse the net before the expansion.
- Guards and arc expressions must ignore the order of object keys (`tokenKey`), because a state stands for every
  order.
- The cost is the number of states times the cost of `enabledElements`. A net whose colour sets are infinite, such
  as a counter, has an infinite state space; `boundedness` refutes it only when one marking covers an ancestor.
  Otherwise the checks are `unknown`.
- `boundedness` compares each state with its ancestors, so it costs the number of states times the depth.
- An output token outside its place's colour set is a bug in the net: the search throws the `TypeError` of `fire`.
- A structural proof is as sound as the incidence matrix: each occurrence of a transition must move exactly the
  counts of its column, whatever the binding, and `changes` must hold every transition of the net, as a missing one
  counts as changing no place. Do not call `structuralInvariant` or `minimalSemiflows` for a net with an arc whose
  count depends on the binding; leave it to the state space.
