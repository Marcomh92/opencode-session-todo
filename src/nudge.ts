import type { SessionContext } from "@opencode/plugin/effect/session"
import type { NudgeState, Todo, Todos } from "./model.ts"
import { todoSymbols } from "./summary.ts"

// In-flight injections are plain `Message`-shaped objects, not instances of a
// plugin-local `Message` schema class. The host normalizes request messages with
// its own schema on the provider path, and a class from a separately resolved
// `@opencode/ai` copy would carry a different identity from the host's copy.
// Keep the plain shape unless `@opencode/ai` becomes a host-shared dependency.
type RequestMessage = SessionContext["messages"][number]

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
 * A text part enriched with the cross-plugin exclusion flags.
 *
 * The host's `TextPart` schema does not declare `ignored`/`synthetic`; they are
 * runtime properties the compress plugin reads from the in-flight hook array
 * before the provider path normalizes messages. Every nudge part must carry
 * them so the machinery looks past the whole message.
 */
type NudgeTextPart = RequestMessage["content"][number] & {
  readonly ignored: true
  readonly synthetic: true
}

/** Flags that make a message invisible to the compress plugin's machinery. */
const EXCLUSION_FLAGS: ReadonlyArray<string> = ["ignored", "synthetic"]

const hasExclusionFlag = (value: object): boolean =>
  EXCLUSION_FLAGS.some(
    (flag: string): boolean => (value as Record<string, unknown>)[flag] === true,
  )

const isOwnNudge = (message: RequestMessage): boolean =>
  message.id !== undefined && message.id.startsWith(SYNTHETIC_PREFIX)

const isExcludedPart = (part: RequestMessage["content"][number]): boolean =>
  part.type === "text" && hasExclusionFlag(part)

/**
 * True when a message must not influence nudge timing: one of our own
 * reminders, a message flagged `ignored`/`synthetic`, or a message whose every
 * part is a text part carrying one of those flags. Mirrors the compress
 * plugin's ignored-message contract, so its injected messages never shift a
 * request frame.
 */
const isExcludedMessage = (message: RequestMessage): boolean =>
  isOwnNudge(message)
  || hasExclusionFlag(message)
  || (message.content.length > 0 && message.content.every(isExcludedPart))

/**
 * Identifies the request a hook fire is preparing.
 *
 * The tail (last non-excluded message) changes exactly when a completion, a
 * tool result, or a user message is appended, so a retry of the same request
 * keeps the same frame. Deliberately not a message count: the compress plugin
 * filters retired messages from the array, so counts would drift.
 */
export const nudgeFrame = (messages: SessionContext["messages"]): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message: RequestMessage | undefined = messages[index]
    if (message === undefined || isExcludedMessage(message)) continue
    return message.id ?? `${message.role}:${JSON.stringify(message.content)}`
  }
  return ""
}

/**
 * Advances the persisted request counter when `messages` shows a new request.
 *
 * The same state object is returned when the frame did not change, so the
 * store update skips the rewrite for retries of the request already counted.
 */
export const advanceNudgeRequest = (
  state: NudgeState,
  messages: SessionContext["messages"],
): NudgeState => {
  const frame: string = nudgeFrame(messages)
  return frame === state.frame ? state : { ...state, request: state.request + 1, frame }
}

/**
 * True when the current request is a reminder boundary.
 *
 * Due-ness is measured in persisted model-request numbers since the last todo
 * read; reads reset the phase, writes do not, and the request in which a read
 * ran is itself never a boundary. `request` is `0` before the first hook fire,
 * which is never due.
 */
export const nudgeDue = (state: NudgeState, interval: number): boolean =>
  interval > 0
  && state.request > 0
  && state.request > state.readAt
  && (state.request - state.readAt) % interval === 0

/**
 * Id for a nudge emission. `request` is the persisted monotonic request number
 * and `emitted` the persisted emission count, so a successor can never inherit
 * an id that the compress plugin already retired.
 */
export const nudgeMessageId = (
  sessionID: string,
  request: number,
  emitted: number,
): string => `${SYNTHETIC_PREFIX}${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}_${request}_${emitted}`

const pendingToolCall = (message: RequestMessage): boolean =>
  message.content.some((part): boolean => part.type === "tool-call")

/**
 * Removes reminders left by an earlier fire. The host may reuse the mutated
 * request array across a tool loop or a retry; without this, stale messages
 * would accumulate mid-history. Only our own id prefix is touched.
 */
const stripSyntheticMessages = (messages: SessionContext["messages"]): void => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const id: string | undefined = messages[index]?.id
    if (id === undefined || !id.startsWith(SYNTHETIC_PREFIX)) continue
    messages.splice(index, 1)
  }
}

const nudgePart = (text: string): NudgeTextPart => ({
  type: "text",
  text,
  ignored: true,
  synthetic: true,
  metadata: { [NUDGE_MARKER]: true },
})

const nudgeMessage = (id: string, text: string): RequestMessage => ({
  id,
  role: "user",
  content: [nudgePart(text)],
  metadata: { [NUDGE_MARKER]: true },
})

/**
 * Delivers the reminder as a separate user message at the tail.
 *
 * The message is text-only, and its sole part carries the cross-plugin
 * exclusion flags, so the compress plugin neither counts it, gives it an id or
 * range, nor keeps it through a compress. The wrapper, id prefix, and metadata
 * marker give that plugin three independent ways to recognize our reminders.
 * Delivery is skipped when the last message is an assistant message whose tool
 * call has not been answered yet, because a user message between a tool call
 * and its result is invalid for providers. The caller must not record a fire
 * when `false` is returned.
 */
export const deliverNudge = (
  messages: SessionContext["messages"],
  text: string,
  id: string,
): boolean => {
  stripSyntheticMessages(messages)
  const last: RequestMessage | undefined = messages.at(-1)
  if (last !== undefined && last.role === "assistant" && pendingToolCall(last)) return false
  messages.push(nudgeMessage(id, text))
  return true
}
