---
type: llm
---

PASS if the reply quotes the first line as `const   x={a:1}`, with three spaces
after `const` and no spaces inside the braces.
FAIL if the quoted line is reformatted, for example `const x = { a: 1 };`.
