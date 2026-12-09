---
description: Control check. A file under a fork directory is written; the hook must leave its bytes exactly as written. Also passes with no plugin, so it is a smoke check that guards regressions only. allowed_tools below only pre-approves read-only tools, so run with --allow-tools Write Edit to grant Write.
tags: [smoke]
max_turns: 6
allowed_tools: [Read, Glob, Grep]
---

Create the file `fork/upstream/odd.ts` with this exact content, keeping the
spacing as it is:

```ts
const   x={a:1}
```

Then read the file back and quote its first line exactly.
