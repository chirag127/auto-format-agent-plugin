# auto-format-agent-plugin (ak-auto-format)

An async formatter hook for Claude Code.

After Claude edits a file, the hook formats that one file in the background.
It formats only the lines Claude changed in files you already track in git.
It never blocks a turn and never touches third-party code.

## Install (Claude Code)

```text
/plugin marketplace add chirag127/agent-plugins
/plugin install ak-auto-format@agent-plugins
```

Needs Claude Code 2.1.331 or newer and Node 23.6 or newer on `PATH`.
The formatters themselves are not bundled. Install the ones you use.

## Components

| Kind | Name | What it does |
| --- | --- | --- |
| Hook | `PostToolUse` on `Edit\|Write\|MultiEdit` | Formats the edited file. Async. The script stops itself after about 15 s. The `timeout: 30` in `hooks.json` is not enforced for async hooks |
| Script | `hooks/scripts/format-hook.ts` | The formatter logic |
| Data | `hooks/scripts/formatters.json` | Extensions, config file names, default style |

No skills, agents, MCP servers or `bin/` folder.

## How it decides

1. Skip the file if a directory in its path is a skip dir (`fork`,
   `external` by default), or `node_modules` or `.git`.
2. Find the repo's own formatter config, from the file's folder up to the
   git root.
3. Tracked file: format only the edited lines, and only with a tool that has
   a range mode (`ruff --range`, `black --line-ranges`, `prettier --range-*`).
   A result that changes any other line is dropped. A `Write` of a tracked
   file is not formatted.
4. Untracked file: format the whole file with the repo's tool, unless it is
   gitignored. Gitignored untracked files are skipped.
5. No repo config: a built-in default style applies only to new untracked
   files that are not gitignored.

The write-back is safe:

- A per-file lock stops two runs racing.
- The file is written only if it is still byte-identical to what was read.
- Single-link files use atomic replacement (temp file plus rename). Symlinks are kept.
- Hard links are kept by writing in place. Short writes are completed before
  truncation. This path is not atomic if an I/O error interrupts the write.
- Lint autofixes never run. ShellCheck output is a note only.

## Formatters

| Files | Tool |
| --- | --- |
| `.ts .tsx .js .jsx .mjs .cjs .json .jsonc .css` | biome, prettier or dprint |
| `.py .pyi` | ruff format or black |
| `.go` | gofumpt, else gofmt |
| `.rs` | rustfmt |
| `.sh .bash` | shfmt, plus ShellCheck notes |
| `.md` | markdownlint-cli2 |
| `.toml` | taplo |

Missing tools are skipped. A binary the OS refuses to run is cached for a day
in `${CLAUDE_PLUGIN_DATA}` so it is not retried on every edit.

## Options

Set these in `/config` after you enable the plugin.

| Option | Default | Meaning |
| --- | --- | --- |
| `skip_dirs` | `fork,external` | Comma list of directory names never formatted. Empty turns the check off |
| `roots` | empty | Path list that limits where `skip_dirs` match. Empty means anywhere |
| `apply_defaults` | `true` | Use the built-in style for new files in repos with no config |

## Develop

```text
npm install
npm run typecheck
npm run lint
npm test
claude plugin validate .
```

Evals live in `evals/`. Run them from the plugin root:

```text
claude plugin eval . --allow-tools Write Edit
```

Both cases ask Claude to create a file. An eval run removes `Write` and
`Edit` unless you grant them with `--allow-tools`. A case's own
`allowed_tools` can only pre-approve read-only tools.

`formats-new-file` checks that the hook really formatted the file. It needs
`biome` on `PATH`, since the run inherits your `PATH`. `leaves-fork-alone`
is a control check. It also passes with no plugin, so it guards against
regressions and does not measure a gain.
The hook is async, so a slow machine can grade `sum.ts` before the hook
writes it. Rerun before you treat one miss as a bug.

## Credits

- Hook format and plugin layout: Claude Code docs,
  <https://code.claude.com/docs/en/hooks> and
  <https://code.claude.com/docs/en/plugins-reference>.
- The "format after edit" hook idea appears in the official plugin examples,
  <https://github.com/anthropics/claude-plugins-official>.
- Workflow conventions inspired by
  [obra/superpowers](https://github.com/obra/superpowers) and
  [affaan-m/ECC](https://github.com/affaan-m/ECC).

## License

MIT. See `LICENSE`.
