import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { Effect, Schema } from "effect"
// Bun hoists `mock.module` above every import, so this file must never import
// the real implementation through the mocked specifier: `realFs` comes from
// `node:fs`, which the mock registry leaves alone.
import { promises as realFs } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type TodoError, Todos } from "../src/model.ts"

// `src/store.ts` binds `rename` from `node:fs/promises` at import time, so the
// mock must be registered before the store is dynamically imported below. Only
// `rename` is replaced; every other export delegates to the real module. These
// tests live in their own file so the module mock cannot leak into the real-fs
// store tests; the mock is restored in `afterAll`.
let renameCalls: number = 0
let failuresLeft: number = 0

const busyError = (): NodeJS.ErrnoException =>
  Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" })

const countingRename = async (temporary: string, path: string): Promise<void> => {
  renameCalls += 1
  if (failuresLeft > 0) {
    failuresLeft -= 1
    throw busyError()
  }
  return realFs.rename(temporary, path)
}

mock.module("node:fs/promises", () => ({ ...realFs, rename: countingRename }))

const { makeTodoStoreWithLimit, SessionDirectory } = await import("../src/store.ts")

const directories: Set<string> = new Set()

const temporary = async (): Promise<string> => {
  const directory: string = await mkdtemp(join(tmpdir(), "opencode-rename-"))
  directories.add(directory)
  return directory
}

afterEach(async (): Promise<void> => {
  failuresLeft = 0
  renameCalls = 0
  for (const directory of directories) await rm(directory, { recursive: true, force: true })
  directories.clear()
})

afterAll((): void => {
  mock.restore()
})

const sessionDirectory = (
  directory: string,
  name: string,
): typeof SessionDirectory.Type => Schema.decodeUnknownSync(SessionDirectory)({ directory, name })

const validTodos = (content: string): Todos =>
  Schema.decodeUnknownSync(Todos)([{ content, status: "pending", priority: "high" }])

const failureOf = async (
  effect: Effect.Effect<unknown, TodoError>,
): Promise<TodoError | undefined> =>
  Effect.runPromise(
    Effect.flip(effect).pipe(
      Effect.catch((): Effect.Effect<undefined> => Effect.succeed(undefined)),
    ),
  )

test("transient rename failures are retried and the write succeeds", async (): Promise<void> => {
  const directory: string = await temporary()
  const store = await Effect.runPromise(makeTodoStoreWithLimit(1))
  const session = sessionDirectory(directory, "ses_retry_success")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_retry_success")
  const path: string = join(sessionPath, "todo.txt")
  const todos: Todos = validTodos("Retried")
  failuresLeft = 2
  renameCalls = 0
  await Effect.runPromise(store.write(session, todos))
  expect(renameCalls).toBe(3)
  expect(await readFile(path, "utf8")).toBe("(A) Retried\n")
  expect((await Effect.runPromise(store.read(session))).todos).toEqual(todos)
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})

test("a persistently failing rename exhausts all attempts and surfaces the original error", async (): Promise<void> => {
  const directory: string = await temporary()
  const store = await Effect.runPromise(makeTodoStoreWithLimit(1))
  const session = sessionDirectory(directory, "ses_retry_exhausted")
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_retry_exhausted")
  const path: string = join(sessionPath, "todo.txt")
  const before: Todos = validTodos("Before")
  await Effect.runPromise(store.write(session, before))
  expect(renameCalls).toBe(1)
  failuresLeft = Number.MAX_SAFE_INTEGER
  renameCalls = 0
  const error: TodoError | undefined = await failureOf(store.write(session, validTodos("After")))
  expect(error?._tag).toBe("TodoError")
  expect(error?.message).toContain("Cannot write")
  expect(error?.message).toContain("EBUSY")
  expect(renameCalls).toBe(10)
  expect(await readFile(path, "utf8")).toBe("(A) Before\n")
  expect(await readdir(sessionPath)).toEqual(["todo.txt"])
})
