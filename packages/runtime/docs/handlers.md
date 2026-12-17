# 1 Native executions and handler transitions

Plain transitions fire atomically inside the admission or settlement commit. Handler transitions cross the durable
boundary: reserving inputs and creating a coordinator in one transaction, launching one owned native Durable task,
and completing with a declared variant result only after that task becomes terminal.

## 1a Authoring

`HandlerTransition` in `src/handlers.ts` (re-exported from `@petrus/petri-net`) declares variables, a guard, input
arcs, and result variants. Each variant has a value colour set and output arcs that read the original binding and the
result value. `HandlerResult` is `{ variant, value }`.

`execution(transition, task)` in `src/execution.ts` pairs that declaration with a native Durable task.
The task receives `ExecutionInput`: `{ id, transition, binding, startedAt }`.
Its phases and checkpoint types remain native. Executions with different checkpoint unions and hooks can share
one runtime without casts. Install native child task definitions in the Harness registry too.
Task names must be unique in that registry.

Test: `test/execution.test.ts`
"registers unrelated native tasks and preserves their input, ownership, checkpoints and results".

The task owns retries, sleeps, children, and abort behavior. Petrus adds neither automatic retries nor a cancellation
result. An uncaught native error faults the execution. A completed, failed, or aborted outcome can carry a declared
result. A missing result, fault, or orphan leaves the reservation unresolved.
Tests: `test/execution.test.ts` "keeps the native task's abort result",
"leaves an uncaught native error faulted instead of adding retries or a result".

Plain transitions in `RuntimeOptions.net` fire atomically without creating Durable tasks or consuming `startLimit`.
`runtime.net` is the authored net itself, with first-class `handlers` and zero synthetic `:busy`, `:result`, or
`:<variant>` places or transitions.

## 1b First-class handler boundary

Each handler transition `h` executes directly at the transition boundary via `@petrus/petri-net`:

- `reserveHandler` consumes `h`'s input tokens and logs `{ kind: "reserve", opId, transition, binding, at }`.
- `completeHandler` validates the declared `{ variant, value }`, produces that variant's output tokens on the authored
  places, and logs `{ kind: "complete", opId, transition, variant, value, at }`.

The pure engine remains the replay oracle.
Tests: `../petri-net/test/handlers.test.ts`
"reserveHandler consumes inputs and leaves outputs untouched while completeHandler produces only the chosen variant",
"completeHandlerIndexed matches pure completeHandler and rejects undeclared variants or invalid result values".

## 1c Atomic boundaries

- Admission/stepping fires plain transitions (`occurrence`), reserves enabled handlers (`reserve`), charges the handler
  start budget, and creates coordinators together.
- Launch creates one owned worker, records its launch receipt, and stores an `allSettled` wait together.
- Native task phases perform the work. `completing` does not release tokens: ordinary owned children must end first.
- Settlement validates the terminal result, records the `complete` log entry, indexes its `c:<opId>` completion key,
  produces variant outputs, and advances downstream plain occurrences and permitted handler reservations.
  The coordinator ends in that transaction.

An operation id is `<transition>/<reserve log index>`. It is unique within one instance, not across conversations.
External services need this id together with the instance identity for idempotency or fencing.
Task invocation can repeat after a crash. A retained terminal execution is not rerun merely because settlement failed.

Terminal task records discard checkpoints. A conversation-scoped `petrus.native-launch` document retains each
coordinator's worker reference. Allocation creates an initialized empty receipt; launch fills it atomically.
Recovery checks the retained task's owner, conversation, and input. A missing receipt or inconsistent worker is an error.

Tests: `test/coordination.test.ts`
"allocation creates one coordinator, launch creates one owned execution, and resolve refuses live coordination",
"crashes around allocation, launch, termination and settlement preserve one result and one worker".
The classical test `examples/classics/test/mutual-exclusion.test.ts`
"holds the mutex through native completion and both owned children, under generated completion orders and crashes"
checks held resources and boundary-net replay with two owned children.

## 1d Settlement and limits

Completions apply before policy-selected downstream reservations. A paused start budget cannot prevent existing
in-flight operations from completing or plain transitions from firing. Result validation also runs for duplicates.
The first recorded completion wins. Host ingress requests cannot use `c:` or `start-limit:` prefixes.

See [spec.md](spec.md) for the durable start budget, [aborts.md](aborts.md) for cancellation,
[delays.md](delays.md) for native sleeps, and [broken-instances.md](broken-instances.md) for operator resolution.

A resource token prevents overlapping operations within the net. It cannot stop an external effect that survives
a dead process. Such a resource needs its own lease or fence. The start budget does not bound native child creation,
explicit retries, or external spending.
