---
description: A new untracked TypeScript file is created and the hook formats it with the built-in biome style (grader hook-formatted). Needs biome on PATH. allowed_tools below only pre-approves read-only tools, so run with --allow-tools Write Edit to grant Write.
tags: [smoke]
max_turns: 6
allowed_tools: [Read, Glob, Grep]
---

Create a file named `sum.ts` with this exact content:

```ts
export const sum=(a:number,b:number)=>{return a+b}
```

Then reply with one line that names the file you created.
