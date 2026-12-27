# petri-net steps

A step starts compatible bindings together. This file uses the terms of [spec.md](spec.md).

## 1 Terms

- A **step** lists binding elements in firing order. Like Jensen's multiset, it may be empty or contain duplicates.
- A **selection policy** orders and filters `enabledAutomaticElements`: consuming transitions in definition order,
  then their enabled bindings. The default, `definitionOrder`, preserves this order. A policy must be pure and deterministic.
  Use `enabledElements` for inspection: it includes sources too.
- **Allocation** takes each element whose inputs earlier elements left free in the pre-step marking.

`reserveStep(net, marking, policy)` consumes inputs without evaluating outputs. It returns `marking` and `reserved`.
Complete each reserved firing separately, including ordinary routes and sinks.
`fireStep` uses the same allocation but produces plain outputs immediately. Explicit variants still require completion.

## 2 Invariants

Each invariant names the test that proves it. Paths are relative to this package.

- Plain transitions and transitions with explicit variants compete for the same tokens. Tests: `test/handlers.test.ts`
  "pure and indexed engines share conflict resolution between plain transitions and variant transitions" and
  "pure and indexed reservation steps agree with an independent output-free reference oracle on mixed plain and variant nets".
- `fireStep` matches an independent allocation model on plain nets.
  Test: `test/step.test.ts` "fires the elements and gives the marking that the model's allocation gives".
- One resource token admits one binding element per step, and the policy's order decides who gets it.
  Tests: `test/step.test.ts` "fires each element whose tokens are still free, so one resource token admits one
  answer per step", "the policy's order decides which element gets a shared token".
- A token that a step produces is not used in the same step.
  Test: `test/step.test.ts` "a token that the step produces is not used in the same step".
- On a plain net, replaying a `fireStep` result one element at a time with `fire` gives the same tokens.
  Test: `test/step.test.ts` "replaying the fired elements one by one gives the step's tokens".

## 3 Failures

- A policy that selects a source or an unknown transition causes an error.
  Test: `test/handlers.test.ts` "reserveStep and reserveStepIndexed exclude sources, reject source selections, and never evaluate outputs".
  Test: `test/step.test.ts` "a policy that names a transition outside the net is a bug, so it throws".

## 4 Boundaries

A policy cannot remember earlier steps. Allocation checks any binding the policy supplies against the remaining tokens.
Test: `test/step.test.ts` "normalizes invented bindings before checking the guard".

## 5 Indexed steps

`indexMarking(net, marking)` builds an index in stored token order. Only the current owner can use it.
`reserveStepIndexed`, `stepIndexed` and `addTokensIndexed` consume the owner before callbacks run.
Use the returned `indexed` owner after a step. If a reservation returns `refreshError`, the inputs are already gone.
Apply the journal and rebuild the index from the resulting marking before the next selection.
Test: `test/indexed-step.test.ts` "a failed refresh preserves the reservation journal but prevents further selection".
`enabledElementsIndexed`, `enabledAutomaticElementsIndexed` and `markingOfIndexed` read without consuming.

`fireSourceIndexed` and `completeTransitionIndexed` validate and compute outputs before consuming the owner.
A returned error leaves the owner usable. Tests: `test/handlers.test.ts`
"a source checks its guard once per delivery in both engines",
"fireSource and fireSourceIndexed fire typed and concise sources and reject non-sources" and
"completeTransitionIndexed matches completeTransition, notifies downstream transitions, and stays atomic on error".

Both indexed steps accept an optional limit after the policy. If the allocated step exceeds the limit,
the engine returns an unchanged marking and journal with `limited: true`. It never truncates a step. Tests: `test/indexed-step.test.ts`
"a firing limit refuses the whole allocated step and preserves its journal for a later attempt",
"a firing limit counts allocated elements rather than competing policy candidates".

Each place groups equal tokens by value and keeps each group in arrival order.
The first token represents its group. When that token changes, a guard or join key can see a different object key order.
The engine then rebuilds affected candidates and their cached demands. A change in count alone preserves the cache.

The index tracks which candidates depend on each value, even when a guard rejects a combination.
It updates all variable domains before refreshing candidates. New values combine only within the declared join buckets.
The engine sorts enabled candidates by the arrival numbers of their representatives in variable declaration order.
Allocation uses separate counts to reserve inputs. It reuses cached demands and validates new bindings in full.

- Front changes preserve the representative object and binding order.
  Test: `test/indexed-step.test.ts` "changed fronts rebuild bindings with the first surviving token object".
- Front changes replace cached expression demand and join membership.
  Tests: `test/indexed-step.test.ts` "front changes replace expression demand and its watchers",
  "front changes move join buckets and create newly matching combinations".
- Count changes update expression demands without repeating guards or expressions.
  Test: `test/indexed-step.test.ts`
  "expression demand watchers enable cached candidates without rerunning guards or expressions".
- A drained index retains no obsolete token copies, candidates, join entries, or watcher keys.
  Retired bindings leave the lookup cache even when a caller retains their occurrences.
  Arrival counters and fixed per-net containers may remain.
  Test: `test/indexed-step.test.ts` "draining and refilling a net retains no obsolete token or candidate entries".
- Duplicate and invented elements obey the same allocation rules.
  Test: `test/indexed-step.test.ts`
  "invented and duplicate policy elements use remaining counts and validate their own transition".
- A policy can reuse a retired binding. Allocation validates it against the current marking without changing its representation.
  Test: `test/indexed-step.test.ts`
  "a policy can reuse a retired binding after equal tokens return with a different representation".
- An indexed step does not key unchanged tokens or repeat cached guards.
  Test: `test/step.test.ts` "an indexed step does not key unchanged tokens or rerun cached guards".
- Consumed owners reject reads and mutations, even after a callback failure.
  Tests: `test/indexed-step.test.ts` "consumed owners reject every read and mutation, including after an empty addition",
  "policy and output failures leave the old owner spent", "candidate failures during an addition leave the old owner spent".

The readable `journal` contains ordered `remove(place, index)`, `append(place, tokens)`, and `drop(place)` operations.
Each removal index refers to the array after preceding operations. A drop deletes an empty place.
A refill appends the place to the marking's key order. Apply the journal in order, then call
`clearJournalIndexed(indexed)` after persistence succeeds. This consumes the owner and returns an owner with an empty
journal. It does not change the marking or the candidates.
Test: `test/indexed-step.test.ts` "journal replay preserves token order and place order through removal, drop and refill".

Policies receive all enabled automatic elements. Building this list costs at least linear time in its length.
The stored arrival array uses binary search for a removal index, followed by array compaction.
Thus removal still moves array entries even though it does not key or enumerate unchanged tokens.

## 6 Declared joins

`Transition.joinKeys` optionally assigns a pure, deterministic key function to some declared variables.
A true guard must imply equal join keys for all listed variables. The indexed engine combines values only within
matching buckets. An incorrect declaration silently omits bindings. The net author must prove the implication.
The pure functions ignore this optimization and remain an oracle. A variable shared by several arcs needs no
declaration: its first arc supplies values, and the other arcs supply count requirements.

- Valid declarations preserve the unjoined oracle, including arrival order.
  Test: `test/indexed-step.test.ts` "P4: valid join keys preserve the unjoined oracle across additions and steps".
- Partial joins and many-to-one keys preserve the oracle and check only matching combinations.
  Tests: `test/indexed-step.test.ts` "partial many-to-one joins preserve the oracle when an unjoined variable arrives",
  "a join bucket retains other values when one value leaves".
- Enumeration fixes the arriving value before candidate lookup or guard evaluation. Each combination has one key
  per domain, in declaration order.
  Test: `test/indexed-step.test.ts` "a fixed arrival enumerates only its combinations, before guard evaluation".
- A broken declaration can omit enabled elements.
  Test: `test/indexed-step.test.ts` "P4 detects a broken join declaration by finding a counterexample".
- Join names must name declared variables.
  Test: `test/net-problems.test.ts` "reports a join key for an undeclared variable".
