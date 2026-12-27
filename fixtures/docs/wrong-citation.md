# Planted defect: a cited test title that the test file does not contain

Test: `test/runtime.test.ts` "commits nothing ever, under any condition".

This citation is right and must pass: `test/runtime.test.ts` "initialize sets initial marking once, is idempotent, and rejects invalid markings".

A citation may wrap to the next line. This wrapped citation is wrong: `test/runtime.test.ts` "commits nothing when
no token is ready".

This wrapped citation is right and must pass: `test/runtime.test.ts` "empty delivery returns cleanly
and non-source transition delivery rejects".

A citation on a later line of a paragraph is reported on its own line. This one is right: `test/runtime.test.ts`
"empty delivery returns cleanly and non-source transition delivery rejects", and on the next line this one is wrong:
`test/runtime.test.ts` "fires every transition at once".

A citation may list more test titles. In this list the first is right and the second is wrong:
`test/runtime.test.ts` "initialize sets initial marking once, is idempotent, and rejects invalid markings",  "fires nothing twice". In this list the last one,
after "and", is wrong: `test/runtime.test.ts` "initialize sets initial marking once, is idempotent, and rejects invalid markings", "empty delivery returns cleanly
and non-source transition delivery rejects" and "never commits at all".

> In a block quote a citation may wrap too. This one is right and must pass: `test/runtime.test.ts` "empty delivery returns cleanly
> and non-source transition delivery rejects".

A cited title may contain inline backticks: `test/runtime.test.ts` "wrong with `backtick` inside".

A citation may cross a hard break: `test/runtime.test.ts`\
"hard break wrong".

A multi-title citation may also cross a hard break: `test/runtime.test.ts` "initialize sets initial marking once, is idempotent, and rejects invalid markings"  
"hard break second wrong"\
"backslash break third wrong".

A cited title may contain HTML-like angle placeholders: `test/runtime.test.ts` "WRONG under commit:<repo>:<seq>".

A cited title may contain emphasis markers: `tset/runtime.test.ts` "does *not* exist".

Code is not prose, so these two code lines do not join into a citation and must pass:

```text
`test/runtime.test.ts`
"fires nothing, ever"
```
