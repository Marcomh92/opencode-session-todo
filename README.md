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

- **Read and write** with `todoread` and `todowrite`, with conflict detection and change diffs.
- **Keep tasks in view** in the sidebar; open `/todos` for the full list.
- **Own the file** at `.agents/sessions/<session-id>/todo.txt`.

## Configuration

Code Mode integration is controlled by `todo.config.json` in the plugin's install
directory (next to `index.ts` — inside `node_modules/opencode-session-todo/` when
installed from npm). It is not set through the `options` block above.

```json
{
  "codeMode": true
}
```

- `true` (default; also used when the file is missing or invalid): the native
  `todowrite`/`todoread` tools, plus the `todo.write`/`todo.read` Code Mode aliases,
  the `todo` namespace, and Code Mode guidance in the injected instructions.
- `false`: the native `todowrite`/`todoread` tools only — no Code Mode aliases,
  namespace, or guidance.

A malformed or unreadable file is logged and ignored, so it cannot prevent the
plugin from loading. Updating the plugin package replaces this file, so re-apply
`"codeMode": false` after an upgrade.

[MIT](LICENSE)
