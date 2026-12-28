# @petrus/petri-net

A `Net` lists places and transitions. Each transition has either direct `outputs` or typed result `variants`.
Either form can be a source: it has no incoming arcs and fires only on request.
The package is pure: it has no clock, no disk and no npm dependency.

Use `fire` to simulate a plain transition in one operation:

```ts
import type { ColourSet, Place, PlainTransition } from "@petrus/petri-net";
import { enabledBindings, fire, placeId, transitionId } from "@petrus/petri-net";

const job: ColourSet = { name: "Job", contains: (token) => typeof token === "string" };
const ready: Place = { id: placeId("ready"), colourSet: job };
const done: Place = { id: placeId("done"), colourSet: job };

const finish: PlainTransition<"j"> = {
 id: transitionId("finish"),
 variables: { j: job },
 guard: () => true,
 inputs: [{ place: ready, variables: ["j"] }],
 outputs: [{ place: done, expression: ({ j }) => [j] }],
};

const marking = { [ready.id]: ["job-1", "job-2"] };
enabledBindings(finish, marking); // [{ j: "job-1" }, { j: "job-2" }]

const fired = fire(finish, { j: "job-1" }, marking);
if (fired.ok) {
 // fired.value is { ready: ["job-2"], done: ["job-1"] }
} else {
 // fired.error is not-a-binding (the problems) or not-enabled (the tokens each place lacks)
}
```

To model work that takes time, separate reservation from completion. For example, while `finish` runs,
`"job-1"` is no longer on `ready` and is not yet on `done`.

- `fireSource` checks a source's binding and result and adds its outputs immediately.
- `reserveStep(net, marking, definitionOrder)` selects consuming transitions in definition order while inputs last.
  It returns the remaining marking and each reservation with its binding and consumed tokens.
- `completeTransition` takes a reserved binding, a result and the current marking. Only the chosen variant produces
  outputs. For `finish`, use `DEFAULT_RESULT` (`done` with value `null`).

`fireStep` is a shortcut for simulation. It produces plain outputs immediately but only reserves explicit variants.

- [docs/spec.md](docs/spec.md): tokens, arcs, bindings and firing: terms, invariants and failures, each with the
  test that proves it.
- [docs/steps.md](docs/steps.md): steps, selection policies and allocation, in the same form.
- [api/petri-net.api.md](api/petri-net.api.md): the public signatures. `pnpm lint:api` keeps it current.
