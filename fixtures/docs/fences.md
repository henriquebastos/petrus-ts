# Planted defect: tilde, blockquoted, nested-list, and unclosed fences

~~~ts
const tildeBad: number = "nope";
~~~

> ```ts
> const quoteBad: number = "nope";
> ```

- Parent

  - Child

    ```ts
    const nestedBad: number = "nope";
    ```

    ```ts excerpt
    // packages/runtime/src/gone.ts
    ```

    > ```ts
    > const nestedQuoteBad: number = "nope";
    > ```

- ```ts
  const inlineListBad: number = "nope";
  ```

Root-level indented tilde fence containing a four-space marker:

  ~~~ts
  const validTemplate = `
    ~~~
  `;
~~~

> - Outer
>
>   - Inner
>
>     ```ts
>     const quotedNestedBad: number = "nope";
>     ```

- Item

~~~ts
    ~~~
    parseInt(false);
    ~~~
    1;
~~~

Indented code block starting with fence chars:

    ```
    // ../../outside.ts

```ts
const unclosed: number = 1;
    ```
