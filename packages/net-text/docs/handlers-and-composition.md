# Handlers and composition in a net file

A `.pnet` file can declare handler transitions and compose sub-nets by port fusion while staying pure:
`@petrus/net-text` imports only `@petrus/petri-net` and `@marcbachmann/cel-js`, never `@petrus/runtime` or `node:fs`.
Paths are relative to `packages/net-text`.

## 1 Declarative handler transitions

A `handler [t]` line marks transition `t` as a handler whose input arcs come from chains `(p) -x-> [t]` and whose
outputs come from one or more `variant` lines below it:

```text
(waiting) -p-> [work]
(mutex) -l-> [work]
handler [work]
  variant ok: -p-> (done), -l-> (mutex)
  variant err: -p-> (failed), -l-> (mutex)
invariant "one holder" (mutex) + (work:busy) = 1
```

- Each `variant name: arc (p), ...` lists zero or more output arcs and must immediately follow its `handler [t]`
  line with no intervening non-`variant` statements. An output arc may use input variables, literals or CEL
  expressions, checked under any `guard [t]`.
- Direct chain output arcs from a handler transition are refused (PT216), as are a `variant` without a `handler`
  above it (including after an unrelated statement) and a `handler` with no variants.
- Lowering enforces max nesting depth 32 on colour sets (PT215), guaranteeing every busy binding stays at
  most 33 deep so generated counterexample plays always parse.
- Lowering produces two pure projections on `LoweredNet`:
  - `net` (authored places and plain transitions) plus `handlers` (`HandlerSpec[]`, structurally compatible with
    `packages/runtime/docs/handlers.md` `HandlerTransition` for `withHandlers`).
  - `analysisNet`: expands each handler `[t]` to `[t] -> (t:busy) -> [t:v]` for each variant `v`, with no external
    `t:result` place, so formal checks and plays run on a closed two-phase-locking net. When `handlers` is empty,
    `analysisNet` is `net`.
- `incidence` covers `analysisNet`, so 2PL invariants such as `(mutex) + (work:busy) = 1` prove structurally.
- `sources.places` maps `(t:busy)` to `handler [t]`; `sources.transitions` maps `[t]` to `handler [t]` and `[t:v]`
  to its `variant` line.

## 2 Port fusion composition (`use` and `fuse`)

A net can import sub-nets with `use alias = "./sub.pnet"` and fuse boundary places with `fuse a.out = b.in`:

```text
net pipeline
use a = "./sub-a.pnet"
use b = "./sub-b.pnet"
fuse a.out = b.ready
final (b.done)
```

- `readNet(source, { file, readFile })` resolves paths relative to `file` with normalized POSIX `/` segments via an
  iterative explicit-stack loader, rejecting missing files, missing callbacks and arbitrarily deep cycles (PT217)
  while allowing diamond imports.
- Imported places, transitions and handlers are prefixed `alias.name` (and `alias.h:busy`, `alias.h:v` for handlers).
- Imported `invariant` statements are preserved with prefixed names (`alias.<name>`), remapped weights (summed across
  fused places, checked for PT214 overflow), and `span.file`. `final` is module-local: a composed net declares its own
  global `final` line rather than inheriting sub-module finals.
- `fuse left = right` checks that both boundary places have equivalent finite colour sets (the same set of tokens up
  to object key order, otherwise PT218), merges them into one canonical place, unifies their colour sets so
  `netProblems` holds, and records fused aliases in `LoweredNet.placeAliases` so nested compositions and plays can
  still address fused aliases. Initial markings on fused places merge and incidence deltas sum.
- Imported spans carry `span.file` set to the originating module path; `formatDiagnostic` prints `span.file` when set.
  `sources.uses` and `sources.fuses` are preserved recursively across nested imports (`alias.childAlias`).
  `sources.fuses` holds one primary span per canonical fused place: an outer `fuse` overrides an inner child `fuse`
  span on that canonical place.

## 3 Invariants

- Handler lowering builds a pure base net, `HandlerSpec[]`, a closed 2PL `analysisNet` whose busy colour set enforces
  the handler guard, and matching incidence and spans. Tests: `test/handlers-compose.test.ts`
  "lowers handler [t] into a pure base net and handler specs",
  "projects handler [t] into a closed 2PL analysisNet and exact incidence matrix",
  "enforces the handler guard on the busy place colour set and busy unpacking",
  "points handler start, busy place and variant transitions at their declaration spans" and
  "generated handler nets lower to well-formed nets whose analysisNet firings match the incidence matrix".
- Module composition verifies colour-set equivalence, preserves imported invariants and `placeAliases`, supports
  transitive, nested and diamond fusion, preserves file origins and rejects deep cycles and mismatches. Tests:
  `test/handlers-compose.test.ts`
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
