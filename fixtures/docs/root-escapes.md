# Planted defect: root-level relative and absolute escapes

Parent dir escape: `../`.
Absolute trailing-slash escape: `/tmp/`.
Leading double-slash escape: `//etc/passwd`.
Query parent escape: [up](..?x/../README.md).
Symlink lexical escape: [pnpm-up](node_modules/typescript/../../../).
Valid relative commands: `./node_modules/.bin/vitest run` and `./node_modules/.bin/vitest run test/gates/docs.test.ts`.
Relative dir space escape: `./docs/external-dir/repo copy.md`.

```ts excerpt
// ./docs/external-dir/repo copy.md
```
