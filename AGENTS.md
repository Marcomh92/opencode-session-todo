# AGENTS.md

OpenCode V2 plugin that gives each session a `todo.txt` list: agent tools (`todowrite`/`todoread`), a TUI sidebar, and a `/todos` panel. Bun + TypeScript + Effect. The server plugin ships as raw `.ts`; only the TUI is bundled.

## Setup & verification

**Requires bun >= 1.4.2** (`engines`). `bun.lock` is `lockfileVersion: 2`; bun 1.3.x aborts with `UnknownLockfileVersion` — upgrade bun, never regenerate the lockfile to work around it.

```sh
bun ci                                                # no node_modules is committed
bun run check && bun run test && bun run format:check # == `make test`, the CI gate
```

- `bun: command not found: tsc` from `check` means dependencies are not installed — run `bun ci`.
- `make test` / `make publish` are POSIX-only (CI is ubuntu). On Windows run the three bun commands directly; `make` is not installed.
- Single file: `bun test test/todo.test.ts`. Single case: `bun test -t "<name>"`.
- `bun run build` → `dist/tui.js` matters only for the published `./tui` export and `bun pm pack`; tests and `tsc --noEmit` import `tui.tsx`/`src/*.ts` directly, so a missing `dist/` is not an error.
- Formatting is dprint (`dprint.json`): ASI (no semicolons), double quotes, 100 columns. `format:check` fails CI and `prepublishOnly`.

## Layout & wiring

| Path               | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`         | Server plugin: `Plugin.define({ id: "session-todo", effect: register })`. Owns the tools, the `read` RPC, the `updated` event, and the single `session.hook("context")`. `register` loads `todo.config.json` then delegates to the exported `registerWithConfig(ctx, config)` seam (explicit config for tests/embedders; no validation — caller passes `maxInProgress` as a non-negative safe integer, `0` = unlimited, and a partial `nudge` merged over `defaultNudge`).                                                                                                                     |
| `tui.tsx`          | TUI plugin (`@opencode/plugin/tui`) — a separate entry point. Sidebar slot, `session.panel`, `/todos` command.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `rpc.ts`           | `TodoRpc` — the only contract between the two plugins.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `todo.config.json` | Plugin config in the package root: `codeMode` (default `true`) toggles the `todo.write`/`todo.read` aliases, the `todo` namespace, and the Code Mode prompt block; `maxInProgress` (default `1`, `0` = unlimited) caps concurrent `in_progress` on write; `nudgeEnabled` (default `true`), `nudgeForce` (default `"soft"`; `"strong"` is deprecated — behaves as `"soft"` with a warning), `nudgeInterval` (default `5`) gate the automatic reminder. Invalid per-field values warn and fall back independently; a nested `nudge` object warns. Read by `src/config.ts`, once at registration. |
| `src/*.ts`         | Pure logic: `model` (Effect schemas, including persisted nudge cadence), `todotxt` (parse/render), `store` (fs + conflicts + nudge state), `config` (plugin config, including the `strong` deprecation warning), `diff`, `summary`, `sidebar` (projection), `instructions` (prompt strings), `nudge` (reminder text, persisted-cadence helpers, delivery).                                                                                                                                                                                                                                     |
| `test/*.test.ts`   | One file per module, plus `plugin.test.ts` (end-to-end through an in-memory host) and `tui.test.ts` (mock TUI context).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plans/`           | Implementation plans and QA notes; not part of the runtime or test surface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

- The suite is green under any valid `todo.config.json`: `test/plugin.test.ts` registers through `runPluginWithConfig(host, config, …)` with literal configs, so assertions are independent of the live file. One smoke test still exercises real `register` → `loadConfig` and derives expectations from the live file (missing file = documented defaults). The checked-in live values (`codeMode: false`, `maxInProgress: 0`, `nudgeEnabled: true`, `nudgeForce: "soft"`, `nudgeInterval: 5`) are intentional user config, never a requirement.
- The TUI never reads `todo.txt`: it calls `rpc.read` and subscribes to `updated`, with a 2 s poll as fallback. Both paths must keep working. The RPC `read` path is deliberately ungated (panel read, not a model tool call).
- Display formatting lives in `src/model.ts` (`displayContent`: subtask indent, dash stripped) and `src/summary.ts`, projection in `src/sidebar.ts`; `tui.tsx` calls `displayContent` directly — change formatting there, not in the TUI.
- `Snapshot` (`src/model.ts`) is shared by the server, the RPC schema, and the TUI; changing it is a three-file change (`model.ts`, `rpc.ts`, `tui.tsx`).

## Storage semantics (easy to break)

- File: `<project>/.agents/sessions/<sessionID>/todo.txt`; `.agents/` is gitignored. Reading a missing file returns an empty list and creates nothing — only a write creates directories (0700).
- Writes are temp-file + `rename` (retried ×10, 10 ms apart on `EPERM`/`EACCES`/`EBUSY` for Windows readers holding the file open). One non-reentrant in-process `Semaphore(1)` per store instance serializes that instance's reads and writes (`src/store.ts`); `write` uses the internal `load`, never `read`. There is no cross-process lock; separate instances are not serialized, so the `expected` conflict check is the cross-instance guard and concurrent interleaving can still let the last rename win (an outside reader can also exhaust `renameWithRetry`'s budget, surfacing that error) — do not claim concurrency safety beyond one store instance.
- Conflict detection (`src/store.ts`): `previous` accepts the `todos` array from the latest read/write result or the whole `{ path, todos }` result (the wrapper's extra `path` is stripped by the schema) — same items, order, statuses, priorities, never recounted or retyped; `[]` only for a genuinely empty stored list. On mismatch the write fails without touching the file; the error keeps the pinned prefix `The stored todo list does not match the `previous` list you sent`, diagnoses one branch (empty `previous` against stored items, `previous` equals the new `todos`, new `todos` already stored, item-count mismatch, first same-length item/field difference), and ends with the re-read-and-copy remedy plus `The todo file was not modified.`.
- List order is semantic everywhere (conflict check, diff, summary, and `render`'s content-keyed date carry-over, which matches duplicate contents oldest-first in stored order). Do not sort or dedupe without updating those.
- Dates: tool-created todos get no dates and `todoread` exposes none (`Snapshot` in `src/model.ts` is path + todos only). Externally authored `created`/`completed` values are preserved on rewrite; completion stamps use the UTC date (`src/todotxt.ts`, `src/store.ts`).
- Malformed lines abort both read and write with `todo.txt line N: …`; blank lines and a leading BOM are tolerated; a symlinked `todo.txt` is rejected. Unknown extra keys (e.g. `createdAt` on todos, excess config keys) are silently stripped/ignored by Effect Schema's default — no error.
- Hard limits: at most `maxInProgress` (`todo.config.json`, default `1`, `0` = unlimited) top-level `in_progress` todos — contents starting with `"- "` are subtasks (`isSubtask` in `src/model.ts`) and never count toward the limit (`inProgressCount` counts top-level only), enforced on write only in `makeTodoStoreWithLimit` (`src/store.ts`) after the CAS check and the unchanged-list no-op — reads never enforce it, so lowering the limit cannot strand a list. An over-limit list rewritten identically returns `Todo list unchanged.` instead of failing, by design (the no-op precedes the limit check). Priorities `A/B/C` only, `diff` degrades to a full replace above `MAX_CELLS` (`src/diff.ts`), sidebar default is 5 items (limited projection lists `in_progress` first in stored order, then pending).
- Subtasks (convention, `TodoLifecycleInstructions` in `src/instructions.ts`): a pending task may stand for a workstream; subtasks MAY be pre-created as a single flat block of `"- "`-prefixed contents directly under the parent (first non-dash task ends the group). Mark the parent `in_progress` on start; subtasks carry own statuses but never count toward the limit; on completion MAY remove the subtask lines or keep them as a record and mark the parent completed/cancelled. Prefix-only exemption (orphan `"- "` lines also exempt), no nesting.

## Tool & permission rules that bite

- Tools are root-session only, enforced **twice**: the `context` hook deletes `todowrite`/`todoread` from `event.tools` for subagent sessions, and `requireRoot` rejects execution. Change both or the layers disagree.
- Automatic nudge (`src/nudge.ts`, cadence in `src/model.ts`/`src/store.ts`, dispatched from `index.ts` after the gates and instruction dedupe): the hook advances a persisted per-session counter (`.agents/sessions/<sessionID>/nudge.json` holding `request`, `frame`, `readAt`, `fireAt`, `emitted`; `request` advances once per observed model request, frame-deduped so a retry of the same request never double-counts) and, when `nudgeDue` fires (`interval > 0`, `request > 0`, `request > readAt`, `(request - readAt) % interval === 0`), reads the todo file and delivers one `<session-todo-nudge>` reminder as its own text-only `user` message at the tail — never folded into a real user message; the text part carries `ignored: true`, `synthetic: true`, and `session-todo-nudge` metadata, and the message also carries the `session-todo-nudge` metadata, so the compress plugin retires the message by id, prefix, or marker. Ids (`msg_session_todo_nudge_<session>_<request>_<emitted>`) are unique per emission and never reused for a new request; a retried request reuses the recorded emission id (strip + re-append, exactly one reminder). A `todoread`/`todo.read` persists `readAt = request` and resets the phase; writes and TUI/RPC panel reads never do; `nudge.enabled: false` (or a non-positive interval) writes no state and delivers nothing. Delivery skips when the tail is an assistant message with an unanswered `tool-call`; state/read/path failures log and skip, never failing the request or the read (a malformed `nudge.json` names the file to delete for a reset). In-flight only — plain `Message`-shaped objects, whole-message replacement (`content` is readonly).
- `options.permission` is **declarative only** in OpenCode V2 — it hides a tool but enforces nothing. The real gate is the shared `gateTodos` closure in `index.ts`, called after `requireRoot` by both `executeWrite` and `executeRead`: it resolves `agent.get`, merges `agent.permissions` then `session.permissions`, computes resource `.agents/sessions/<sessionID>/todo.txt`, and applies last-match-wins on action `todowrite`. Reads (`todoread`, `todo.read`) share the `todowrite` action/resource, so allowing writes keeps reads allowed.
- Deny and ask are rejected outright: V2 exposes no approval prompt for custom tools. A stock host seeds `{ action: "*", resource: "*", effect: "allow" }`, so the tools work with no user rule; an explicit deny appended after the base allow rejects. An empty permissions array also rejects (the plugin matcher defaults to `false`); the host itself defaults to `ask` only when nothing matches.
- `todowrite`/`todoread` are `codemode: false` (the model calls them by name); `todo.write`/`todo.read` are `codemode: true, pinned: true` aliases registered only while `todo.config.json` has `codeMode: true`. Any new directly-callable tool needs `codemode: false`.
- `todoInstructions(codeMode)` is pushed into `event.system` only when a todo tool is visible, deduped by exact string equality — never reword it without checking the dedupe. The `previous` contract is restated at every model-facing point (`WriteInput` field descriptions in `index.ts`, instruction/alias/namespace strings in `src/instructions.ts`, conflict message in `src/store.ts`) — intentional redundancy, keep them in one voice and re-pin the verbatim assertions in `test/plugin.test.ts` when any of them changes. The Code Mode block is appended only when `codeMode` is enabled; the system string never carries the lifecycle block.
- Deliberate redundancy, do not "clean up": the write result's `content` is the status message (`Todo list updated:` + diff, or `Todo list unchanged.`) followed by a labeled Next-`previous` block (the new `todos` array JSON, unchanged) carrying the new array JSON, while `output` carries the `{ path, todos }` snapshot; the read result's `content` is the bare `todos` array JSON while `output` remains the snapshot. The `### TODO lifecycle` block appears exactly once — in the `todowrite` description via `todoLifecycleInstructions(maxInProgress)` (`1` returns `TodoLifecycleInstructions` unchanged; `0` = unlimited, N = capped) — never in `todoread` or `event.system`; `test/plugin.test.ts` guards the count.

## Conventions

- Effect-first: `Effect.gen`, `Effect.fnUntraced`, and `Schema` from `@opencode/schema` at every boundary (tool input/output, RPC, directory names). `Effect.orDie` belongs only at the plugin root.
- TS is strict plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`; imports carry explicit `.ts`/`.tsx` extensions; JSX uses `jsxImportSource: @opentui/solid`.
- `@opencode/*` and `effect` are pinned to exact versions (no `^`) because the plugin host API is version-coupled; `@opentui/*` and `solid-js` are peer dependencies.
- Release commits are bare versions (`v0.3.0`); publishing is `make publish` (test → `bun pm pack --dry-run` → `npm publish`).

# GitNexus — Code Intelligence

GitNexus gives a structural view of the codebase: who calls what, what breaks on a change, and which files a rename must touch. It is a snapshot of the last `gitnexus analyze` — git remains ground truth for what changed on disk.

**`opencode-session-todo` is this project's GitNexus repo name.** This project is indexed as `opencode-session-todo`. All gitnexus_* MCP tools are invoked directly, **never** via the shell tool.

## Enabled Tools

| Tool                      | Use for                                                                |
| ------------------------- | ---------------------------------------------------------------------- |
| `gitnexus_impact`         | Depth-ordered blast radius + risk grade before editing a shared symbol |
| `gitnexus_context`        | Callers, callees, implements/extends for one symbol                    |
| `gitnexus_rename`         | Graph-aware multi-file rename — always `dry_run: true` first           |
| `gitnexus_detect_changes` | Changed symbols and impacted flows for a diff                          |
| `gitnexus_list_repos`     | Discovering the repo name                                              |

Not available: `gitnexus_query`, `gitnexus_cypher`, `gitnexus://` MCP resources.

## Always Do

- Resolve the symbol before analyzing it — `grep` for the name to get its real `file_path`. Users name the wrong class often enough that a name-only call returns a confident answer about the wrong symbol.
- Run `gitnexus_impact({target, file_path, direction: "upstream", summaryOnly: true, repo: "opencode-session-todo"})` before editing any existing symbol — function, class, method, property, or constant — and report the risk grade to the user.
- Warn the user before editing when impact returns HIGH or CRITICAL.
- Run `gitnexus_detect_changes({scope: "all", repo: "opencode-session-todo"})` before committing.
- Use `summaryOnly: true` on the first `impact` call for any symbol — a full dump on a hub symbol floods context.
- Treat an empty impact result as unproven, not safe. Zero d=1 records also means "not in the index" — cross-check with `grep`.
- `grep` for the old name after every rename — the graph cannot see string literals, comments, annotation values, or resource IDs.

## Never Do

- NEVER edit a symbol without first running `gitnexus_impact` on it.
- NEVER rename with find-and-replace — use `gitnexus_rename`.
- NEVER trust the graph for which files changed — `gitnexus_detect_changes` misses untracked files.
- NEVER invoke gitnexus_* MCP tools via the shell tool.

## Index Maintenance

Check freshness from the project root with `gitnexus status`. It compares the indexed commit against the current one and prints `Status: up-to-date` or marks it stale. If stale, rebuild with `gitnexus analyze`. These two commands are the only shell exceptions to the no-shell rule for gitnexus MCP tools.
