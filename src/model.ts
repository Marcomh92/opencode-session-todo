import { Schema } from "effect"

export const Content = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isTrimmed(),
  Schema.isPattern(/^[^\r\n\x00]+$/),
  Schema.makeFilter(
    (value: string): boolean =>
      !/^(?:\([A-Z]\) |\d{4}-\d{2}-\d{2}(?: |$))/.test(value)
      && !/(?:^|\s)(?:status|pri):/.test(value),
    {
      message:
        "Task text must not start with a priority/date or contain reserved status:/pri: tokens",
    },
  ),
).pipe(Schema.brand("TodoContent"))

export const Status = Schema.Literals(["pending", "in_progress", "completed", "cancelled"])
export const Priority = Schema.Literals(["high", "medium", "low"])
export const Todo = Schema.Struct({ content: Content, status: Status, priority: Priority })
export type Todo = typeof Todo.Type

export const Todos = Schema.Array(Todo).pipe(Schema.brand("TodoList"))
export type Todos = typeof Todos.Type

/**
 * Returns true when the todo's content starts with `"- "`, marking it as a
 * subtask. Position is not checked: placement under a parent is the model's
 * job (see the lifecycle instructions), so an orphan `"- "` line still counts
 * as a subtask here and is exempt from the `in_progress` limit.
 */
export const isSubtask = (todo: Todo): boolean => todo.content.startsWith("- ")

/**
 * Returns the human-facing text for a todo: subtasks render indented two
 * spaces with the `"- "` prefix stripped, top-level todos render unchanged.
 *
 * Display-only: human-readable diff, summary, and TUI text render through it.
 * Identity, storage, conflict checks, and the todos payloads keep the raw
 * content.
 */
export const displayContent = (todo: Todo): string =>
  isSubtask(todo) ? `  ${todo.content.slice(2)}` : todo.content

/**
 * Counts the top-level todos currently marked `in_progress`.
 *
 * Subtasks (content starting with `"- "`) are exempt, so expanding a parent
 * into subtasks never trips the limit. The count is enforced against the
 * configured limit on write, not on read, so lowering the limit never makes
 * an existing `todo.txt` unreadable.
 */
export const inProgressCount = (todos: readonly Todo[]): number =>
  todos.reduce(
    (count: number, todo: Todo): number =>
      count + (todo.status === "in_progress" && !isSubtask(todo) ? 1 : 0),
    0,
  )

export const SessionName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
).pipe(Schema.brand("TodoSessionName"))
export type SessionName = typeof SessionName.Type

export const Snapshot = Schema.Struct({ path: Schema.String, todos: Todos })
export type Snapshot = typeof Snapshot.Type

/**
 * Persisted automatic-nudge cadence for one session.
 *
 * Kept outside `todo.txt` so the todo document stays exactly what the model
 * wrote. `request` advances once per observed model request (`frame` dedupes
 * retries of the same request); `readAt` and `fireAt` are request numbers with
 * `0` meaning "never"; `emitted` feeds unique nudge message ids.
 */
export const NudgeState = Schema.Struct({
  request: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  frame: Schema.NullOr(Schema.String),
  readAt: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  fireAt: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  emitted: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
})
export type NudgeState = typeof NudgeState.Type

/** Cadence before the first nudge hook has observed a model request. */
export const initialNudgeState: NudgeState = Object.freeze({
  request: 0,
  frame: null,
  readAt: 0,
  fireAt: 0,
  emitted: 0,
})

export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
  message: Schema.String,
}) {}
