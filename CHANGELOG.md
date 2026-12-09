# Changelog

All notable changes to `ak-auto-format` are documented here.

## Unreleased

- Add `.gitattributes` with `* text=auto eol=lf`. A Windows clone with `core.autocrlf=true` no longer fails `npm run lint`.
- README: the async hook's `timeout: 30` is not enforced. The script stops itself after about 15 s.

## 0.2.0 - 2026-12-09

- Renamed from `ak-format` (`format-agent-plugin`) to `ak-auto-format` (`auto-format-agent-plugin`).
- The test-only environment variables are now `AK_AUTO_FORMAT_BLOCK_CACHE` and `AK_AUTO_FORMAT_LOCK_DIR`.
- The blocked-binary cache file is now `ak-auto-format-blocked.json`. The old cache is not read. It only costs one retry per blocked tool.
- No merges. Behavior is unchanged.

## 0.1.0 - 2026-12-09

- Initial public release.
- Async `PostToolUse` hook (`Edit|Write|MultiEdit`) with per-file locking and compare-and-swap atomic write-back.
- Range-only formatting for git-tracked files (`ruff --range`, `black --line-ranges`, `prettier --range-*`), discarding any output that touches lines outside the edited range.
- Automatic skipping of gitignored files, third-party directories (`fork`, `external`), vendored paths (`node_modules`, `.git`), and missing formatters.
- Data-driven `formatters.json` configuration and `userConfig` options (`skip_dirs`, `roots`, `apply_defaults`).
- Persistent blocked-binary cache in `CLAUDE_PLUGIN_DATA`.
