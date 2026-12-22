---
type: Policy
title: ak-auto-format knowledge
description: Design notes and decisions for the ak-auto-format async range formatter hook.
tags: [formatting, hooks, claude-code, plugin]
license: MIT
generated: { by: "omp/gemini-4-carbon", at: "2026-12-22T20:00:00Z" }
---

# ak-auto-format knowledge

## What it is

- One async `PostToolUse` hook on `Edit|Write|MultiEdit`.
- It formats the single file Claude just edited, then exits 0.
- It never blocks a turn. Its notes go to stderr only.

## Decisions (2026-12-09)

- Async only. A formatter does not need to block or inject context.
- Tracked files get range formatting only. Whole-file formatting of a
  tracked file would add unrelated diff lines.
- A range result that touches lines outside the edit is dropped.
  Tools widen ranges to the enclosing statement.
- The built-in default style applies only to new, untracked, non-ignored
  files in repos without their own formatter config.
- Gitignored untracked files are never formatted, also with the repo's own
  tool. They are often build output.
- Third-party directory names (`fork`, `external` by default) are skipped
  before any config lookup or tool start.
- State (the blocked-binary cache) lives in `CLAUDE_PLUGIN_DATA`, never in
  `CLAUDE_PLUGIN_ROOT`, which changes on update.
- The hook runs in exec form (`command` plus `args`), so paths with spaces
  stay one argument.
- Claude Code does not enforce `timeout` on an async command hook. The
  script keeps its own 15 s budget. `timeout: 30` stays in `hooks.json` as
  the plan asks.
- `.gitattributes` sets `* text=auto eol=lf`. Git for Windows defaults to
  `core.autocrlf=true`, and CRLF files fail the Biome lint.
- There is no `dist/` folder yet. The ak-gen generator will create it.

## Formatter table

| Language | Repo config | Range mode |
| --- | --- | --- |
| TS, JS, JSON, CSS | biome, prettier, dprint | prettier only |
| Python | ruff, black | ruff, black |
| Go | none (gofumpt, gofmt) | none |
| Rust | rustfmt.toml | none |
| Shell | .editorconfig | none |
| Markdown | markdownlint config | none |
| TOML | taplo.toml | none |

## Sources

- Claude Code hooks reference: <https://code.claude.com/docs/en/hooks>
  (checked 2026-12-09). The `timeout` row says it is not enforced with
  `async: true`.
- Plugin manifest reference:
  <https://code.claude.com/docs/en/plugins-reference> (checked 2026-12-09).
- Plugin evals: <https://code.claude.com/docs/en/plugin-evals>
  (checked 2026-12-09).
