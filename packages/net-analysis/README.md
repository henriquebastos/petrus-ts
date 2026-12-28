# net-analysis

Use `createAnalysisContext({ net, initial })` and `runAnalyzers(context, defaultAnalyzers)` to check an authored
`@petrus/petri-net` net. The package imports only `@petrus/petri-net` and reads no clock or randomness.
It follows Jensen and Kristensen, _Coloured Petri Nets_ (2009), chapters 8 and 9, and Murata,
_Petri Nets: Properties, Analysis and Applications_ (1989), section VI.

## 1 What the analyzers explore

A route can hold an order even when neither endpoint has a token. For example, `auto_approve` moves one order
from `received` to `approved` in two operations:

| Event | `(received)` | `[auto_approve]` | `(approved)` | Effect |
| ----- | ------------ | ---------------- | ------------ | ------ |
| Initial marking | 1 | 0 | 0 | One order waits. |
| Reserve | 0 | 1 | 0 | The firing holds the order. |
| Complete `done` | 0 | 0 | 1 | The order becomes available. |

The sum of the place counts alone drops to zero. Include the active firing count `[auto_approve]` to prove conservation.
An unresolved firing still counts, even if work faults. Analysis models declared results, not worker failures or retries.

A **state** consists of the marking and the active firings with their bindings. A reservation consumes inputs and
adds one active firing. A completion removes one firing and produces the chosen variant's outputs.
The analyzers apply both operations to **every consuming transition**, including plain routes and sinks.
Plain transitions have one result, `done` with value `null`.

A **source** has no incoming arcs. The search excludes host arrivals.
Sources cannot grow the state space, prevent a deadlock, or appear as dead transitions.
To test a specific sequence of arrivals, use a [play](../net-play/README.md).

The **state space** is the graph of reachable states and operations. Breadth-first search gives shortest paths to
deadlocks and broken invariants. The search stops incomplete if another state would exceed `maxStates` (default 10,000).
`createAnalysisContext` snapshots inputs and shares one lazy search.
Arc methods keep their original `this`. Keep callbacks pure and their dependencies stable, including any
receiver fields they read.

`context.stateSpace()` reuses one `BoundaryStateSpace` with the authored `net`. `markings[i]` holds tokens on authored places.
`inFlight[i]` lists active firings with bindings, including repeats. Each `BoundaryEdge` in `parents` and `successors`
gives `from`, `to` and a `step`: `reserve` or `complete` with variant and value.
`parents` retains paths even at the limit. Only fully expanded states have a `successors` entry.

Supply every possible value in a finite `domain` for each consuming variant.
Without one, exploration checks return `unknown` and `context.stateSpace()` throws `RangeError`. Structural proofs can still succeed.

## 2 Verdicts

| Analyzer | `proved` | `refuted` |
| -------- | -------- | --------- |
| `boundednessAnalyzer` | Bounds for each place and active firing count | A prefix and a repeatable sequence that increases a count |
| `deadlockFreedomAnalyzer` | Every state with no possible internal operation is final | A path to a nonfinal dead state |
| `noDeadTransitionsAnalyzer` | Every consuming transition and explicit variant can occur | Dead transitions and variants |
| `placeInvariantsAnalyzer` | The weighted sum holds structurally or in every reachable state | A path to a different sum |
| `minimalSemiflowsAnalyzer` | All minimal nonnegative conservation laws | Never. Missing incidence or a row limit gives `unknown`. |

A final state has no active firing. Every place of one `finals` alternative holds a token, and all other places are empty.
Without `finals`, no dead state is final. A counterexample gives `reserve` and `complete` steps, including result values.
Deadlock and invariant counterexamples also give `marking` and `inFlight` separately.

An incomplete search can refute a property with a witness. It can prove that no transition is dead
if parent and successor edges show a reservation for each consuming transition and one completion per explicit variant.
Any result value counts. A missing witness leaves this check `unknown` until the search completes.
Other state-space proofs require a complete search. A policy can restrict which counterexamples occur.

## 3 Structural proofs

The **incidence matrix** C records the change in token counts for each operation.
For `AnalysisInput.incidence`, supply `places`, `changes` and `handlerChanges`. The last field holds the split
counts for every consuming transition, not just explicit variants. Use `LoweredNet.handlerIncidence` from
`@petrus/net-text` for this field. Plain net changes alone cannot describe the state between reservation and completion.

Each `inputs` column contains negative counts. Each `variants` entry gives the corresponding output counts.
The analyzer adds one active firing on reservation and subtracts one on completion. It excludes sources.
Supply counts only if they hold for every binding and result value of the variant. Otherwise omit incidence.

`checkPlaceInvariant` takes place `weights`, optional `handlerWeights` for active firings and an optional `constant`
(default: the initial sum). Weights and constants must be safe integers. Sums use `bigint`.
If the initial sum matches and w·C = 0, every operation preserves the sum, even on an unbounded net.
Otherwise the analyzer tries the state space: the operation that changes the sum might be unreachable.

A **P-semiflow** is a nonzero vector w ≥ 0 with w·C = 0. A minimal one uses no more places or firing counters
than necessary: no semiflow uses a strict subset. `minimalSemiflows` uses Farkas' algorithm (Martínez and Silva, 1982).
Its rows can grow exponentially. The context limits `maxSemiflowRows` to 1,000 by default.

## 4 Lower-level search

`exploreStateSpace(net, initial, { maxStates })` directly accepts **plain nets only**. It ignores sources and uses
one atomic `fire` per edge. Use the context analyzers instead to include reservations and completions.
Both searches ignore token order, place order and object key order. Guards and expressions must also ignore these orders.

Read and inhibitor arcs test the marking at reservation and change no counts.
`boundedness` can repeat a path if it preserves all original tokens, adds tokens and tests none of those additions for absence.
A counter with ever-changing values can exhaust the search limit without proving growth.

## 5 Invariants

- A repeated path must not inhibit itself. Tests: `test/analysis.test.ts`
  "takes no pump whose added tokens an inhibitor arc of the pump tests" and
  "a pump may add another key on the tested place, even if the prefix tests the added key".
- Test results hold through completion. Test: `test/pipeline.test.ts`
  "a reservation can complete after another firing invalidates both tests".
- The context shares a snapshot. Tests: `test/pipeline.test.ts`
  "explores the state space lazily and shares one exploration across multiple analyzers",
  "snapshots net structure so caller mutations cannot corrupt two-phase proofs",
  "a custom iterator cannot increase the number of permits a read requires",
  "a $kind proof keeps the $mode output receiver", "input methods retain private fields" and
  "a %s proof keeps the test receivers before and after exploration".
- The public graph hides private slots and keeps active firings and result choices. Tests: `test/pipeline.test.ts`
  "custom analyzers share a cached graph of authored markings, reservations and completions" and
  "the graph keeps every active binding and each result that can complete it", and `test/boundary.test.ts`
  "the search limit keeps the decoded parent even when expansion stops between results".
- Internal steps exclude sources and include plain reservations. Tests: `test/boundary.test.ts`
  "excludes host sources from automatic exploration, quiescence checks, dead-transition reports, and unbounded pumps" and
  "models ordinary routing transitions as two-phase and enforces conservation at reservation, completion, and held states".
- Both searches count parent edges at the limit. Tests: `test/analysis.test.ts`
  "a retained parent witnesses an atomic firing when the next binding exceeds the limit" and `test/boundary.test.ts`
  "a reservation witnesses a plain transition before its completion",
  "a retained completion witnesses a variant even when its value is not first in the domain" and
  "an unseen variant stays unknown until a successor witnesses it even if it returns to the initial state".
- Structural checks do not require payload enumeration. Test: `test/boundary.test.ts`
  "proves structural invariants and semiflows with [t] terms even when a variant has no finite domain".
- Verdicts distinguish authored places and active firings. Tests: `test/boundary.test.ts`
  "decodes bounds, deadlocks, dead variants, broken invariants, and avoids slot id collisions" and
  "detects unbounded consuming handler activations and non-final deadlocks with in-flight handlers".
- Direct search rejects explicit variants. Test: `test/boundary.test.ts` "exploreStateSpace rejects explicit variant transitions directly".
  For plain nets, paths replay and include step outcomes. Tests: `test/analysis.test.ts`
  "every edge is a firing, and the path to every state replays to its marking" and
  "every marking that steps of any policy reach is a state, so step semantics reach nothing more".
- Bounds and deadlocks agree with an independent model. Tests: `test/analysis.test.ts`
  "proves the model's bounds, and an unbounded verdict pumps: the pump fires again and adds tokens" and
  "refutes deadlock freedom and finds dead transitions exactly when the model does".
- Invariant sums are exact and structural proofs agree with exploration. Tests: `test/analysis.test.ts`
  "refutes an invariant with weights near 2^53, whose sums a float would round to the same number",
  "a structural proof is never refuted by the state space, for each minimal semiflow and for any weights" and
  "Farkas' algorithm finds exactly the minimal semiflows: each keeps every transition, and no smaller one exists".
