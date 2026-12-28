# petri-net steps

A step starts compatible bindings together. This file uses the terms of [spec.md](spec.md).

## 1 Terms

- A **step** lists binding elements in firing order. Like Jensen's multiset, it may be empty or contain duplicates.
- A **selection policy** orders and filters `enabledAutomaticElements`: consuming transitions in definition order,
  then their enabled bindings. The default, `definitionOrder`, preserves this order. A policy must be pure and deterministic.
  Use `enabledElements` for inspection: it includes sources too.
- **Allocation** checks every binding against the marking before the step. Only consuming inputs reserve tokens.
  In policy order, skip a binding if its inputs are no longer free or it would create a cycle in the replay order.
- A reader precedes other bindings that consume the same token value from the same place.
  In a synchronous step an inhibitor also precedes a plain transition that produces the prohibited token.
  Reservations produce nothing. Among bindings ready to replay, take the first in policy order.

`reserveStep(net, marking, policy)` consumes inputs without evaluating outputs. It returns `marking` and `reserved`.
Complete each reserved firing separately, including ordinary routes and sinks.
`fireStep` uses the same allocation but produces plain outputs immediately. Explicit variants still require completion.

## 2 Invariants

- Plain transitions and transitions with explicit variants compete for the same tokens. Tests: `test/handlers.test.ts`
  "pure and indexed engines share conflict resolution between plain transitions and variant transitions" and
  "pure and indexed reservation steps agree with an independent output-free reference oracle on mixed plain and variant nets".
- `fireStep` matches an independent allocation model on plain nets.
  Test: `test/step.test.ts` "fires the elements and gives the marking that the model's allocation gives".
- Tests do not reserve tokens. Test: `test/step.test.ts`
  "readers and a consumer of one token fire in one step, the readers first",
  "an element that tests a place empty fires in one step with one that produces into it, and comes first",
  "of two elements whose order makes a cycle, the first in policy order fires",
  "without read and inhibitor arcs, the log keeps the policy order" and
  "a step appends outputs in replay order".
- Reservations order reads without evaluating outputs. Tests: `test/step.test.ts`
  "reservations order a reader before a consumer without testing for future outputs" and
  "reservations skip a read cycle in policy order and leave the skipped inputs free".
- Policy order breaks ties for a shared token.
  Tests: `test/step.test.ts` "fires each element whose tokens are still free, so one resource token admits one
  answer per step", "the policy's order decides which element gets a shared token".
- Outputs cannot feed the same step.
  Test: `test/step.test.ts` "a token that the step produces is not used in the same step".
- Sequential replay preserves a plain step's tokens.
  Tests: `test/step.test.ts` "replaying the fired elements one by one gives the step's tokens" and
  `test/indexed-step.test.ts` "replay and rebuilt reservations preserve a representative shared by two variables".

## 3 Failures

- Policies cannot select sources or unknown transitions.
  Test: `test/handlers.test.ts` "reserveStep and reserveStepIndexed exclude sources, reject source selections, and never evaluate outputs".
  Test: `test/step.test.ts` "a policy that names a transition outside the net is a bug, so it throws".

## 4 Boundaries

Policies may return immutable arrays. Test: `test/handlers.test.ts`
"all four step APIs accept a policy result that freezes itself during construction".

Allocation checks policy-supplied bindings.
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
the engine returns an unchanged marking and journal with `limited: true`. Below one credit it skips outputs. It never truncates a step. Tests: `test/indexed-step.test.ts`
"a firing limit refuses the whole allocated step and preserves its journal for a later attempt",
"a firing limit counts allocated elements rather than competing policy candidates",
"less than one firing credit skips outputs even with an enabled inhibitor competitor".

The first token of each value represents that value. Replacing it can change the object key order.
The engine then rebuilds affected candidates. A count change alone preserves the cache.

The index tracks which candidates depend on each value, even when a guard rejects a combination.
It updates all variable domains before refreshing candidates. New values combine only within the declared join buckets.
The engine sorts enabled candidates by the arrival numbers of their representatives in variable declaration order.
Allocation uses separate counts to reserve inputs. It reuses cached demands and validates new bindings in full.

- Count changes update test arcs without repeating their expressions. Tests: `test/indexed-step.test.ts`
  "read and inhibitor watchers track counts without repeating expressions" and
  "the journal appends in replay order and a cycle costs only one start".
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

Listing enabled bindings takes at least linear time. Binary search locates a removal, but compaction still moves entries.

## 6 Declared joins

`Transition.joinKeys` optionally assigns a pure, deterministic key function to some declared variables.
A true guard must imply equal join keys for all listed variables. The indexed engine combines values only within
matching buckets. An incorrect declaration silently omits bindings. The net author must prove the implication.
Pure execution ignores join keys. For a shared variable, the first arc supplies values. Other arcs require counts.
Join methods keep their receiver. Test: `test/handlers.test.ts`
"a variable read keeps the join method receiver when updating the index".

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
