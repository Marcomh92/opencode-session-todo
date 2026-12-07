# Plan: resolve QA findings for `todowrite` / `todoread`

- Status: superseded (2026-12-06: the deferred lifecycle trim was executed — lifecycle now lives exactly once in the `todowrite` description; history below is preserved unchanged)
- Date: 2026-11-26
- Source: live QA of the plugin tools plus deep-architect review
- Scope: production code, tests, and `AGENTS.md` in `opencode-session-todo`

## TL;DR

Two findings need code changes: the E2E test file depends on the user's live
`todo.config.json`, and `todoread` skips the plugin's permission check. Everything
else is documentation drift or a deliberately deferred design question. Sequence:
WS1 (unblocks CI, M) -> WS2 (permission consistency, S) -> WS3 (docs + pinning
tests, S).

## Constraints

- `todo.config.json` stays user-configurable. The live values
  `{ "codeMode": false, "maxInProgress": 0 }` are intentional; do not "restore"
  the file to defaults as a fix.
- Keep `Plugin.define({ id: "session-todo", effect: register })` (`index.ts:271`)
  unchanged. No config seam may leak into the packaged entry point.
- Do not reword `todoInstructions` / `todoLifecycleInstructions`
  (`src/instructions.ts:61-90`). The `event.system` dedupe is exact-string
  equality, and the limit-1 text is intentionally byte-stable; only `AGENTS.md`
  may change.
- Effect-first, strict TypeScript, dprint (100 columns, ASI, double quotes).
- No cross-process lock; do not weaken CAS or the per-instance semaphore.
- CI gate on Windows: `bun run check && bun run test && bun run format:check`
  (do not use `make`).

## Findings and dispositions

| ID  | Finding                                                                                                        | Verdict                                                                                                                                  | Disposition                      |
| --- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| F1  | 8 tests fail under a legitimate `codeMode: false` / `maxInProgress: 0` config                                  | Confirmed. Only `test/plugin.test.ts` is coupled; the other 9 test files use pure-function seams                                         | **Fix** (WS1)                    |
| F2  | `todoread` (and all alias read paths) never call `allowed()`; `AGENTS.md` claims they are gated by `todowrite` | Confirmed. All four tools share `executeRead` / `executeWrite`                                                                           | **Fix** (WS2)                    |
| F3  | `AGENTS.md` says duplicate-content date carry-over is LIFO; code matches oldest-first                          | Confirmed: doc is wrong, code is right (`src/todotxt.ts:137-150`)                                                                        | Doc fix (WS3)                    |
| F4  | Tool-created todos never get dates; dates are invisible to the model                                           | Confirmed but overstated: the date logic is live for externally authored files                                                           | Document + pin (WS3)             |
| F5  | Excess properties (e.g. `createdAt`) are silently dropped                                                      | Confirmed: Effect Schema default `onExcessProperty: "ignore"`                                                                            | Document; strict decode deferred |
| F6  | Write result duplicates the full JSON snapshot; lifecycle appears in tool descriptions and `event.system`      | Confirmed; mostly deliberate                                                                                                             | Leave; optional trim deferred    |
| F7  | One transient CAS rejection on an identical retry                                                              | Downgraded: deterministic `sameTodos` + `Semaphore(1)` rule out an in-process race. Likely an external writer or a second store instance | Regression tests only (WS3)      |
| F8a | Reorder renders as `-` and `+` for the same item                                                               | Confirmed; correct line-diff behavior                                                                                                    | Do not fix                       |
| F8b | `matches()` does not escape regex metacharacters                                                               | **Refuted**: `index.ts:50-59` escapes them                                                                                               | Do not fix                       |
| F8c | Completion dates use the UTC date                                                                              | Confirmed                                                                                                                                | Document                         |
| F8d | Over-limit identical rewrite succeeds because the no-op path bypasses the limit check                          | Confirmed; intentional (mirrors "lowering the limit cannot strand a list")                                                               | Document + pin                   |

## Workstream 1 — config-independent tests (F1, M)

Problem: `register` calls `loadConfig` at `index.ts:68`, and
`test/plugin.test.ts` invokes `register(host.context)` directly, so the whole E2E
file inherits the packaged `todo.config.json`.

Tasks:

- **WS1-T1** Extract `registerWithConfig(ctx, config: TodoConfig)` in `index.ts`
  holding the current body from `index.ts:68` onward unchanged. Reduce `register`
  to a thin wrapper that yields `loadConfig` and delegates. Leave the default
  export at `index.ts:271` untouched.
- **WS1-T2** Add a test helper `runPluginWithConfig(host, config, program)` that
  renders `registerWithConfig` with a literal config. Migrate the current
  config-coupled tests to it, passing an explicit `{ codeMode, maxInProgress }`.
  Currently failing and must pass:
  - `register installs native todo tools plus codemode aliases under the todo namespace`
  - `codemode aliases read and write the same structured snapshot as native tools`
  - `codemode alias todowrite enforces the same permissions and conflicts as native todowrite`
  - `todowrite with two in_progress fails with a limit error and creates no file`
  - `injected todo instructions carry compact Code Mode guidance with a sequential example`
  - `child sessions see neither todo tools nor todo instructions`
  - `child sessions reject native and codemode alias todo tools without changing data`
  - `context hook injects without replacing system messages options tools or config`
- **WS1-T3** Add a matrix test in one file that runs
  `{ codeMode: true, maxInProgress: 1 }` and
  `{ codeMode: false, maxInProgress: 0 }` side by side, asserting tool count,
  alias presence, instruction block, and the in-progress limit independently.
- **WS1-T4** Keep one generic smoke test through the real `register` ->
  `loadConfig` path. Assert generically (e.g. tool count matches
  `parseConfigText(...)` of the live file) so it is green under any valid config.
- **WS1-T5** Update `AGENTS.md`: remove "must stay `codeMode: true`", state that
  the user config is arbitrary and that the suite injects explicit configs, and
  keep the "configurable" description.

Acceptance:

- `bun run test` is green with `todo.config.json` toggled between
  `{"codeMode":true,"maxInProgress":1}` and `{"codeMode":false,"maxInProgress":0}`.
- No test writes `todo.config.json`, changes `cwd`, or mocks the config module.
- `index.ts:271` is unchanged; production behaviour is identical.
- `bun run check` and `bun run format:check` pass.

## Workstream 2 — gate read paths (F2, S)

Tasks:

- **WS2-T1** Factor the permission block currently inlined in `executeWrite`
  (`index.ts:162-178`: resolve agent, build `agent.permissions` +
  `session.permissions`, compute the `.agents/sessions/<id>/todo.txt` resource,
  call `allowed("todowrite", ...)`) into one shared `gateTodos(ctx, context)`.
  Call it after `requireRoot` in **both** `executeWrite` and `executeRead`.
- **WS2-T2** Extend permission tests: allow -> read and write succeed for native
  and alias tools; deny and no-rule -> both rejected consistently; subagent
  gating unchanged.
- **WS2-T3** Resolve the open factual question first: does the real V2 host
  include a base `*: allow` rule in `agent.permissions`, contradicting
  `AGENTS.md`'s "tools require an explicit allow rule"? Encode the observed
  behaviour in a test and correct `AGENTS.md` either way. The fix itself is
  correct under both defaults: a working write configuration already has an
  allow rule, so gating reads cannot break it.

  **Resolved (source: OpenCode clone `D:\Beheer\opencode`, HEAD `4617210`):**
  `Agent.Info.default()` always seeds `{ action: "*", resource: "*",
  effect: "allow" }` and configured rules are appended after it; evaluation is
  last-match-wins over `agent.permissions ++ session.permissions`, defaulting to
  `ask` only when nothing matches (`packages/schema/src/agent.ts:46-51`,
  `packages/core/src/permission.ts:87-101,158-163`). A stock host therefore
  allows the todo gate with no user rule. `options.permission` injects no rule.
  Corrected expectation: base defaults -> reads and writes succeed; an explicit
  deny appended after the base -> all four paths reject; an empty rules array
  (synthetic; a stock host never produces it) -> rejects because the plugin
  matcher defaults to false.

Acceptance:

- With the stock base allow (no user rule), `todoread`, `todo.read`, and both
  write paths succeed.
- With an explicit deny appended after the base allow, every read and write path
  rejects with the existing "requires an allow permission" message; no data is
  read or written. An empty `permissions: []` array also rejects (synthetic
  edge case; see WS2-T3).
- `requireRoot` still rejects subagent execution before the permission check.
- `AGENTS.md` describes the actual gate.

## Workstream 3 — documentation and invariant pinning (F3-F7, S)

Tasks:

- **WS3-T1** `AGENTS.md` corrections:
  - duplicate-content date carry-over is **oldest-first** (FIFO in stored order),
    not LIFO (F3);
  - dates: externally authored `created` / `completed` values are preserved and
    completion stamps use the UTC date, but tool-created todos get no dates and
    `todoread` does not expose dates (F4, F8c);
  - undecodable extra keys are silently stripped by Effect Schema (F5);
  - the unchanged-list no-op bypasses the `maxInProgress` check by design (F8d);
  - the write result's JSON snapshot and the lifecycle text in both tool
    descriptions and `event.system` are deliberate redundancy (F6).
- **WS3-T2** Pinning tests:
  - date carry-over order for duplicate contents (first duplicate keeps the
    oldest date);
  - tool-created rows render without dates;
  - an over-limit identical rewrite returns "unchanged" without failing the
    limit check.
- **WS3-T3** Concurrency regression tests:
  - two concurrent writes against one store with the same `previous`: exactly one
    succeeds, one CAS-fails;
  - two separate store instances on one directory: document the per-instance
    semaphore / no cross-process lock gap.
- **WS3-T4** Optional, only after verification: a decode probe for the
  excess-property default. Do not switch to `onExcessProperty: "error"` until
  `@opencode/schema`'s re-export and the host's Effect copy are confirmed and an
  end-to-end host decode test exists.

Acceptance:

- Every documented invariant above has a matching test.
- No production behaviour changes in this workstream.
- CI green.

## Explicitly not fixing

- Do not restore or pin `todo.config.json`; `codeMode` and `maxInProgress` stay
  user-configurable.
- Do not reword `todoInstructions` / `todoLifecycleInstructions`, remove the
  lifecycle from tool descriptions or `event.system`, or change the limit-1 text.
  (SUPERSEDED 2026-12-06: the lifecycle trim was executed — `todoInstructions`
  now takes only `codeMode`, the lifecycle block lives exactly once in the
  `todowrite` description, and the limit variants flow through that single copy.)
- Do not make `created` / `completed` first-class on `Todo` / `Snapshot`. That is
  an L-sized, contract-breaking change touching `src/model.ts`, `rpc.ts`,
  `tui.tsx`, `src/todotxt.ts`, `src/store.ts`, `src/summary.ts` and
  `src/sidebar.ts`; treat it as a separate ticket if ever wanted.
- Do not change `render` to LIFO and do not delete its date logic.
- Do not add `onExcessProperty: "error"` before the verification in WS3-T4.
- Do not add a cross-process lock, weaken CAS, or "fix" the no-op/limit bypass.
- Do not change the line-based diff for reorders.
- Do not touch `matches()`; it already escapes metacharacters.
- Do not add a move-aware diff.

## Verification

1. Toggle `todo.config.json` through both valid combos and run the suite in each.
2. After WS2, confirm the no-rule `allowed()` outcome against the running host
   (resolved in source: base allow-all is always present, so no-rule allows;
   see WS2-T3).
3. `bun run check && bun run test && bun run format:check`. On this Windows
   checkout `format:check` reports pre-existing CRLF line-ending differences in
   23 files; verify against a clean baseline before calling it a regression.
4. Before any commit: `gitnexus analyze` and
   `gitnexus_detect_changes({ scope: "all" })`; the current graph is 4 commits
   behind.
5. Deferred checks only if those items are pursued: how the host surfaces a
   tool's `output` to the model (F6), and the `@opencode/schema` re-export (F5).

## Open questions and follow-ups

- ~~V2 base-permission semantics (WS2-T3): does `agent.permissions` contain a base
  `*: allow`?~~ Resolved: yes, `Agent.Info.default()` always includes it, so a
  stock host allows the todo gate with no user rule. `AGENTS.md` wording is
  corrected in WS3.
- If the CAS anomaly (F7) recurs, suspect an external editor or a second
  `TodoStore` instance rather than the store code; capture the expected vs stored
  list for diagnosis.
- First-class dates remain a separate, optional L workstream.

## Sequencing and sizing

| Order | Workstream                | Size | Unblocks                        |
| ----- | ------------------------- | ---- | ------------------------------- |
| 1     | WS1 config-injected tests | M    | CI green under any user config  |
| 2     | WS2 read gating           | S    | Permission model matches docs   |
| 3     | WS3 docs + pinning tests  | S    | Drift closed, invariants pinned |

Total: M. WS1 is pure refactor + tests and must land first; WS2 changes read
behaviour (intended); WS3 changes no production code.
