import { afterEach, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import type { Stats } from "node:fs"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  displayContent,
  initialNudgeState,
  inProgressCount,
  isSubtask,
  type NudgeState,
  type Snapshot,
  type Todo,
  type TodoError,
  Todos,
} from "../src/model.ts"
import { makeTodoStore, makeTodoStoreWithLimit, SessionDirectory } from "../src/store.ts"
import type { TodoStore, WriteResult } from "../src/store.ts"

const directories: Set<string> = new Set()

const temporary = async (): Promise<string> => {
  const directory: string = await mkdtemp(join(tmpdir(), "opencode-todo-"))
  directories.add(directory)
  return directory
}

afterEach(async (): Promise<void> => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true })
  directories.clear()
})

const newStore = async (): Promise<TodoStore> => Effect.runPromise(makeTodoStore)

const failureOf = async (
  effect: Effect.Effect<unknown, TodoError>,
): Promise<TodoError | undefined> =>
  Effect.runPromise(
    Effect.flip(effect).pipe(
      Effect.catch((): Effect.Effect<undefined> => Effect.succeed(undefined)),
    ),
  )

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

const identity = async (
  path: string,
): Promise<{ readonly inode: number; readonly modified: number }> => {
  const info: Stats = await lstat(path)
  return { inode: info.ino, modified: info.mtimeMs }
}

const priorityFor = (index: number): "high" | "medium" | "low" => {
  const remainder: number = index % 3
  if (remainder === 0) return "high"
  if (remainder === 1) return "medium"
  return "low"
}

const letterFor = (index: number): "A" | "B" | "C" => {
  const priority: "high" | "medium" | "low" = priorityFor(index)
  if (priority === "high") return "A"
  if (priority === "medium") return "B"
  return "C"
}

const listFor = (index: number, label: string): Todos =>
  Schema.decodeUnknownSync(Todos)([
    {
      content: `${label} ${index} +p${index} @c${index}`,
      status: "pending",
      priority: priorityFor(index),
    },
  ])

const validTodos = (content: string): Todos =>
  Schema.decodeUnknownSync(Todos)([{ content, status: "pending", priority: "high" }])

const emptyTodos: Todos = Schema.decodeUnknownSync(Todos)([])

const todoOf = (content: string): Todo =>
  Schema.decodeUnknownSync(Todos)([{ content, status: "pending", priority: "high" }])[0] as Todo

const sessionDirectory = (directory: string, name: string): SessionDirectory =>
  Schema.decodeUnknownSync(SessionDirectory)({ directory, name })

test("a session can replace and reopen its list as standard todo.txt", async (): Promise<void> => {
  const directory: string = await mkdtemp(join(tmpdir(), "opencode-todo-"))
  directories.add(directory)
  const store = await Effect.runPromise(makeTodoStore)
  const session = sessionDirectory(directory, "ses_example")
  const todos = Schema.decodeUnknownSync(Todos)([
    { content: "Ship +plugin @opencode", status: "in_progress", priority: "high" },
    { content: "Read the docs", status: "completed", priority: "low" },
  ])
  await Effect.runPromise(store.write(session, todos))
  expect(await readFile(join(directory, ".agents/sessions/ses_example/todo.txt"), "utf8")).toBe(
    "(A) Ship +plugin @opencode status:in_progress\nx Read the docs pri:C\n",
  )
  const reopened = await Effect.runPromise(makeTodoStore)
  expect((await Effect.runPromise(reopened.read(session))).todos).toEqual(todos)
})

test("write reports the replaced list as previous", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_previous")
  const first: WriteResult = await Effect.runPromise(store.write(session, validTodos("First")))
  expect(first.path).toBe(join(directory, ".agents", "sessions", "ses_previous", "todo.txt"))
  expect(first.todos).toEqual(validTodos("First"))
  expect(first.previous).toEqual(emptyTodos)
  const second: WriteResult = await Effect.runPromise(store.write(session, validTodos("Second")))
  expect(second.todos).toEqual(validTodos("Second"))
  expect(second.previous).toEqual(validTodos("First"))
})

test("completing and reopening an externally dated task preserves its creation date", async (): Promise<void> => {
  const directory: string = await mkdtemp(join(tmpdir(), "opencode-todo-"))
  directories.add(directory)
  const path: string = join(directory, ".agents/sessions/ses_dated/todo.txt")
  await mkdir(join(directory, ".agents/sessions/ses_dated"), { recursive: true })
  await writeFile(path, "(A) 2026-10-01 Ship +plugin @opencode\n")
  const store = await Effect.runPromise(makeTodoStore)
  const session = sessionDirectory(directory, "ses_dated")
  const done = Schema.decodeUnknownSync(Todos)([
    { content: "Ship +plugin @opencode", status: "completed", priority: "high" },
  ])
  await Effect.runPromise(store.write(session, done))
  expect(await readFile(path, "utf8")).toMatch(
    /^x \d{4}-\d{2}-\d{2} 2026-10-01 Ship \+plugin @opencode pri:A\n$/,
  )
  const reopened = Schema.decodeUnknownSync(Todos)([
    { content: "Ship +plugin @opencode", status: "pending", priority: "high" },
  ])
  await Effect.runPromise(store.write(session, reopened))
  expect(await readFile(path, "utf8")).toBe("(A) 2026-10-01 Ship +plugin @opencode\n")
})

test("a missing list reads as empty without creating project directories", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_missing")
  const snapshot: Snapshot = await Effect.runPromise(store.read(session))
  expect(snapshot.path).toBe(join(directory, ".agents", "sessions", "ses_missing", "todo.txt"))
  expect(snapshot.todos).toEqual(emptyTodos)
  expect(await readdir(directory)).toEqual([])
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
})

test("all statuses and priorities round-trip through todo.txt bytes", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_statuses")
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Ship +plugin @work", status: "pending", priority: "high" },
    { content: "Review @team", status: "in_progress", priority: "medium" },
    { content: "Read docs", status: "completed", priority: "low" },
    { content: "Old plan", status: "completed", priority: "high" },
    { content: "Dropped idea", status: "cancelled", priority: "medium" },
    { content: "Backlog +later", status: "pending", priority: "low" },
  ])
  await Effect.runPromise(store.write(session, todos))
  expect(
    await readFile(join(directory, ".agents", "sessions", "ses_statuses", "todo.txt"), "utf8"),
  ).toBe(
    "(A) Ship +plugin @work\n"
      + "(B) Review @team status:in_progress\n"
      + "x Read docs pri:C\n"
      + "x Old plan pri:A\n"
      + "x Dropped idea pri:B status:cancelled\n"
      + "(C) Backlog +later\n",
  )
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(todos)
})

test("writes replace the list in input order and an empty list clears the file", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_replace")
  const path: string = join(directory, ".agents", "sessions", "ses_replace", "todo.txt")
  const first: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "pending", priority: "high" },
    { content: "Second", status: "pending", priority: "medium" },
    { content: "Third", status: "pending", priority: "low" },
  ])
  await Effect.runPromise(store.write(session, first))
  expect(await readFile(path, "utf8")).toBe("(A) First\n(B) Second\n(C) Third\n")
  const second: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Third", status: "completed", priority: "low" },
    { content: "First", status: "pending", priority: "high" },
  ])
  await Effect.runPromise(store.write(session, second))
  expect(await readFile(path, "utf8")).toBe("x Third pri:C\n(A) First\n")
  const empty: Todos = Schema.decodeUnknownSync(Todos)([])
  await Effect.runPromise(store.write(session, empty))
  expect(await readFile(path, "utf8")).toBe("")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(emptyTodos)
})

test("writing an identical existing list leaves the file untouched", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_identical")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_identical")
  const path: string = join(sessionPath, "todo.txt")
  const todos: Todos = validTodos("Unchanged")
  await Effect.runPromise(store.write(session, todos))
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const rewritten: WriteResult = await Effect.runPromise(store.write(session, todos))
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(rewritten.path).toBe(path)
  expect(rewritten.todos).toEqual(todos)
  expect(rewritten.previous).toEqual(todos)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe("(A) Unchanged\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("writing an identical empty list leaves an existing empty file untouched", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_identical_empty")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_identical_empty")
  const path: string = join(sessionPath, "todo.txt")
  await Effect.runPromise(store.write(session, emptyTodos))
  expect(await pathExists(path)).toBe(true)
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const rewritten: WriteResult = await Effect.runPromise(store.write(session, emptyTodos))
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(rewritten.path).toBe(path)
  expect(rewritten.todos).toEqual(emptyTodos)
  expect(rewritten.previous).toEqual(emptyTodos)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe("")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("an initial empty write still creates todo.txt", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_empty_initial")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_empty_initial")
  const path: string = join(sessionPath, "todo.txt")
  const created: WriteResult = await Effect.runPromise(store.write(session, emptyTodos))
  expect(created.path).toBe(path)
  expect(created.todos).toEqual(emptyTodos)
  expect(created.previous).toEqual(emptyTodos)
  expect(await pathExists(path)).toBe(true)
  expect(await readFile(path, "utf8")).toBe("")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(emptyTodos)
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("a stale expected list is still rejected without touching an identical file", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_stale")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_stale")
  const path: string = join(sessionPath, "todo.txt")
  const stored: Todos = validTodos("Stored")
  await Effect.runPromise(store.write(session, stored))
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const error: TodoError | undefined = await failureOf(
    store.write(session, stored, emptyTodos),
  )
  expect(error?._tag).toBe("TodoError")
  expect(error?.message).toContain("does not match the `previous` list")
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe("(A) Stored\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("session names isolate lists within a project and across projects", async (): Promise<void> => {
  const first: string = await temporary()
  const second: string = await temporary()
  const store: TodoStore = await newStore()
  const alpha: SessionDirectory = sessionDirectory(first, "ses_alpha")
  const beta: SessionDirectory = sessionDirectory(first, "ses_beta")
  const alphaElsewhere: SessionDirectory = sessionDirectory(second, "ses_alpha")
  const alphaTodos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha in first project", status: "pending", priority: "high" },
  ])
  const betaTodos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Beta in first project", status: "pending", priority: "low" },
  ])
  const elsewhereTodos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha in second project", status: "in_progress", priority: "medium" },
  ])
  await Effect.runPromise(store.write(alpha, alphaTodos))
  await Effect.runPromise(store.write(beta, betaTodos))
  await Effect.runPromise(store.write(alphaElsewhere, elsewhereTodos))
  expect(await readFile(join(first, ".agents", "sessions", "ses_alpha", "todo.txt"), "utf8")).toBe(
    "(A) Alpha in first project\n",
  )
  expect(await readFile(join(first, ".agents", "sessions", "ses_beta", "todo.txt"), "utf8")).toBe(
    "(C) Beta in first project\n",
  )
  expect(await readFile(join(second, ".agents", "sessions", "ses_alpha", "todo.txt"), "utf8")).toBe(
    "(B) Alpha in second project status:in_progress\n",
  )
  expect((await Effect.runPromise(store.read(alpha))).todos).toEqual(alphaTodos)
  expect((await Effect.runPromise(store.read(beta))).todos).toEqual(betaTodos)
  expect((await Effect.runPromise(store.read(alphaElsewhere))).todos).toEqual(elsewhereTodos)
})

test("the Todos schema rejects malformed lists", (): void => {
  expect(
    Schema.decodeUnknownSync(Todos)([{ content: "Valid", status: "pending", priority: "medium" }]),
  ).toHaveLength(1)
  expect(
    Schema.decodeUnknownSync(Todos)([
      { content: "One", status: "in_progress", priority: "high" },
      { content: "Two", status: "in_progress", priority: "low" },
    ]),
  ).toHaveLength(2)
  const rejects = (input: unknown): void => {
    expect((): Todos => Schema.decodeUnknownSync(Todos)(input)).toThrow()
  }
  rejects([{ content: "", status: "pending", priority: "high" }])
  rejects([{ content: "  padded  ", status: "pending", priority: "high" }])
  rejects([{ content: "Line\nbreak", status: "pending", priority: "high" }])
  rejects([{ content: "Valid", status: "blocked", priority: "high" }])
  rejects([{ content: "Valid", status: "pending", priority: "urgent" }])
  rejects([{ content: "Ship status:done", status: "pending", priority: "high" }])
  rejects([{ content: "Ship pri:A", status: "pending", priority: "high" }])
  rejects([{ content: "Discuss status:", status: "pending", priority: "high" }])
  rejects([{ content: "Discuss pri:", status: "pending", priority: "high" }])
  rejects([{ content: "(A) Smuggled", status: "pending", priority: "high" }])
  rejects([{ content: "2026-01-01 Smuggled", status: "pending", priority: "high" }])
})

test("the default store rejects a write with two in_progress and leaves the file unchanged", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_default")
  const path: string = join(directory, ".agents", "sessions", "ses_limit_default", "todo.txt")
  const stored: Todos = validTodos("Stored")
  await Effect.runPromise(store.write(session, stored))
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  const error: TodoError | undefined = await failureOf(store.write(session, overLimit))
  expect(error?._tag).toBe("TodoError")
  expect(error?.message).toBe("At most 1 todo may be in_progress (got 2).")
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe("(A) Stored\n")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(stored)
})

test("an unlimited store accepts two in_progress", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(0))
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_none")
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  const written: WriteResult = await Effect.runPromise(store.write(session, overLimit))
  expect(written.todos).toEqual(overLimit)
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(overLimit)
})

test("a limit-2 store accepts two in_progress but rejects three", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(2))
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_two")
  const path: string = join(directory, ".agents", "sessions", "ses_limit_two", "todo.txt")
  const pair: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  await Effect.runPromise(store.write(session, pair))
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(pair)
  const trio: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
    { content: "Third", status: "in_progress", priority: "medium" },
  ])
  const error: TodoError | undefined = await failureOf(store.write(session, trio))
  expect(error?._tag).toBe("TodoError")
  expect(error?.message).toBe("At most 2 todos may be in_progress (got 3).")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(pair)
  expect(await readFile(path, "utf8")).toBe(
    "(A) First status:in_progress\n(C) Second status:in_progress\n",
  )
})

test("isSubtask marks only dash-space-prefixed content", (): void => {
  expect(isSubtask(todoOf("- first subtask"))).toBe(true)
  expect(isSubtask(todoOf("- orphan line with no parent above it"))).toBe(true)
  expect(isSubtask(todoOf("Parent workstream"))).toBe(false)
  expect(isSubtask(todoOf("-no space after dash"))).toBe(false)
  expect(isSubtask(todoOf("Task with - inside"))).toBe(false)
})

test("displayContent renders subtasks indented without the dash prefix", (): void => {
  expect(displayContent(todoOf("- first subtask"))).toBe("  first subtask")
  expect(displayContent(todoOf("Parent workstream"))).toBe("Parent workstream")
  expect(displayContent(todoOf("-no space after dash"))).toBe("-no space after dash")
  expect(displayContent(todoOf("Task with - inside"))).toBe("Task with - inside")
  expect(displayContent(todoOf("- orphan"))).toBe("  orphan")
  expect(displayContent(todoOf("-  nested"))).toBe("   nested")
  expect(displayContent(todoOf("- - nested"))).toBe("  - nested")
})

test("inProgressCount ignores in_progress subtasks", (): void => {
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Parent workstream", status: "in_progress", priority: "high" },
    { content: "- first subtask", status: "in_progress", priority: "high" },
    { content: "- second subtask", status: "in_progress", priority: "medium" },
    { content: "Other pending", status: "pending", priority: "low" },
  ])
  expect(inProgressCount(todos)).toBe(1)
})

test("a limit-1 store accepts one top-level in_progress alongside in_progress subtasks", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_subtasks")
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Parent workstream", status: "in_progress", priority: "high" },
    { content: "- first subtask", status: "in_progress", priority: "high" },
    { content: "- second subtask", status: "in_progress", priority: "medium" },
    { content: "Other pending", status: "pending", priority: "low" },
  ])
  const written: WriteResult = await Effect.runPromise(store.write(session, todos))
  expect(written.todos).toEqual(todos)
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(todos)
})

test("a limit-1 store exempts in_progress subtasks with no top-level in_progress", async (): Promise<void> => {
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Pending parent", status: "pending", priority: "high" },
    { content: "- first subtask", status: "in_progress", priority: "high" },
    { content: "- second subtask", status: "in_progress", priority: "medium" },
  ])
  expect(inProgressCount(todos)).toBe(0)
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_orphan_subtasks")
  const written: WriteResult = await Effect.runPromise(store.write(session, todos))
  expect(written.todos).toEqual(todos)
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(todos)
})

test("a limit-1 store reports only the top-level count when subtasks are present", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_subtask_count")
  const path: string = join(directory, ".agents", "sessions", "ses_limit_subtask_count", "todo.txt")
  const stored: Todos = validTodos("Stored")
  await Effect.runPromise(store.write(session, stored))
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
    { content: "- subtask", status: "in_progress", priority: "medium" },
  ])
  const error: TodoError | undefined = await failureOf(store.write(session, overLimit))
  expect(error?._tag).toBe("TodoError")
  expect(error?.message).toBe("At most 1 todo may be in_progress (got 2).")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(stored)
  expect(await readFile(path, "utf8")).toBe("(A) Stored\n")
})

test("a limit-1 store still reads an over-limit list", async (): Promise<void> => {
  const directory: string = await temporary()
  const unlimited: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(0))
  const limited: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_read")
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  await Effect.runPromise(unlimited.write(session, overLimit))
  expect((await Effect.runPromise(limited.read(session))).todos).toEqual(overLimit)
})

test("an identical over-limit resend is a successful no-op", async (): Promise<void> => {
  const directory: string = await temporary()
  const unlimited: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(0))
  const limited: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_limit_noop")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_limit_noop")
  const path: string = join(sessionPath, "todo.txt")
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  await Effect.runPromise(unlimited.write(session, overLimit))
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const rewritten: WriteResult = await Effect.runPromise(limited.write(session, overLimit))
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(rewritten.path).toBe(path)
  expect(rewritten.todos).toEqual(overLimit)
  expect(rewritten.previous).toEqual(overLimit)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe(
    "(A) First status:in_progress\n(C) Second status:in_progress\n",
  )
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("the SessionDirectory schema rejects relative directories and unsafe names", async (): Promise<void> => {
  const directory: string = await temporary()
  expect(
    (): SessionDirectory =>
      Schema.decodeUnknownSync(SessionDirectory)({ directory, name: "ses_valid" }),
  ).not.toThrow()
  const rejects = (input: unknown): void => {
    expect((): SessionDirectory => Schema.decodeUnknownSync(SessionDirectory)(input)).toThrow()
  }
  rejects({ directory: "relative/path", name: "ses_valid" })
  rejects({ directory, name: "../escape" })
  rejects({ directory, name: "." })
  rejects({ directory, name: "/" })
})

test("externally edited CRLF, BOM, blank lines, and metadata survive read and an identical write", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_external")
  const path: string = join(directory, ".agents", "sessions", "ses_external", "todo.txt")
  await mkdir(join(directory, ".agents", "sessions", "ses_external"), { recursive: true })
  const external: string =
    "\uFEFF(A) Alpha +project @context due:2026-01-05\r\n\r\n(B) Beta +other @home due:2026-02-01\r\n"
  await writeFile(path, external)
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha +project @context due:2026-01-05", status: "pending", priority: "high" },
    { content: "Beta +other @home due:2026-02-01", status: "pending", priority: "medium" },
  ])
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(todos)
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  await Effect.runPromise(store.write(session, todos))
  const after: { readonly inode: number; readonly modified: number } = await identity(path)
  expect(after).toEqual(before)
  expect(await readFile(path, "utf8")).toBe(external)
  const updated: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha +project @context due:2026-01-05", status: "pending", priority: "high" },
    { content: "Beta +other @home due:2026-02-01", status: "in_progress", priority: "medium" },
  ])
  await Effect.runPromise(store.write(session, updated))
  expect(await readFile(path, "utf8")).toBe(
    "(A) Alpha +project @context due:2026-01-05\n(B) Beta +other @home due:2026-02-01 status:in_progress\n",
  )
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(updated)
})

test("a disk status mismatch fails read and write without touching the file", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_mismatch")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_mismatch")
  const path: string = join(sessionPath, "todo.txt")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(path, "(A) Disagrees status:completed\n")
  const readError: TodoError | undefined = await failureOf(store.read(session))
  expect(readError?._tag).toBe("TodoError")
  expect(readError?.message).toContain("todo.txt line 1")
  expect(readError?.message).toContain("disagree")
  const writeError: TodoError | undefined = await failureOf(
    store.write(session, validTodos("Replacement")),
  )
  expect(writeError?._tag).toBe("TodoError")
  expect(writeError?.message).toContain("disagree")
  expect(await readFile(path, "utf8")).toBe("(A) Disagrees status:completed\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("a duplicate disk status token fails read and write without touching the file", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_duplicate")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_duplicate")
  const path: string = join(sessionPath, "todo.txt")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(path, "(A) Repeated status:pending status:pending\n")
  const readError: TodoError | undefined = await failureOf(store.read(session))
  expect(readError?._tag).toBe("TodoError")
  expect(readError?.message).toContain("Duplicate status:")
  const writeError: TodoError | undefined = await failureOf(
    store.write(session, validTodos("Replacement")),
  )
  expect(writeError?._tag).toBe("TodoError")
  expect(writeError?.message).toContain("Duplicate status:")
  expect(await readFile(path, "utf8")).toBe("(A) Repeated status:pending status:pending\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

// File symlinks require Developer Mode/admin on Windows, so this runs on POSIX only.
test.skipIf(process.platform === "win32")(
  "read and write reject a symlinked todo file",
  async (): Promise<void> => {
    const directory: string = await temporary()
    const outside: string = await temporary()
    const store: TodoStore = await newStore()
    const session: SessionDirectory = sessionDirectory(directory, "ses_link")
    const sessionPath: string = join(directory, ".agents", "sessions", "ses_link")
    const path: string = join(sessionPath, "todo.txt")
    const outsidePath: string = join(outside, "outside.txt")
    await mkdir(sessionPath, { recursive: true })
    await writeFile(outsidePath, "(A) Outside secret\n")
    await symlink(outsidePath, path)
    const readError: TodoError | undefined = await failureOf(store.read(session))
    expect(readError?._tag).toBe("TodoError")
    expect(readError?.message).toContain("must be a regular file")
    const writeError: TodoError | undefined = await failureOf(
      store.write(session, validTodos("Replacement")),
    )
    expect(writeError?._tag).toBe("TodoError")
    expect(writeError?.message).toContain("must be a regular file")
    expect(await readFile(outsidePath, "utf8")).toBe("(A) Outside secret\n")
    expect((await lstat(path)).isSymbolicLink()).toBe(true)
    expect(await readdir(sessionPath)).toEqual(["todo.txt"])
  },
)

test("read rejects a .agents symlink escaping the project", async (): Promise<void> => {
  const directory: string = await temporary()
  const outside: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_foreign")
  const outsideDirectory: string = join(outside, "sessions", "ses_foreign")
  const outsidePath: string = join(outsideDirectory, "todo.txt")
  await mkdir(outsideDirectory, { recursive: true })
  await writeFile(outsidePath, "(A) Foreign task\n")
  await symlink(
    outside,
    join(directory, ".agents"),
    process.platform === "win32" ? "junction" : "dir",
  )
  const readError: TodoError | undefined = await failureOf(store.read(session))
  expect(await readFile(outsidePath, "utf8")).toBe("(A) Foreign task\n")
  expect(readError?._tag).toBe("TodoError")
  expect(readError?.message).toContain("must be a real directory")
})

test("write rejects a .agents symlink escaping the project", async (): Promise<void> => {
  const directory: string = await temporary()
  const outside: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_foreign")
  const outsideDirectory: string = join(outside, "sessions", "ses_foreign")
  const outsidePath: string = join(outsideDirectory, "todo.txt")
  await mkdir(outsideDirectory, { recursive: true })
  await writeFile(outsidePath, "(A) Foreign task\n")
  await symlink(
    outside,
    join(directory, ".agents"),
    process.platform === "win32" ? "junction" : "dir",
  )
  const writeError: TodoError | undefined = await failureOf(
    store.write(session, validTodos("Replacement")),
  )
  expect(writeError?._tag).toBe("TodoError")
  expect(writeError?.message).toContain("must be a real directory")
  expect(await readFile(outsidePath, "utf8")).toBe("(A) Foreign task\n")
  expect((await lstat(join(directory, ".agents"))).isSymbolicLink()).toBe(true)
  expect(await readdir(outsideDirectory)).toEqual(["todo.txt"])
})

test("concurrent writes and reads expose only complete snapshots", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_concurrent")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_concurrent")
  const path: string = join(sessionPath, "todo.txt")

  const initial: Todos[] = []
  const initialExpected: string[] = []
  for (let index = 0; index < 16; index += 1) {
    initial.push(listFor(index, "Task"))
    initialExpected.push(`(${letterFor(index)}) Task ${index} +p${index} @c${index}\n`)
  }
  const firstRound: WriteResult[] = await Promise.all(
    initial.map(
      (todos: Todos): Promise<WriteResult> => Effect.runPromise(store.write(session, todos)),
    ),
  )
  expect(firstRound.map((result: WriteResult): Todos => result.todos)).toEqual(initial)
  expect(initialExpected).toContain(await readFile(path, "utf8"))
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])

  const updated: Todos[] = []
  const updatedExpected: string[] = []
  for (let index = 0; index < 16; index += 1) {
    updated.push(listFor(index, "Updated"))
    updatedExpected.push(`(${letterFor(index)}) Updated ${index} +p${index} @c${index}\n`)
  }
  const writes: Promise<WriteResult>[] = updated.map(
    (todos: Todos): Promise<WriteResult> => Effect.runPromise(store.write(session, todos)),
  )
  const reads: Promise<Snapshot>[] = []
  for (let index = 0; index < 32; index += 1) {
    reads.push(Effect.runPromise(store.read(session)))
  }
  const [written, observed]: [WriteResult[], Snapshot[]] = await Promise.all([
    Promise.all(writes),
    Promise.all(reads),
  ])
  expect(written.map((result: WriteResult): Todos => result.todos)).toEqual(updated)
  const possible: Todos[] = [...initial, ...updated]
  for (const snapshot of observed) {
    expect(possible).toContainEqual(snapshot.todos)
  }
  const final: Snapshot = await Effect.runPromise(store.read(session))
  expect(updated).toContainEqual(final.todos)
  expect(updatedExpected).toContain(await readFile(path, "utf8"))
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

// Do not assert a single winner for interleaved cross-instance writes: the
// load-then-rename window is timing-dependent, so only the sequential case is
// pinned here.
test("two instances over one directory share storage: a stale previous conflicts and a fresh one succeeds", async (): Promise<void> => {
  // Each store holds its own semaphore, so only the file on disk is shared.
  const directory: string = await temporary()
  const first: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(1))
  const second: TodoStore = await Effect.runPromise(makeTodoStoreWithLimit(1))
  const session: SessionDirectory = sessionDirectory(directory, "ses_two_instances")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_two_instances")
  const path: string = join(sessionPath, "todo.txt")
  const alpha: Todos = validTodos("Alpha")
  const beta: Todos = validTodos("Beta")
  const written: WriteResult = await Effect.runPromise(first.write(session, alpha))
  const seen: Snapshot = await Effect.runPromise(second.read(session))
  expect(seen.path).toBe(path)
  expect(seen.todos).toEqual(alpha)
  // `written.previous` is the pre-write list, so passing it back replays the
  // stale client state from before the first write landed.
  const stale: TodoError | undefined = await failureOf(
    second.write(session, beta, written.previous),
  )
  expect(stale?._tag).toBe("TodoError")
  expect(stale?.message).toContain("does not match the `previous` list")
  expect(await readFile(path, "utf8")).toBe("(A) Alpha\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
  const retried: WriteResult = await Effect.runPromise(second.write(session, beta, alpha))
  expect(retried.previous).toEqual(alpha)
  expect(await readFile(path, "utf8")).toBe("(A) Beta\n")
  expect((await Effect.runPromise(first.read(session))).todos).toEqual(beta)
})

test("read and write reject a todo.txt directory without removing it", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_isdir")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_isdir")
  const path: string = join(sessionPath, "todo.txt")
  await mkdir(sessionPath, { recursive: true })
  await mkdir(path)
  const readError: TodoError | undefined = await failureOf(store.read(session))
  expect(readError?._tag).toBe("TodoError")
  expect(readError?.message).toContain("todo.txt must be a regular file")
  const writeError: TodoError | undefined = await failureOf(
    store.write(session, validTodos("Replacement")),
  )
  expect(writeError?._tag).toBe("TodoError")
  expect(writeError?.message).toContain("todo.txt must be a regular file")
  expect((await lstat(path)).isDirectory()).toBe(true)
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

// On POSIX, rename needs directory write permission — not file permission — so a
// read-only todo.txt does not force rename failure. This runs on Windows only,
// where replacing a read-only destination fails with EPERM/EACCES.
test.skipIf(process.platform !== "win32")(
  "a failed rename surfaces Cannot write and leaves no temp residue",
  async (): Promise<void> => {
    const directory: string = await temporary()
    const store: TodoStore = await newStore()
    const session: SessionDirectory = sessionDirectory(directory, "ses_rename_fail")
    const sessionPath: string = join(directory, ".agents", "sessions", "ses_rename_fail")
    const path: string = join(sessionPath, "todo.txt")
    await Effect.runPromise(store.write(session, validTodos("Stored")))
    await chmod(path, 0o444)
    try {
      const error: TodoError | undefined = await failureOf(
        store.write(session, validTodos("Changed")),
      )
      expect(error?._tag).toBe("TodoError")
      expect(error?.message).toContain("Cannot write")
      expect(error?.message).toMatch(/EPERM|EACCES|EBUSY/)
      expect(await readdir(sessionPath)).toEqual(["todo.txt"])
    } finally {
      await chmod(path, 0o600)
    }
  },
)

test("a missing nudge file reads as the initial state without creating anything", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_missing")
  expect(await Effect.runPromise(store.readNudge(session))).toEqual(initialNudgeState)
  expect(await readdir(directory)).toEqual([])
  const path: string = join(directory, ".agents", "sessions", "ses_nudge_missing", "nudge.json")
  expect(await pathExists(path)).toBe(false)
})

test("nudge state round-trips through nudge.json and composes across updates", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_roundtrip")
  const path: string = join(directory, ".agents", "sessions", "ses_nudge_roundtrip", "nudge.json")
  const written: NudgeState = await Effect.runPromise(
    store.updateNudge(session, (state) => ({ ...state, request: 3, frame: "tail", readAt: 1 })),
  )
  expect(written).toEqual({ request: 3, frame: "tail", readAt: 1, fireAt: 0, emitted: 0 })
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(written)
  expect(await Effect.runPromise(store.readNudge(session))).toEqual(written)
  const advanced: NudgeState = await Effect.runPromise(
    store.updateNudge(session, (state) => ({
      ...state,
      request: state.request + 1,
      emitted: state.emitted + 1,
    })),
  )
  expect(advanced).toEqual({ request: 4, frame: "tail", readAt: 1, fireAt: 0, emitted: 1 })
  expect(await Effect.runPromise(store.readNudge(session))).toEqual(advanced)
})

test("malformed nudge state fails reads and updates with the delete-to-reset hint", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_malformed")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_nudge_malformed")
  const path: string = join(sessionPath, "nudge.json")
  await mkdir(sessionPath, { recursive: true })
  for (const corrupt of ["{not json", `{"request": "three"}`]) {
    await writeFile(path, corrupt, "utf8")
    const readError: TodoError | undefined = await failureOf(store.readNudge(session))
    expect(readError?._tag, corrupt).toBe("TodoError")
    expect(readError?.message, corrupt).toStartWith(`Invalid nudge state in ${path}:`)
    expect(readError?.message, corrupt).toEndWith(`delete ${path} to reset the reminder cadence`)
    const updateError: TodoError | undefined = await failureOf(
      store.updateNudge(session, (state) => state),
    )
    expect(updateError?._tag, corrupt).toBe("TodoError")
    expect(updateError?.message, corrupt).toStartWith(`Invalid nudge state in ${path}:`)
    expect(updateError?.message, corrupt).toEndWith(`delete ${path} to reset the reminder cadence`)
    expect(await readFile(path, "utf8"), corrupt).toBe(corrupt)
  }
})

test("an unchanged nudge update skips the rewrite", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_noop")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_nudge_noop")
  const path: string = join(sessionPath, "nudge.json")
  const written: NudgeState = await Effect.runPromise(
    store.updateNudge(session, (state) => ({ ...state, request: 2 })),
  )
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  const same: NudgeState = await Effect.runPromise(store.updateNudge(session, (state) => state))
  expect(same).toEqual(written)
  expect(await identity(path)).toEqual(before)
  expect(await readFile(path, "utf8")).toBe(JSON.stringify(written))
  expect(await readdir(sessionPath)).toEqual(["nudge.json"])
})

test("a todo read leaves the persisted nudge cadence untouched", async (): Promise<void> => {
  const directory: string = await temporary()
  const store: TodoStore = await newStore()
  const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_read")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_nudge_read")
  const path: string = join(sessionPath, "nudge.json")
  const cadence: NudgeState = await Effect.runPromise(
    store.updateNudge(session, (state) => ({
      ...state,
      request: 3,
      frame: "tail",
      readAt: 1,
      fireAt: 2,
      emitted: 1,
    })),
  )
  const before: { readonly inode: number; readonly modified: number } = await identity(path)
  await Effect.runPromise(store.read(session))
  expect(await Effect.runPromise(store.readNudge(session))).toEqual(cadence)
  expect(await identity(path)).toEqual(before)
})

// POSIX file modes are not observable on Windows, so this runs on POSIX only.
test.skipIf(process.platform === "win32")(
  "nudge.json is created with owner-only permissions",
  async (): Promise<void> => {
    const directory: string = await temporary()
    const store: TodoStore = await newStore()
    const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_mode")
    const sessionPath: string = join(directory, ".agents", "sessions", "ses_nudge_mode")
    const path: string = join(sessionPath, "nudge.json")
    await Effect.runPromise(
      store.updateNudge(session, (state) => ({ ...state, request: 1 })),
    )
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(sessionPath)).mode & 0o777).toBe(0o700)
  },
)

// File symlinks require Developer Mode/admin on Windows, so this runs on POSIX only.
test.skipIf(process.platform === "win32")(
  "readNudge and updateNudge reject a symlinked nudge file",
  async (): Promise<void> => {
    const directory: string = await temporary()
    const outside: string = await temporary()
    const store: TodoStore = await newStore()
    const session: SessionDirectory = sessionDirectory(directory, "ses_nudge_link")
    const sessionPath: string = join(directory, ".agents", "sessions", "ses_nudge_link")
    const path: string = join(sessionPath, "nudge.json")
    const outsidePath: string = join(outside, "outside.json")
    await mkdir(sessionPath, { recursive: true })
    await writeFile(outsidePath, `{"request": 9}`, "utf8")
    await symlink(outsidePath, path)
    const readError: TodoError | undefined = await failureOf(store.readNudge(session))
    expect(readError?._tag).toBe("TodoError")
    expect(readError?.message).toContain("must be a regular file")
    const updateError: TodoError | undefined = await failureOf(
      store.updateNudge(session, (state) => state),
    )
    expect(updateError?._tag).toBe("TodoError")
    expect(updateError?.message).toContain("must be a regular file")
    expect(JSON.parse(await readFile(outsidePath, "utf8"))).toEqual({ request: 9 })
    expect((await lstat(path)).isSymbolicLink()).toBe(true)
    expect(await readdir(sessionPath)).toEqual(["nudge.json"])
  },
)
