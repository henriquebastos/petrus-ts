# Handlers and composition in a net file

`handler [t]` declares explicit result variants for a transition. A source has no incoming arcs.
Read and inhibitor arcs require a consuming input, even when a variant has outputs (PT222).

## 1 Choose the outputs by result

A process holds the lock until `work` completes. Either result returns the lock:

```text
(waiting) -p-> [work]
(mutex) -l-> [work]
handler [work]
  variant ok: -p-> (done), -l-> (mutex)
  variant err: -p-> (failed), -l-> (mutex)
marking initial (waiting) <- ()
marking initial (mutex) <- ()
final (done) + (mutex), (failed) + (mutex)
invariant "one holder" (mutex) + [work] = 1
```

Each `variant` lists zero or more output arcs. For example, `variant drop:` completes without producing tokens.
A variant without a parameter carries `UNIT`, whose only value is `()`.
A transition with direct outputs instead of a `handler` declaration has one implicit unit variant, `done`.

Put all variants immediately after the `handler` statement. Another statement ends the group.
PT216 reports a variant outside a group, a handler without variants, or direct chain outputs on a handler.
PT216 also reports a transition with neither consuming inputs nor outputs on any variant.
Use only `->` on variant outputs. The arrows `->?` and `->0` give PT221.

## 2 Supply a typed result

The host supplies one order to the `arrive` source. The plain `route` transition can then move it to `done`:

```text
colour Order = "a" | "b"
place (paid): Order
place (done): Order
handler [arrive]
  variant ok(o: Order): -o-> (paid)
(paid) -o-> [route] -o-> (done)
```

`complete [arrive] ok <- "a"` in a [play](../../net-play/README.md) adds `"a"` to `paid` immediately.
There is no reservation for `arrive`. `reserve [route] o = "a"` consumes the token.
`complete [route] done` then puts it on `done`.

To pause routing, add `(paused) ->0 [route]`. The host can still deliver orders while `paused` holds a token.
The inhibitor blocks new reservations, not completions. An order already in `route` can finish.

An explicit variant can declare one parameter of a finite colour set, including a record.
The parameter is local to that variant's outputs. Use it as a token or in a [CEL expression](expressions.md).
Guards and inhibitors see variables from input and read arcs. A parameter cannot hide either kind of variable (PT201),
use an unknown colour set (PT202), or have the name `true`, `false` or `null` (PT103).

## 3 Lowering and conservation

- `LoweredNet.net.transitions` lists both forms in first-use order within a module. `LoweredNet.handlers` is the
  subset with explicit variants. Lowering adds no places for work in progress or results.
- `sources.transitions` points to the first use of a plain transition or its `handler` declaration.
  `sources.variants` indexes each `variant` line by transition id and variant name.
- `incidence` records the combined token changes for a plain firing. `handlerIncidence` separates reservation
  inputs from outputs per variant for **every consuming transition**, including routes and sinks.
  Both maps omit test arcs.
- In an invariant, `[t]` counts active firings of `t`. Lowering stores these weights in `handlerWeights`.
  A source never stays active, so `[arrive]` in an invariant gives PT208. Internal proofs exclude arrivals.

## 4 Port fusion (`use` and `fuse`)

A net can import sub-nets with `use alias = "./sub.pnet"` and fuse boundary places with `fuse a.out = b.in`:

```text
net pipeline
use a = "./sub-a.pnet"
use b = "./sub-b.pnet"
fuse a.out = b.ready
final (b.done)
```

- `readNet(source, { file, readFile })` resolves paths relative to `file` using POSIX path rules.
  Two modules may import the same file. Missing files, missing callbacks and import cycles give PT217.
- Imported places and transitions take names of the form `alias.name`.
- Imported invariants keep their file spans. Lowering prefixes their names and transition ids with the alias.
  It adds the weights of fused places and checks for overflow (PT214).
  A composed net declares its own `final` line instead of inheriting the alternatives of its imports.
- `fuse left = right` requires both places to accept the same tokens, ignoring object key order (PT218).
  Lowering merges the places, unifies their colour sets, combines their initial tokens and adds their token changes.
  It also redirects reads and inhibitors to the merged place.
  `LoweredNet.placeAliases` lets other modules and plays use either name.
- Imported spans carry `span.file` set to the originating module path; `formatDiagnostic` prints `span.file` when set.
  `sources.uses` and `sources.fuses` are preserved recursively across nested imports (`alias.childAlias`).
  `sources.fuses` holds one primary span per canonical fused place: an outer `fuse` overrides an inner child `fuse`
  span on that canonical place.

## 5 Invariants

- A transition tests the marking only when it reserves consuming inputs. Completion uses the reserved binding.
  Tests: `test/handlers-compose.test.ts`
  "reservation records the tests and completion uses the original read and typed result",
  "a test arc needs a consuming input even with plain or typed outputs" and
  "read and inhibitor arcs alone leave plain and explicit transitions isolated".
- With a valid output, PT222 points to the first resolved read or uncounted inhibitor,
  even if another output is invalid.
  An unresolved consuming input takes precedence. Tests: `test/handlers-compose.test.ts`
  "a bad variant output does not hide a missing consuming input when another output is valid",
  "an unresolved output or test does not hide a missing consuming input" and
  "an unresolved input or invalid variant output does not imply a missing consuming input".
- Sources accept typed results but have no active firing count. Plain routes have one.
  Tests: `test/handlers-compose.test.ts`
  "supports typed variant payloads, typed sources, plain [t] invariants, and rejects source [s] invariants and isolated transitions" and
  "plain nets have empty handlers and populate two-phase handlerIncidence for consuming transitions".
- Lowering preserves guards, result variants, token counts and declaration spans in one net.
  Tests: `test/handlers-compose.test.ts`
  "lowers handler [t] into unified net.transitions without synthetic places",
  "enforces the handler guard on reserveTransition and rejects bad completions",
  "points handler and variant lines at their exact declaration spans" and
  "generated handler nets lower to well-formed nets whose reserve/complete steps match handlerIncidence".
- Module composition verifies colour-set equivalence, preserves imported invariants and `placeAliases`, supports
  transitive, nested and diamond fusion, preserves file origins and rejects deep cycles and mismatches. Tests:
  `test/handlers-compose.test.ts`
  "fusion preserves tests and read bindings but counts only token movements",
  "composes modules via port fusion, verifies ColourSet equivalence and fires end to end",
  "preserves file origins, use spans and fuse spans across composed modules",
  "preserves imported invariants across fusion, keeps finals module-local and checks invariant overflow/collisions",
  "supports transitive fusion, self-loop incidence summing, initial marking merge and root glue chains",
  "supports nested composition, preserves nested uses/fuses/placeAliases and handles POSIX paths",
  "handles deep import cycles, failing diamonds and large diagnostic lists without stack overflow",
  "composed nets with port fusion have well-formed nets whose firings match the merged incidence matrix",
  "deduplicates enum colour values so fusion direction never changes CEL binding counts",
  "enforces max token nesting depth of 32 on record colour sets",
  "reports use errors: missing readFile, duplicate alias, missing file, cycles and sub-module errors" and
  "reports fuse errors for unknown places and incompatible colour sets".
