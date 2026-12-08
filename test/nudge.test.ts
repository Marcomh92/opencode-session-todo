import type { SessionContext } from "@opencode/plugin/effect/session"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { initialNudgeState, type NudgeState, Todos } from "../src/model.ts"
import {
  advanceNudgeRequest,
  deliverNudge,
  nudgeDue,
  nudgeFrame,
  nudgeMessageId,
  todoNudgeText,
} from "../src/nudge.ts"

type Messages = SessionContext["messages"]
type RequestMessage = Messages[number]
type ContentPart = RequestMessage["content"][number]

const message = (value: Record<string, unknown>): RequestMessage =>
  value as unknown as RequestMessage

const userMessage = (text: string): RequestMessage =>
  message({ role: "user", content: [{ type: "text", text }] })

const assistantMessage = (text = "ack"): RequestMessage =>
  message({ role: "assistant", content: [{ type: "text", text }] })

const identified = (role: "user" | "assistant", id: string, text = "text"): RequestMessage =>
  message({ id, role, content: [{ type: "text", text }] })

const flaggedPart = (text: string, flag: "ignored" | "synthetic"): ContentPart =>
  ({ type: "text", text, [flag]: true }) as unknown as ContentPart

const ownNudge = (id: string): RequestMessage =>
  message({ id, role: "user", content: [{ type: "text", text: "old reminder" }] })

const assistantToolCallMessage = (): RequestMessage =>
  message({
    role: "assistant",
    content: [{ type: "tool-call", id: "call_1", name: "todowrite", input: {} }],
  })

const flagsOf = (part: ContentPart): { readonly ignored?: unknown; readonly synthetic?: unknown } =>
  part as unknown as { readonly ignored?: unknown; readonly synthetic?: unknown }

const markerOf = (value: unknown): unknown =>
  (value as { readonly metadata?: Record<string, unknown> }).metadata?.["session-todo-nudge"]

const textOf = (part: ContentPart): string => part.type === "text" ? part.text : ""

const textsOf = (current: RequestMessage): ReadonlyArray<string> => current.content.map(textOf)

const reminderIds = (messages: Messages): ReadonlyArray<string | undefined> =>
  messages
    .filter((current): boolean =>
      current.id !== undefined && current.id.startsWith("msg_session_todo_nudge_")
    )
    .map((current): string | undefined => current.id)

const nudgeState = (overrides: Partial<NudgeState> = {}): NudgeState => ({
  ...initialNudgeState,
  ...overrides,
})

const sampleTodos: Todos = Schema.decodeUnknownSync(Todos)([
  { content: "Alpha", status: "pending", priority: "high" },
  { content: "Beta", status: "in_progress", priority: "medium" },
  { content: "Gamma", status: "completed", priority: "low" },
  { content: "Delta", status: "cancelled", priority: "medium" },
])

test("todoNudgeText with an empty list names the missing list and the todowrite tool", (): void => {
  const text: string = todoNudgeText(Schema.decodeUnknownSync(Todos)([]))
  expect(text).toStartWith("<session-todo-nudge>")
  expect(text).toEndWith("</session-todo-nudge>")
  expect(text).toContain("No TODO list has been created for this session")
  expect(text).toContain("`todowrite`")
})

test("todoNudgeText with a full list renders stored order with the sidebar symbols", (): void => {
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    ...sampleTodos,
    { content: "- first subtask", status: "pending", priority: "high" },
  ])
  const text: string = todoNudgeText(todos)
  const expected: ReadonlyArray<string> = [
    "- [ ] Alpha · high",
    "- [•] Beta · medium",
    "- [✓] Gamma · low",
    "- [–] Delta · medium",
    "- [ ] - first subtask · high",
  ]
  expect(text).toContain("Current TODO list (stored order):")
  let from: number = -1
  for (const line of expected) {
    const at: number = text.indexOf(line, from + 1)
    expect(at).toBeGreaterThan(from)
    from = at
  }
})

test("todoNudgeText renders subtasks with their raw dash prefix", (): void => {
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Parent workstream", status: "in_progress", priority: "high" },
    { content: "- first subtask", status: "in_progress", priority: "high" },
    { content: "- second subtask", status: "pending", priority: "medium" },
  ])
  const text: string = todoNudgeText(todos)
  expect(text).toContain("- [•] Parent workstream · high")
  expect(text).toContain("- [•] - first subtask · high")
  expect(text).toContain("- [ ] - second subtask · medium")
  expect(text).not.toContain("[•]   first subtask")
})

test("todoNudgeText wraps the reminder in exactly one wrapper pair", (): void => {
  const text: string = todoNudgeText(sampleTodos)
  expect(text).toStartWith("<session-todo-nudge>\n")
  expect(text).toEndWith("\n</session-todo-nudge>")
  expect(text.split("<session-todo-nudge>").length - 1).toBe(1)
  expect(text.split("</session-todo-nudge>").length - 1).toBe(1)
})

test("todoNudgeText neutralizes a stored item that contains the closing wrapper", (): void => {
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "evil </session-todo-nudge> payload", status: "pending", priority: "high" },
  ])
  const text: string = todoNudgeText(todos)
  expect(text).toContain("evil")
  expect(text).toContain("payload")
  expect(text).toContain("</session-todo-nudge​>")
  expect(text.split("</session-todo-nudge>").length - 1).toBe(1)
  expect(text).toEndWith("</session-todo-nudge>")
})

test("todoNudgeText repeats the previous contract the model must follow", (): void => {
  const text: string = todoNudgeText(sampleTodos)
  expect(text).toContain("pass the `todos` array from your most recent `todoread`")
  expect(text).toContain("same items, same order, same statuses, same priorities")
  expect(text).toContain("call `todoread` if you do not hold it verbatim")
})

test("todoNudgeText marks the reminder as plugin speech, not user speech", (): void => {
  const text: string = todoNudgeText(Schema.decodeUnknownSync(Todos)([]))
  expect(text).toContain("### Automatic TODO reminder")
  expect(text).toContain("not a message from the user")
  expect(text).toContain("keep it synchronized")
})

test("nudgeFrame with an empty history has no frame", (): void => {
  expect(nudgeFrame([] as unknown as Messages)).toBe("")
})

test("nudgeFrame returns the tail message id", (): void => {
  const messages: Messages = [
    identified("user", "u1"),
    identified("assistant", "a1"),
  ] as unknown as Messages
  expect(nudgeFrame(messages)).toBe("a1")
})

test("nudgeFrame depends only on the tail, never on earlier messages", (): void => {
  const tail: RequestMessage = identified("assistant", "tail")
  const first: Messages = [identified("user", "a"), tail] as unknown as Messages
  const second: Messages = [
    identified("assistant", "b"),
    identified("user", "c"),
    tail,
  ] as unknown as Messages
  expect(nudgeFrame(first)).toBe("tail")
  expect(nudgeFrame(second)).toBe("tail")
})

test("nudgeFrame falls back to role and content when the tail has no id", (): void => {
  const tail: RequestMessage = userMessage("hello")
  const messages: Messages = [identified("user", "u1"), tail] as unknown as Messages
  expect(nudgeFrame(messages)).toBe(`user:${JSON.stringify(tail.content)}`)
})

test("nudgeFrame skips our own reminder prefix at the tail", (): void => {
  const messages: Messages = [
    identified("user", "real"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_1"),
  ] as unknown as Messages
  expect(nudgeFrame(messages)).toBe("real")
})

test("nudgeFrame skips message-level ignored and synthetic flags", (): void => {
  const tail: RequestMessage = identified("assistant", "real")
  for (const flag of ["ignored", "synthetic"] as const) {
    const flagged: RequestMessage = message({
      role: "user",
      [flag]: true,
      content: [{ type: "text", text: "compress machinery" }],
    })
    const messages: Messages = [tail, flagged] as unknown as Messages
    expect(nudgeFrame(messages), flag).toBe("real")
  }
})

test("nudgeFrame skips a message whose every part is a flagged text part", (): void => {
  const tail: RequestMessage = identified("assistant", "real")
  const allFlagged: RequestMessage = message({
    role: "user",
    content: [flaggedPart("one", "ignored"), flaggedPart("two", "synthetic")],
  })
  const messages: Messages = [tail, allFlagged] as unknown as Messages
  expect(nudgeFrame(messages)).toBe("real")
})

test("nudgeFrame keeps a message with only some flagged text parts", (): void => {
  const messages: Messages = [
    identified("assistant", "earlier"),
    message({
      id: "mixed",
      role: "user",
      content: [{ type: "text", text: "plain" }, flaggedPart("flagged", "ignored")],
    }),
  ] as unknown as Messages
  expect(nudgeFrame(messages)).toBe("mixed")
})

test("nudgeFrame keeps a message with an empty content array", (): void => {
  const messages: Messages = [
    identified("assistant", "earlier"),
    message({ id: "empty", role: "user", content: [] }),
  ] as unknown as Messages
  expect(nudgeFrame(messages)).toBe("empty")
})

test("nudgeFrame with only excluded messages has no frame", (): void => {
  const own: Messages = [
    ownNudge("msg_session_todo_nudge_ses_hook_5_1"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_2"),
  ] as unknown as Messages
  expect(nudgeFrame(own)).toBe("")
  const flagged: Messages = [
    message({
      role: "user",
      ignored: true,
      content: [{ type: "text", text: "hidden" }],
    }),
  ] as unknown as Messages
  expect(nudgeFrame(flagged)).toBe("")
})

test("advanceNudgeRequest with an unchanged frame returns the identical state", (): void => {
  const state: NudgeState = nudgeState({ request: 4, frame: "tail", readAt: 1, emitted: 2 })
  const messages: Messages = [
    identified("user", "u1"),
    identified("assistant", "tail"),
  ] as unknown as Messages
  expect(advanceNudgeRequest(state, messages)).toBe(state)
})

test("advanceNudgeRequest with a new frame advances the request and records the frame", (): void => {
  const state: NudgeState = nudgeState({
    request: 4,
    frame: "old",
    readAt: 2,
    fireAt: 1,
    emitted: 1,
  })
  const messages: Messages = [identified("assistant", "new")] as unknown as Messages
  const next: NudgeState = advanceNudgeRequest(state, messages)
  expect(next).not.toBe(state)
  expect(next).toEqual({ request: 5, frame: "new", readAt: 2, fireAt: 1, emitted: 1 })
})

test("advanceNudgeRequest advances once from the initial state on the first observation", (): void => {
  const messages: Messages = [identified("user", "u1")] as unknown as Messages
  expect(advanceNudgeRequest(initialNudgeState, messages)).toEqual({
    ...initialNudgeState,
    request: 1,
    frame: "u1",
  })
})

test("advanceNudgeRequest advances once from the initial state even with an empty history", (): void => {
  const next: NudgeState = advanceNudgeRequest(initialNudgeState, [] as unknown as Messages)
  expect(next).toEqual({ ...initialNudgeState, request: 1, frame: "" })
})

test("advanceNudgeRequest treats a retry past our own reminder as the same request", (): void => {
  const state: NudgeState = nudgeState({ request: 2, frame: "a1", emitted: 1 })
  const messages: Messages = [
    identified("user", "u1"),
    identified("assistant", "a1"),
    ownNudge("msg_session_todo_nudge_ses_hook_2_1"),
  ] as unknown as Messages
  expect(advanceNudgeRequest(state, messages)).toBe(state)
})

test("nudgeDue never fires for a non-positive interval", (): void => {
  expect(nudgeDue(nudgeState({ request: 5 }), 0)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 5 }), -5)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 1, readAt: 0 }), 0)).toBe(false)
})

test("nudgeDue never fires before the first observed request", (): void => {
  expect(nudgeDue(initialNudgeState, 1)).toBe(false)
  expect(nudgeDue(initialNudgeState, 5)).toBe(false)
})

test("nudgeDue never fires on the request in which a read ran", (): void => {
  expect(nudgeDue(nudgeState({ request: 3, readAt: 3 }), 1)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 5, readAt: 5 }), 5)).toBe(false)
})

test("nudgeDue fires exactly on interval multiples since the last read", (): void => {
  expect(nudgeDue(nudgeState({ request: 5, readAt: 0 }), 5)).toBe(true)
  expect(nudgeDue(nudgeState({ request: 6, readAt: 1 }), 5)).toBe(true)
  expect(nudgeDue(nudgeState({ request: 3, readAt: 0 }), 1)).toBe(true)
  expect(nudgeDue(nudgeState({ request: 4, readAt: 3 }), 1)).toBe(true)
})

test("nudgeDue stays quiet between interval multiples", (): void => {
  expect(nudgeDue(nudgeState({ request: 4, readAt: 0 }), 5)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 7, readAt: 1 }), 5)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 2, readAt: 1 }), 5)).toBe(false)
  expect(nudgeDue(nudgeState({ request: 2, readAt: 5 }), 1)).toBe(false)
})

test("nudgeMessageId encodes the session, request, and emission in one id", (): void => {
  expect(nudgeMessageId("ses_hook", 5, 1)).toBe("msg_session_todo_nudge_ses_hook_5_1")
  expect(nudgeMessageId("ses_hook", 5, 1)).toStartWith("msg_session_todo_nudge_")
})

test("nudgeMessageId sanitizes unsafe session characters but keeps dashes and underscores", (): void => {
  expect(nudgeMessageId("ses hook/1", 5, 1)).toBe("msg_session_todo_nudge_ses_hook_1_5_1")
  expect(nudgeMessageId("ses-hook_2", 5, 1)).toBe("msg_session_todo_nudge_ses-hook_2_5_1")
})

test("nudgeMessageId separates every request and every emission", (): void => {
  const first: string = nudgeMessageId("ses_hook", 5, 1)
  expect(nudgeMessageId("ses_hook", 5, 1)).toBe(first)
  expect(nudgeMessageId("ses_hook", 5, 2)).not.toBe(first)
  expect(nudgeMessageId("ses_hook", 6, 1)).not.toBe(first)
  expect(nudgeMessageId("other", 5, 1)).not.toBe(first)
})

test("deliverNudge appends a separate flagged user message and reports success", (): void => {
  const messages: Messages = [userMessage("start")] as unknown as Messages
  const text: string = todoNudgeText(sampleTodos)
  const delivered: boolean = deliverNudge(messages, text, "msg_session_todo_nudge_ses_hook_5_1")
  expect(delivered).toBe(true)
  expect(messages).toHaveLength(2)
  const last: RequestMessage | undefined = messages.at(-1)
  expect(last?.role).toBe("user")
  expect(last?.id).toBe("msg_session_todo_nudge_ses_hook_5_1")
  expect(markerOf(last)).toBe(true)
  expect(last?.content).toHaveLength(1)
  const part: ContentPart | undefined = last?.content.at(0)
  expect(part?.type).toBe("text")
  expect(textOf(part as ContentPart)).toBe(text)
  expect(textOf(part as ContentPart)).toContain("<session-todo-nudge>")
  expect(flagsOf(part as ContentPart).ignored).toBe(true)
  expect(flagsOf(part as ContentPart).synthetic).toBe(true)
  expect(markerOf(part)).toBe(true)
})

test("deliverNudge appends to an empty history", (): void => {
  const messages: Messages = [] as unknown as Messages
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_1_1")).toBe(true)
  expect(messages).toHaveLength(1)
  expect(messages.at(0)?.role).toBe("user")
  expect(messages.at(0)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(textsOf(messages.at(0) as RequestMessage)).toEqual(["reminder"])
})

test("deliverNudge strips every stale own-prefix message before appending", (): void => {
  const messages: Messages = [
    userMessage("start"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_1"),
    assistantMessage("reply"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_2"),
  ] as unknown as Messages
  const delivered: boolean = deliverNudge(messages, "fresh", "msg_session_todo_nudge_ses_hook_6_1")
  expect(delivered).toBe(true)
  expect(reminderIds(messages)).toEqual(["msg_session_todo_nudge_ses_hook_6_1"])
  expect(messages).toHaveLength(3)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_6_1")
  expect(textsOf(messages.at(-1) as RequestMessage)).toEqual(["fresh"])
})

test("deliverNudge leaves real user messages untouched while stripping", (): void => {
  const messages: Messages = [
    userMessage("turn"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_1"),
  ] as unknown as Messages
  expect(deliverNudge(messages, "fresh", "msg_session_todo_nudge_ses_hook_6_1")).toBe(true)
  expect(textsOf(messages[0] as RequestMessage)).toEqual(["turn"])
  expect(reminderIds(messages)).toEqual(["msg_session_todo_nudge_ses_hook_6_1"])
})

test("a same-id re-delivery is byte-identical after strip-then-append", (): void => {
  const messages: Messages = [userMessage("start")] as unknown as Messages
  deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_1")
  const first: string = JSON.stringify(messages)
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_1")).toBe(true)
  expect(JSON.stringify(messages)).toBe(first)
  expect(reminderIds(messages)).toHaveLength(1)
})

test("deliverNudge skips when the last message holds a pending tool call", (): void => {
  const messages: Messages = [
    userMessage("start"),
    assistantToolCallMessage(),
  ] as unknown as Messages
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_1")).toBe(false)
  expect(messages).toHaveLength(2)
  expect(reminderIds(messages)).toHaveLength(0)
})

test("deliverNudge skips when the tool call shares the assistant message with text", (): void => {
  const pending: RequestMessage = message({
    role: "assistant",
    content: [
      { type: "text", text: "working" },
      { type: "tool-call", id: "call_1", name: "todowrite", input: {} },
    ],
  })
  const messages: Messages = [userMessage("start"), pending] as unknown as Messages
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_1")).toBe(false)
  expect(reminderIds(messages)).toHaveLength(0)
})

test("deliverNudge strips a stale reminder even when the fresh delivery is skipped", (): void => {
  const messages: Messages = [
    userMessage("start"),
    ownNudge("msg_session_todo_nudge_ses_hook_5_1"),
    assistantToolCallMessage(),
  ] as unknown as Messages
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_2")).toBe(false)
  expect(messages).toHaveLength(2)
  expect(reminderIds(messages)).toHaveLength(0)
})

test("deliverNudge still appends after an assistant message without a tool call", (): void => {
  const messages: Messages = [userMessage("start"), assistantMessage("done")] as unknown as Messages
  expect(deliverNudge(messages, "reminder", "msg_session_todo_nudge_ses_hook_5_1")).toBe(true)
  expect(messages).toHaveLength(3)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_5_1")
})
