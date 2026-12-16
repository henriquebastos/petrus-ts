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
invariant "one holder" (mutex) + [work] = 1
```

- Each `variant name: arc (p), ...` lists zero or more output arcs and must immediately follow its `handler [t]`
  line with no intervening non-`variant` statements. An output arc may use input variables, literals or CEL
  expressions, checked under any `guard [t]`.
- Direct chain output arcs from a handler transition are refused (PT216), as are a `variant` without a `handler`
  above it (including after an unrelated statement) and a `handler` with no variants.
- Lowering enforces max nesting depth 32 on colour sets (PT215), keeping tokens within the parser nesting bound.
- Lowering produces one authored `Net` on `LoweredNet`:
  - `net` holds authored places, plain transitions, and first-class `net.handlers` (`HandlerTransition[]` from
    `@petrus/petri-net`, also exposed as `LoweredNet.handlers`) with zero synthetic `:busy` or `:result` places.
- `incidence` covers plain transitions and `handlerIncidence` covers each handler's reserve inputs and per-variant
  outputs, so conservation invariants such as `(mutex) + [work] = 1` prove structurally.
- `sources.transitions` maps `[t]` to `handler [t]`; `sources.variants` maps `(t, v)` to its `variant` line.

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
- Imported places, transitions and handlers are prefixed `alias.name`.
- Imported `invariant` statements are preserved with prefixed names (`alias.<name>`), remapped place weights (summed
  across fused places, checked for PT214 overflow), prefixed `handlerWeights`, and `span.file`. `final` is module-local:
  a composed net declares its own global `final` line rather than inheriting sub-module finals.
- `fuse left = right` checks that both boundary places have equivalent finite colour sets (the same set of tokens up
  to object key order, otherwise PT218), merges them into one canonical place, unifies their colour sets so
  `netProblems` holds, and records fused aliases in `LoweredNet.placeAliases` so nested compositions and plays can
  still address fused aliases. Initial markings on fused places merge and incidence deltas sum.
- Imported spans carry `span.file` set to the originating module path; `formatDiagnostic` prints `span.file` when set.
  `sources.uses` and `sources.fuses` are preserved recursively across nested imports (`alias.childAlias`).
  `sources.fuses` holds one primary span per canonical fused place: an outer `fuse` overrides an inner child `fuse`
  span on that canonical place.

## 3 Invariants

- Handler lowering builds first-class `net.handlers` without synthetic places, records `handlerIncidence`,
  `handlerWeights` and declaration spans, and enforces guards on reserve. Tests: `test/handlers-compose.test.ts`
  "lowers handler [t] into first-class net.handlers without synthetic places",
  "executes handler [t] via reserveHandler/completeHandler and records handlerIncidence and handlerWeights",
  "enforces the handler guard on reserveHandler and rejects bad completions",
  "points handler and variant lines at their exact declaration spans" and
  "generated handler nets lower to well-formed nets whose reserve/complete steps match handlerIncidence".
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
