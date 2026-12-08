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
- **Stay reminded** by an automatic TODO nudge: every Nth model request counted since the last todo read (including tool-loop steps) re-injects the stored list in-flight so long runs keep it current — a recent read delays the next reminder instead of triggering an immediate one. The reminder is always its own separate message, never folded into your own turn, and carries flags that keep it out of context-compaction bookkeeping. Cadence is persisted per session (`.agents/sessions/<session-id>/nudge.json`), so retries never double-fire and compacted history never re-times reminders. The reminder itself is never written to the todo file and the user never sees it.
- **Keep tasks in view** in the sidebar; open `/todos` for the full list.
- **Own the file** at `.agents/sessions/<session-id>/todo.txt`.

## Configuration

Code Mode integration is controlled by `todo.config.json` in the plugin's install
directory (next to `index.ts` — inside `node_modules/opencode-session-todo/` when
installed from npm). It is not set through the `options` block above.

```json
{
  "codeMode": true,
  "maxInProgress": 1,
  "nudgeEnabled": true,
  "nudgeForce": "soft",
  "nudgeInterval": 5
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
- `nudgeEnabled` (default `true`): when `false`, no automatic reminder is ever
  injected.
- `nudgeForce` (default `"soft"`): both values deliver the reminder as a
  separate synthetic user message at the tail (cheapest prompt-cache
  position). `"strong"` is deprecated — it behaves as `"soft"` and logs a
  warning; folding the reminder into the last real user message is no longer
  supported. An invalid value is logged and falls back to `"soft"`.
- `nudgeInterval` (default `5`): a reminder is delivered every Nth model
  request counted since the last todo read (`todoread` or the `todo.read` alias; tool-loop steps
  count, retries of the same request count once and reuse the same reminder).
  The count is persisted per session (`.agents/sessions/<session-id>/nudge.json`),
  not derived from visible messages, so compacted history never re-times
  reminders. With no read yet, counting starts from the first observed
  request. Reads reset the phase; writes and panel reads never do. Must be a
  positive safe integer; an invalid value is logged and falls back to `5`. A
  read on an already-due request takes effect on the following request. When
  the tail holds an unanswered assistant `tool-call`, delivery skips that
  request without shifting the cadence. When `nudgeEnabled` is `false`, no
  nudge state is written. A malformed `nudge.json` is logged and skips the
  reminder without failing the request or the read; the error names the file
  to delete to reset the cadence.

A missing file keeps all defaults. A malformed/unreadable file or an invalid
`codeMode` is logged and falls back for the whole file (defaults `codeMode:
true`, `maxInProgress: 1`, nudge `enabled: true`, `force: "soft"`,
`interval: 5`); a UTF-8 BOM is tolerated. Invalid per-field
`maxInProgress`/`nudgeEnabled`/`nudgeForce`/`nudgeInterval` values are logged
and fall back independently without changing the other fields. A nested
`"nudge"` object is ignored with a warning — use the flat `nudgeEnabled`,
`nudgeForce`, and `nudgeInterval` keys. Updating the plugin
package replaces this file, so re-apply local changes after an upgrade.

[MIT](LICENSE)
