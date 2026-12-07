export const TodoWriteInstructions: string = `### \`todowrite\`

Replace this session’s TODO list. \`todos\` is the complete new list — every task you want to keep plus your changes, never a delta.

Call shape: \`todowrite({ previous: <OLD todos array>, todos: <NEW todos array> })\`. \`previous\` is the OLD list; \`todos\` is the NEW list. Never swap them.

\`previous\` is a safety check, not a formality: it stops a stale update from silently dropping tasks you have forgotten about. When you no longer hold the list verbatim, reading it first refreshes your memory and may resurface work you still have to do.

- You MUST pass as \`previous\` the \`todos\` array from your most recent \`todoread\` or \`todowrite\` result: same items, same order, same statuses, same priorities. Copy it unchanged — never retype, edit, drop, add, reorder, or recount it from memory or from a summary. The whole \`{ path, todos }\` result is also accepted.
- You MUST pass \`[]\` only when the stored list is genuinely empty (a new session's list is empty), never as a guess or a default.
- If you do not hold that array verbatim (after compaction, or only a summary) and do not know the stored list is empty, you MUST call \`todoread\` first and pass its \`todos\` array unchanged as \`previous\`.
- On conflict, you MUST call \`todoread\` and retry with its \`todos\` array unchanged as \`previous\`; never patch a remembered list.`

export const TodoReadInstructions: string = `### \`todoread\`

Read this session’s saved TODO list. The returned \`todos\` array is exactly the value the next \`todowrite\` must pass as \`previous\`.

- You MUST call \`todoread\` after the session was compressed or compacted, before acting on or updating the list again; the saved list may no longer be in context.
- You SHOULD use \`todoread\` only when the saved list is unknown or \`todowrite\` reports a conflict; reuse the last returned list in all other cases.
- When you read, copy the returned array into \`previous\` unchanged — never retype, reorder, or edit it.`

const AtMostOneInProgress: string = "You MUST keep at most one task in_progress."

export const TodoLifecycleInstructions: string = `### TODO lifecycle

- You MUST create a TODO list when you have more than one work item to track.
- You MUST NOT create a TODO list for a straightforward question or a single work item.
- You MUST NOT split a single work item into artificial steps just to justify a TODO list.

The following rules apply only when a TODO list is needed or already tracks unfinished work.

- You MUST keep this session's TODO list synchronized with the requested work and its actual progress.
- You MUST preserve existing tasks, order, statuses, and priorities unless actual progress or the user's instructions require a change.
- You MUST mark a task in_progress before starting it. ${AtMostOneInProgress}
- You MUST mark a task completed immediately after finishing its work and required verification.
- You MUST NOT mark blocked, failed, skipped, unfinished, or unverified work completed. Unstarted or deferred work MUST remain pending; cancelled work MUST be represented as cancelled.
- You MUST update the list after each meaningful status transition. You MUST NOT batch status updates until the end of the conversation or leave finished work in_progress.
- Before your final response, you MUST reconcile the list with what was actually done and accurately retain unfinished work.
- You SHOULD keep task descriptions concise and actionable.
- A pending task may stand for a workstream (a group of related tasks). You MAY create its subtasks in advance, each content starting with "- ", forming a single flat block directly under the parent; the first task without a leading "- " ends the group. When you start it, mark the parent task in_progress.
- Subtasks carry their own statuses but never count toward the in_progress limit — only top-level tasks count. When every subtask is completed or cancelled, you MAY remove the subtask lines or keep them as a record, and mark the parent completed or cancelled.`

export const TodoCodeModeInstructions: string = `### Code Mode

- You SHOULD prefer Code Mode for TODO updates.
- When the exact \`todos\` array from an earlier read or write is still in context, call \`tools.todo.write\` directly with it as \`previous\`; do not read first.
- You MUST call \`tools.todo.read()\` after the session was compressed or compacted, before acting on or updating the list again.
- Otherwise read with \`tools.todo.read()\` only when the saved list is unknown or a write reports a conflict.
- When you need both, perform them sequentially in one execute call: await the read, pass the returned \`todos\` as \`previous\`, await the write, and return only the final snapshot.
- You MUST NOT use \`Promise.all\` for dependent TODO operations.
- You MUST NOT batch lifecycle transitions in one call.

\`\`\`ts
const { todos } = await tools.todo.read()
return await tools.todo.write({
  previous: todos,
  todos: [...todos, { content: "Run the tests", status: "pending", priority: "high" }],
})
\`\`\``

export const TodoWriteAliasDescription: string =
  "Replace this session’s TODO list. `previous` must be the `todos` array from the latest read or write result — the whole result is also accepted; never retype or edit it."

export const TodoReadAliasDescription: string =
  "Read this session’s saved TODO list. The returned `todos` array is exactly the value the next write must pass as `previous`."

export const TodoNamespaceDescription: string =
  "Session TODO list tools. Prefer one execute call per update: pass `previous` as the `todos` array from the latest read or write (the whole result is also accepted); read only when the saved list is unknown or a write reports a conflict."

/**
 * Builds the lifecycle block for a configured number of concurrent
 * top-level `in_progress` todos.
 *
 * A limit of `0` means unlimited. The limit-1 output is byte-identical to
 * {@link TodoLifecycleInstructions}.
 */
export const todoLifecycleInstructions = (maxInProgress: number): string => {
  if (maxInProgress === 1) return TodoLifecycleInstructions
  const rule: string = maxInProgress === 0
    ? "You MAY keep multiple tasks in_progress; there is no limit."
    : `You MUST keep at most ${maxInProgress} tasks in_progress.`
  return TodoLifecycleInstructions.replace(AtMostOneInProgress, rule)
}

/**
 * Builds the instructions injected into the system prompt for root sessions.
 *
 * The lifecycle block lives exactly once in the `todowrite` tool description
 * and is intentionally absent here to save tokens. The Code Mode guidance is
 * included only when `codeMode` is enabled, because the `tools.todo.*`
 * aliases it references are not registered otherwise.
 */
export const todoInstructions = (codeMode: boolean): string => {
  return codeMode
    ? `${TodoWriteInstructions}\n\n${TodoReadInstructions}\n\n${TodoCodeModeInstructions}`
    : `${TodoWriteInstructions}\n\n${TodoReadInstructions}`
}
