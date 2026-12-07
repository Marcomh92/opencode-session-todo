import type { SessionContext } from "@opencode/plugin/effect/session"
import type { NudgeForce } from "./config.ts"
import type { Todo, Todos } from "./model.ts"
import { todoSymbols } from "./summary.ts"

// In-flight injections are plain `Message`-shaped objects, not instances of a
// plugin-local `Message` schema class. The host normalizes request messages with
// its own schema on the provider path, and a class from a separately resolved
// `@opencode/ai` copy would carry a different identity from the host's copy.
// Keep the plain shape unless `@opencode/ai` becomes a host-shared dependency.
type RequestMessage = SessionContext["messages"][number]

/** Reminder delivery side: a separate message, or folded into the user's turn. */
export interface NudgeSettings {
  readonly force: NudgeForce
  readonly interval: number
}

/** Identifies the synthetic message ids this module owns. */
const SYNTHETIC_PREFIX: string = "msg_session_todo_nudge_"
const NUDGE_MARKER: string = "session-todo-nudge"
const NUDGE_OPEN: string = "<session-todo-nudge>"
const NUDGE_CLOSE: string = "</session-todo-nudge>"

/**
 * Keeps a stored item from closing the reminder wrapper early. Item content is
 * user-editable text; the zero-width space breaks the exact delimiter while
 * leaving the line readable.
 */
const neutralizeDelimiter = (line: string): string =>
  line.replaceAll(NUDGE_CLOSE, "</session-todo-nudge\u200B>")

/**
 * Renders one reminder line with raw content. The reminder is model-facing
 * state, so subtasks keep their `"- "` prefix here (unlike the human-facing
 * `formatTodo` in `src/summary.ts`).
 */
const rawLine = (todo: Todo): string =>
  `- ${neutralizeDelimiter(`${todoSymbols[todo.status]} ${todo.content} · ${todo.priority}`)}`

/**
 * Builds the model-facing reminder.
 *
 * The reminder is user-role content by design: a directive appended to an
 * assistant message reads as the model's own prior speech and is ignored. An
 * empty stored list still produces a reminder so the model knows a list may be
 * created. List lines use the same status symbols and priority suffix as the
 * sidebar summary, but with raw content: the reminder is model-facing state
 * and must not strip the `"- "` subtask prefix.
 */
export const todoNudgeText = (todos: Todos): string => {
  const header: string = [
    NUDGE_OPEN,
    "### Automatic TODO reminder",
    "",
    "This is an automatic reminder from the session-todo plugin, not a message from the user. The TODO list is session state: keep it synchronized with the work as it progresses using the `todowrite` tool.",
  ].join("\n")
  if (todos.length === 0) {
    return `${header}\n\nNo TODO list has been created for this session. Create one with the \`todowrite\` tool if desired.\n${NUDGE_CLOSE}`
  }
  const list: string = todos.map(rawLine).join("\n")
  return `${header}\n\nCurrent TODO list (stored order):\n${list}\n\nWhen you update it, pass the \`todos\` array from your most recent \`todoread\` or \`todowrite\` result unchanged as \`previous\` — same items, same order, same statuses, same priorities; the whole \`{ path, todos }\` result is also accepted. Never retype or summarize it; call \`todoread\` if you do not hold it verbatim.\n${NUDGE_CLOSE}`
}

/**
 * Returns the 1-based index of the model request this event is preparing.
 *
 * The context hook fires once per model request, before the response exists, so
 * the persisted history holds one assistant message per completed request.
 * Retries observe the same index, which keeps delivery idempotent.
 */
export const modelRequestIndex = (messages: SessionContext["messages"]): number =>
  messages.reduce(
    (count: number, message: RequestMessage): number =>
      count + (message.role === "assistant" ? 1 : 0),
    1,
  )

/** Tool calls that mean the agent has just seen the stored list. */
const TODO_READ_TOOL_NAMES: ReadonlySet<string> = new Set(["todoread", "todo.read"])

/** True when an assistant message's content contains a todo read tool call. */
const hasTodoReadCall = (message: RequestMessage): boolean => {
  for (const part of message.content) {
    if (part.type === "tool-call" && TODO_READ_TOOL_NAMES.has(part.name)) return true
  }
  return false
}

/**
 * The request being prepared is step 1 of the current phase. A phase starts at
 * the last todo read (native tool or Code Mode alias); with no read it starts at
 * the beginning of the conversation. Walking backward lets the check stop at the
 * last read instead of scanning the whole history.
 */
const stepsSinceLastTodoRead = (messages: SessionContext["messages"]): number => {
  let steps = 1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role !== "assistant") continue
    if (hasTodoReadCall(message)) return steps
    steps += 1
  }
  return steps
}

/**
 * True when the current model request is one where a reminder is due.
 *
 * Due-ness is measured in model requests since the last todo read (`todoread`
 * or the Code Mode alias `todo.read`); reads reset the phase, writes do not.
 * With no read in history the phase starts at the beginning of the conversation.
 */
export const nudgeDue = (
  settings: NudgeSettings,
  messages: SessionContext["messages"],
): boolean => settings.interval > 0 && stepsSinceLastTodoRead(messages) % settings.interval === 0

/** Deterministic id for the soft-mode synthetic message. */
export const nudgeMessageId = (sessionID: string, requestIndex: number): string =>
  `${SYNTHETIC_PREFIX}${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}_${requestIndex}`

const isSynthetic = (message: RequestMessage): boolean =>
  message.id !== undefined && message.id.startsWith(SYNTHETIC_PREFIX)

const pendingToolCall = (message: RequestMessage): boolean =>
  message.content.some((part): boolean => part.type === "tool-call")

const isNudgePart = (part: RequestMessage["content"][number]): boolean =>
  part.type === "text" && part.metadata?.[NUDGE_MARKER] === true

/**
 * Removes synthetic reminders left by an earlier fire. The hook runs per model
 * request and a host may reuse the mutated array across a tool loop; without
 * this, stale messages would accumulate mid-history.
 */
const stripSyntheticMessages = (messages: SessionContext["messages"]): void => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const id: string | undefined = messages[index]?.id
    if (id === undefined || !id.startsWith(SYNTHETIC_PREFIX)) continue
    messages.splice(index, 1)
  }
}

/**
 * Removes strong-mode reminder parts left by an earlier fire. The part lives on
 * a real user message; if the host reuses the array and a newer user message
 * arrives, the old part would otherwise persist mid-history with an outdated
 * list.
 */
const stripNudgeParts = (messages: SessionContext["messages"]): void => {
  for (let index = 0; index < messages.length; index++) {
    const message: RequestMessage | undefined = messages[index]
    if (message === undefined) continue
    const content = message.content.filter((part): boolean => !isNudgePart(part))
    if (content.length === message.content.length) continue
    messages[index] = { ...message, content }
  }
}

/**
 * Appends a separate synthetic user message at the tail.
 *
 * The tail is the cheapest cache position and never splits a tool-call from its
 * result. When the last message is an assistant message whose tool call has not
 * been answered yet, insertion is skipped for this request; the cadence point is
 * not re-attempted, so the next reminder is the following interval multiple. A
 * retry of the same request re-fires this function and may deliver then. When a
 * message with the same id is already present, it is replaced in place, which
 * keeps same-request retries idempotent.
 */
export const injectSoftNudge = (
  messages: SessionContext["messages"],
  text: string,
  id: string,
): void => {
  const synthetic: RequestMessage = {
    id,
    role: "user",
    content: [{ type: "text", text }],
  }
  const existing: number = messages.findIndex(
    (message: RequestMessage): boolean => message.id === id,
  )
  if (existing !== -1) {
    messages[existing] = synthetic
    return
  }
  const last: RequestMessage | undefined = messages.at(-1)
  if (last !== undefined && last.role === "assistant" && pendingToolCall(last)) return
  messages.push(synthetic)
}

/**
 * Folds the reminder into the last real user message.
 *
 * Message content is readonly in the v2 schema, so the whole message is
 * replaced in the mutable request array instead of mutating a part. The injected
 * part carries a metadata marker, so a repeated fire replaces it instead of
 * stacking another copy.
 */
export const injectStrongNudge = (
  messages: SessionContext["messages"],
  text: string,
): void => {
  const index: number = messages.findLastIndex(
    (message: RequestMessage): boolean => message.role === "user" && !isSynthetic(message),
  )
  const target: RequestMessage | undefined = messages[index]
  if (index === -1 || target === undefined) return
  const at: number = target.content.findIndex(isNudgePart)
  const nudgePart = { type: "text" as const, text, metadata: { [NUDGE_MARKER]: true } }
  const content: RequestMessage["content"] = at === -1
    ? [...target.content, nudgePart]
    : target.content.map((part, position) => position === at ? nudgePart : part)
  messages[index] = { ...target, content }
}

/**
 * Delivers the reminder using the configured method.
 *
 * Any reminder left by an earlier fire is removed first, so a reused request
 * array keeps at most one up-to-date reminder.
 */
export const deliverNudge = (
  messages: SessionContext["messages"],
  text: string,
  force: NudgeForce,
  delivery: { readonly sessionID: string; readonly requestIndex: number },
): void => {
  stripSyntheticMessages(messages)
  stripNudgeParts(messages)
  if (force === "strong") {
    injectStrongNudge(messages, text)
    return
  }
  injectSoftNudge(messages, text, nudgeMessageId(delivery.sessionID, delivery.requestIndex))
}
