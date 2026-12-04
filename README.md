# OpenCode TODO

**A task list that stays with your session.**

Session-local [todo.txt](https://github.com/todotxt/todo.txt) for OpenCode V2.
Tools for the agent. A sidebar for you. Plain text you can edit.

[![npm version](https://img.shields.io/npm/v/opencode-session-todo)](https://www.npmjs.com/package/opencode-session-todo)

## Get started

Add to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-session-todo",
      "options": {
        "sidebarLimit": 5,
      },
    },
  ],
}
```

Reload OpenCode and reopen the TUI.

- **Read and write** with `todoread` and `todowrite`, with conflict detection and change diffs. Each write passes `previous` — the last returned `todos` array unchanged (the whole `{ path, todos }` read result is also accepted) — so a stale update fails with a diagnosed conflict message and a re-read-and-retry remedy instead of silently dropping tasks. Every write reply ends with a labeled, copyable Next-`previous` block carrying the new list.
- **Keep tasks in view** in the sidebar; open `/todos` for the full list.
- **Own the file** at `.agents/sessions/<session-id>/todo.txt`.

## Configuration

Code Mode integration is controlled by `todo.config.json` in the plugin's install
directory (next to `index.ts` — inside `node_modules/opencode-session-todo/` when
installed from npm). It is not set through the `options` block above.

```json
{
  "codeMode": true,
  "maxInProgress": 1
}
```

- `codeMode` (default `true`; also used when the file is missing or invalid):
  the native `todowrite`/`todoread` tools, plus the `todo.write`/`todo.read`
  Code Mode aliases, the `todo` namespace, and Code Mode guidance in the
  injected instructions.
  `false`: the native `todowrite`/`todoread` tools only — no Code Mode aliases,
  namespace, or guidance.
- `maxInProgress` (default `1`; `0` = unlimited): the maximum number of todos
  allowed to be `in_progress` at once. Enforced on `todowrite` only — reads
  always succeed, so lowering the limit never strands an existing list. An
  invalid value (negative, fractional, non-number) is logged and falls back to
  `1` without touching `codeMode`.

A missing file keeps both defaults. A malformed/unreadable file or an invalid
`codeMode` is logged and falls back for the whole file (defaults `codeMode:
true`, `maxInProgress: 1`); a UTF-8 BOM is tolerated. Updating the plugin
package replaces this file, so re-apply local changes after an upgrade.

[MIT](LICENSE)
