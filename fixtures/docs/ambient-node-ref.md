# Planted defect: ambient reference must not leak to other snippets

```ts
/// <reference types="node" />
export const leaked: string | undefined = process.env.HOME;
```
