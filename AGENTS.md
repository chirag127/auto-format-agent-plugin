# AGENTS.md (ak-auto-format)

Instructions for coding agents working in this repo.

Read [repository knowledge](./okf/index.md), [marketplace rules](../../AGENTS.md),
and [workspace rules](C:/ws/AGENTS.md).

## What this repo is

- A Claude Code plugin named `ak-auto-format`. It has one async hook and no
  skills or agents.
- The hook is `hooks/scripts/format-hook.ts`. Its data table is
  `hooks/scripts/formatters.json`.
- Node 23.6 or newer runs the `.ts` file directly. There is no build step.

## Commands

| Job | Command |
| --- | --- |
| Install | `npm install` |
| Typecheck | `npm run typecheck` |
| Lint | `npm run lint` |
| Test | `npm test` |
| Validate | `claude plugin validate .` |
| Evals | `claude plugin eval . --allow-tools Write Edit` (needs `biome` on `PATH`) |

Healthy output looks like this:

```text
$ npm run typecheck
> tsc --noEmit
(no output, exit 0)

$ npm run lint
> biome check hooks tests
Checked 6 files in 20ms. No fixes applied.

$ npm test
ℹ tests 48
ℹ suites 0
ℹ pass 47
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0

$ claude plugin validate .
⚠ Found 1 plugin directory warning:
  ❯ .claude-plugin/plugin.json icon: No icon (ICON_MISSING). ...
✔ Validation passed
```

The skipped test is the N2 file symlink case. It skips when the OS does not
allow symlinks (EPERM on Windows without Developer Mode or admin rights).
With symlinks allowed, the count is `pass 48`, `skipped 0`.

The ICON_MISSING warning is a plugin directory check only. It does not change
the result. The plugin ships no icon yet.

Tests that need a real formatter (biome, ruff, rustfmt, markdownlint-cli2,
taplo) skip themselves when the tool is missing.

## Rules

- Every hook entry in `hooks/hooks.json` stays `"async": true`.
- Keep state in `CLAUDE_PLUGIN_DATA`. Never write to `CLAUDE_PLUGIN_ROOT`.
- Never weaken or skip a failing test. Fix the code instead.
- Bug fixes start with a failing test.
- Keep the repo free of personal paths, hostnames, keys and tokens.
- Short sentences in all docs.
