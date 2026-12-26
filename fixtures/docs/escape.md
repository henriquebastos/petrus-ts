# Planted defect: escapes outside repository root

Link escape: [escape](../../outside.md).
Inline escape: `../../outside.md`.
Symlink escape: [symlink](outside-link.md).
Symlink citation: `./outside-link.md` "outside secret".
Symlink parent escape (repo-relative): `docs/sub/docs-link/../../outside.md`.
Symlink parent escape (doc-relative): `./sub/docs-link/../../outside.md`.
Bracket escape: `../../outside[1].md`.
Space escape: `../../outside file.md`.
Plus escape: `docs/../../outside+file.md`.
Unicode escape: `docs/../../résumé.md`.
Double-slash escape: `docs//../../outside.md`.
Double-backtick escape: `` ../../outside.md ``.
Angle-bracket escape: [angle](<../../outside.md>).
Angle-paren escape: [paren](<../../outside(1).md>).
Wrapped link: [wrapped](
../../outside.md).
Titled escape: [titled](../../outside.md "name: example").
Reference escape: [ref][outside].
Wrapped ref escape: [wrapped-ref][wrapped-outside].
Valid titled link: [valid](too-long.md "Too long").
Valid query link: [valid-query](too-long.md?raw=1#top).
Valid command prose: `git diff README.md`.
Inline triple-backtick prose: ```foo``` `../../outside.md`.
File URL escapes: [file-single](file:/tmp/outside.md), ![file-img](file:/tmp/outside.png), [file-lh](file://localhost/tmp/outside.md), [file-lh-pct](file://%6cocalhost/tmp/outside.md), [file-rel](file:../../../outside.md), [file-bs](file:\tmp\outside.md), [file-ref-use][file-ref].
Malformed percent escapes: [bad-pct](%2e%2e/%2e%2e/outside.md%), [bad-utf8](..%2f..%2foutside.md%E0%A4%A), [utf8-sym](r%C3%A9sum%C3%A9-link.md?raw=1#top).
Query symlink escape: [query-sym](outside-link.md?raw=1).
Space symlink escape: `docs/space link.md` and `docs/external-dir/missing file.md`.
Percent-encoded fragment escape: [pct-hash](%23dir/../../../outside.md).
Percent-encoded colon escape: [pct-colon](notes%3A2026/../../../outside.md).
Entity escape: [entity](&period;&period;/&period;&period;/outside.md).
Escaped paren escape: [esc-paren](notes\)/../../../outside.md).
Escaped backtick before escape: Use \` before `../../outside.md`.
At-prefixed parent escape: `@docs/../../outside.md`.
Balanced-paren link escape: [paren-plain](notes(1)/../../../outside.md).
Combining-mark escape: `docs/../../café.md`.
Wrapped inline code span: `
../../outside.md
`.
Wrapped double-backtick citation: ``
test/ghost.ts
`` "missing".
Space file citation: `test/gates/missing file.test.ts` "dead title".
Blockquoted ref escape: [bq-ref][bq-outside].

> > Wrapped double blockquote:
> > `../../outside.md`.

- Outer

  - Inner

    [nested-outside]: ../../outside.md

[outside]: ../../outside.md
[wrapped-outside]:
  ../../outside.md

> [bq-outside]: ../../outside.md
[file-ref]: file:/tmp/outside.md

```ts
const literalLink = "[guide](missing.md)";
```

```ts excerpt
// ../../outside.ts
// ../../outside file.md
// docs/../../outside file.md
// docs/space link.md
// docs/gone file.md
```
