import { DateTime, Effect, Schema, Semaphore } from "effect"
import { randomUUID } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  initialNudgeState,
  inProgressCount,
  NudgeState,
  SessionName,
  Snapshot,
  Todo,
  TodoError,
  Todos,
} from "./model.ts"
import { type Document, parse, render } from "./todotxt.ts"

export const SessionDirectory = Schema.Struct({
  directory: Schema.String.check(
    Schema.makeFilter((directory: string): boolean => isAbsolute(directory), {
      message: "The todo project directory must be absolute",
    }),
  ).pipe(Schema.brand("TodoProjectDirectory")),
  name: SessionName,
})
export type SessionDirectory = typeof SessionDirectory.Type

export interface WriteResult extends Snapshot {
  readonly previous: Todos
}

export interface TodoStore {
  readonly read: (session: SessionDirectory) => Effect.Effect<Snapshot, TodoError>
  readonly write: (
    session: SessionDirectory,
    todos: Todos,
    expected?: Todos,
  ) => Effect.Effect<WriteResult, TodoError>
  /** Reads the persisted nudge cadence; a missing file yields `initialNudgeState`. */
  readonly readNudge: (session: SessionDirectory) => Effect.Effect<NudgeState, TodoError>
  /**
   * Applies `update` to the persisted nudge cadence under the store lock.
   *
   * Read-modify-write is one acquisition, so concurrent hook and tool-handler
   * updates cannot interleave. An unchanged state is not rewritten.
   */
  readonly updateNudge: (
    session: SessionDirectory,
    update: (state: NudgeState) => NudgeState,
  ) => Effect.Effect<NudgeState, TodoError>
}

const sameTodos = (left: readonly Todo[], right: readonly Todo[]): boolean => {
  if (left.length !== right.length) return false
  const cursor: Iterator<Todo> = right[Symbol.iterator]()
  for (const todo of left) {
    const step: IteratorResult<Todo> = cursor.next()
    if (
      step.done
      || step.value.content !== todo.content
      || step.value.status !== todo.status
      || step.value.priority !== todo.priority
    ) {
      return false
    }
  }
  return true
}

// Must mirror the fields compared by `sameTodos`; keep both in sync.
const COMPARED_FIELDS = ["content", "status", "priority"] as const

const quote = (value: string): string => {
  const text: string = value.length > 80 ? `${value.slice(0, 80)}…` : value
  return JSON.stringify(text)
}

const firstDifference = (expected: readonly Todo[], stored: readonly Todo[]): string => {
  if (expected.length !== stored.length) {
    const storedCount: string = stored.length === 1 ? "item" : "items"
    return `The stored list has ${stored.length} ${storedCount}; you sent ${expected.length}.`
  }
  for (let index = 0; index < expected.length; index += 1) {
    const current: Todo | undefined = stored[index]
    const received: Todo | undefined = expected[index]
    if (current === undefined || received === undefined) break
    for (const field of COMPARED_FIELDS) {
      if (current[field] !== received[field]) {
        return `Item ${index + 1} \`${field}\` differs: stored ${quote(current[field])}, received ${
          quote(received[field])
        }.`
      }
    }
  }
  // Defensive bell: unreachable while COMPARED_FIELDS mirrors sameTodos.
  return "The items differ."
}

// Precedence: empty previous -> new-as-previous -> stale previous -> first difference.
const conflictMessage = (
  expected: readonly Todo[],
  stored: readonly Todo[],
  todos: readonly Todo[],
): string => {
  const base: string =
    "The stored todo list does not match the `previous` list you sent; nothing was written."
  const remedy: string =
    "Call todoread and pass its `todos` array unchanged as `previous`; do not retype, reorder, drop, or edit items."
  const untouched: string = "The todo file was not modified."
  if (expected.length === 0 && stored.length > 0) {
    const storedCount: string = stored.length === 1 ? "item" : "items"
    return `${base} You sent an empty \`previous\` list, but the stored list has ${stored.length} ${storedCount}. ${remedy} ${untouched}`
  }
  if (sameTodos(expected, todos)) {
    return `${base} Your \`previous\` equals the new \`todos\` list; \`previous\` must be the OLD list from your most recent \`todoread\` or \`todowrite\` result. ${remedy} ${untouched}`
  }
  if (sameTodos(todos, stored)) {
    return `${base} The new \`todos\` you sent are already stored, so your \`previous\` is stale — an earlier write may have succeeded. ${remedy} ${untouched}`
  }
  return `${base} ${firstDifference(expected, stored)} ${remedy} ${untouched}`
}

const io = <A>(message: string, run: () => Promise<A>): Effect.Effect<A, TodoError> =>
  Effect.tryPromise({
    try: run,
    catch: (error): TodoError => new TodoError({ message: `${message}: ${String(error)}` }),
  })

const missing = (error: unknown): boolean =>
  Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))(error)

const RENAME_ATTEMPTS = 10
const RENAME_RETRY_DELAY_MS = 10

const transientRename = Schema.is(
  Schema.Struct({ code: Schema.Literals(["EPERM", "EACCES", "EBUSY"]) }),
)

/**
 * Renames a temporary file over `path`, retrying briefly when Windows refuses
 * the replace because a reader still has the file open. The retry is bounded:
 * `RENAME_ATTEMPTS` attempts, `RENAME_RETRY_DELAY_MS` apart (up to 90 ms of
 * delay), then the original error surfaces. `EACCES` is included because
 * Windows maps `ERROR_ACCESS_DENIED` to `EPERM` or `EACCES`.
 */
const renameWithRetry = async (temporary: string, path: string): Promise<void> => {
  let lastError: unknown
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      if (!transientRename(error)) throw error
      lastError = error
      if (attempt < RENAME_ATTEMPTS - 1) await delay(RENAME_RETRY_DELAY_MS)
    }
  }
  throw lastError ?? new Error(`Cannot replace ${path}: rename was never attempted`)
}

const pathFor = (session: SessionDirectory): string =>
  join(session.directory, ".agents", "sessions", session.name, "todo.txt")

const nudgePathFor = (session: SessionDirectory): string =>
  join(session.directory, ".agents", "sessions", session.name, "nudge.json")

const sameNudge = (left: NudgeState, right: NudgeState): boolean =>
  left.request === right.request
  && left.frame === right.frame
  && left.readAt === right.readAt
  && left.fireAt === right.fireAt
  && left.emitted === right.emitted

const requireDirectory = async (directory: string): Promise<void> => {
  const info: Stats = await lstat(directory)
  if (!info.isDirectory()) {
    throw new Error(`${directory} must be a real directory`)
  }
}

interface LoadedDocument extends Document {
  readonly exists: boolean
}

const load = Effect.fnUntraced(
  function*(path: string): Effect.fn.Return<LoadedDocument, TodoError> {
    const file: { readonly text: string; readonly exists: boolean } = yield* io(
      `Cannot read ${path}`,
      async (): Promise<{ readonly text: string; readonly exists: boolean }> => {
        try {
          const info: Stats = await lstat(path)
          if (!info.isFile()) {
            throw new Error("todo.txt must be a regular file")
          }
          return { text: await readFile(path, "utf8"), exists: true }
        } catch (error) {
          if (missing(error)) return { text: "", exists: false }
          throw error
        }
      },
    )
    const document: Document = yield* parse(file.text)
    return { ...document, exists: file.exists }
  },
)

/**
 * Loads the persisted nudge cadence.
 *
 * A missing file is normal (`initialNudgeState`); malformed content is an
 * error so the caller can log and skip the reminder instead of silently
 * resetting a cadence the user may be relying on. Never creates the file.
 */
const loadNudge = Effect.fnUntraced(
  function*(path: string): Effect.fn.Return<NudgeState, TodoError> {
    const text: string | undefined = yield* io(
      `Cannot read ${path}`,
      async (): Promise<string | undefined> => {
        try {
          const info: Stats = await lstat(path)
          if (!info.isFile()) {
            throw new Error("nudge.json must be a regular file")
          }
          return await readFile(path, "utf8")
        } catch (error) {
          if (missing(error)) return undefined
          throw error
        }
      },
    )
    if (text === undefined) return initialNudgeState
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NudgeState))(text).pipe(
      Effect.mapError(
        (error): TodoError =>
          new TodoError({
            message: `Invalid nudge state in ${path}: ${error.message}; `
              + `delete ${path} to reset the reminder cadence`,
          }),
      ),
    )
  },
)

const checkDirectory = Effect.fnUntraced(function*(
  session: SessionDirectory,
): Effect.fn.Return<void, TodoError> {
  yield* io("Cannot access session directory", async (): Promise<void> => {
    let directory: string = await realpath(session.directory)
    for (const segment of [".agents", "sessions", session.name]) {
      directory = join(directory, segment)
      try {
        await requireDirectory(directory)
      } catch (error) {
        if (missing(error)) return
        throw error
      }
    }
  })
})

const ensureDirectory = Effect.fnUntraced(function*(
  session: SessionDirectory,
): Effect.fn.Return<void, TodoError> {
  yield* io("Cannot prepare session directory", async (): Promise<void> => {
    let directory: string = await realpath(session.directory)
    for (const segment of [".agents", "sessions", session.name]) {
      directory = join(directory, segment)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await requireDirectory(directory)
    }
  })
})

/**
 * Creates a store that enforces `maxInProgress` on every write.
 *
 * `maxInProgress` must be a non-negative safe integer. A limit of `0` disables
 * the check. Reads never enforce the limit, so lowering it cannot strand an
 * existing list. One lock per store instance serializes that instance's reads
 * and writes, including the nudge cadence in `nudge.json`: replacing a file
 * that an in-process reader still has open fails on Windows. Separate
 * instances (or processes) over the same directory are not serialized, so
 * `expected` is only checked against the list this write loaded; if a
 * competing instance has already replaced the file, the stale list still
 * conflicts, but true concurrent interleaving can let both writes pass and the
 * last rename wins. A reader in another instance can also make the rename fail
 * once `renameWithRetry` exhausts its budget, surfacing that error. The
 * semaphore is not reentrant, so `write`/`updateNudge` must use the internal
 * `load`/`loadNudge` and never `read`/`readNudge`.
 */
export const makeTodoStoreWithLimit = (maxInProgress: number): Effect.Effect<TodoStore> =>
  Effect.gen(function*(): Effect.fn.Return<TodoStore> {
    const lock: Semaphore.Semaphore = yield* Semaphore.make(1)
    const read: TodoStore["read"] = (
      session: SessionDirectory,
    ): Effect.Effect<Snapshot, TodoError> =>
      lock.withPermit(
        Effect.gen(function*(): Effect.fn.Return<Snapshot, TodoError> {
          const path: string = pathFor(session)
          yield* checkDirectory(session)
          const document: Document = yield* load(path)
          return { path, todos: document.todos }
        }),
      )
    const write: TodoStore["write"] = (
      session,
      todos,
      expected,
    ): Effect.Effect<WriteResult, TodoError> =>
      lock.withPermit(
        Effect.uninterruptible(
          Effect.gen(function*(): Effect.fn.Return<WriteResult, TodoError> {
            const path: string = pathFor(session)
            yield* ensureDirectory(session)
            const previous: LoadedDocument = yield* load(path)
            if (expected !== undefined && !sameTodos(expected, previous.todos)) {
              // Value equality is all that can be checked: an identical retype
              // passes. A differing same-length list is reported by its first
              // differing item so a stale or edited copy is recoverable.
              return yield* new TodoError({
                message: conflictMessage(expected, previous.todos, todos),
              })
            }
            if (previous.exists && sameTodos(todos, previous.todos)) {
              return { path, todos, previous: previous.todos }
            }
            const active: number = inProgressCount(todos)
            if (maxInProgress !== 0 && active > maxInProgress) {
              const noun: string = maxInProgress === 1 ? "todo" : "todos"
              const message: string =
                `At most ${maxInProgress} ${noun} may be in_progress (got ${active}).`
              return yield* new TodoError({ message })
            }
            const temporary: string = `${path}.${randomUUID()}.tmp`
            const today: string = DateTime.formatIsoDateUtc(yield* DateTime.now)
            yield* io(`Cannot write ${path}`, async (): Promise<void> => {
              try {
                await writeFile(temporary, render(todos, previous.records, today), {
                  encoding: "utf8",
                  mode: 0o600,
                  flag: "wx",
                })
                await renameWithRetry(temporary, path)
              } catch (error) {
                await rm(temporary, { force: true })
                throw error
              }
            })
            return { path, todos, previous: previous.todos }
          }),
        ),
      )
    const readNudge: TodoStore["readNudge"] = (
      session: SessionDirectory,
    ): Effect.Effect<NudgeState, TodoError> =>
      lock.withPermit(
        Effect.gen(function*(): Effect.fn.Return<NudgeState, TodoError> {
          yield* checkDirectory(session)
          return yield* loadNudge(nudgePathFor(session))
        }),
      )
    const updateNudge: TodoStore["updateNudge"] = (
      session: SessionDirectory,
      update: (state: NudgeState) => NudgeState,
    ): Effect.Effect<NudgeState, TodoError> =>
      lock.withPermit(
        Effect.uninterruptible(
          Effect.gen(function*(): Effect.fn.Return<NudgeState, TodoError> {
            const path: string = nudgePathFor(session)
            yield* ensureDirectory(session)
            const previous: NudgeState = yield* loadNudge(path)
            const next: NudgeState = update(previous)
            if (sameNudge(previous, next)) return next
            const temporary: string = `${path}.${randomUUID()}.tmp`
            yield* io(`Cannot write ${path}`, async (): Promise<void> => {
              try {
                await writeFile(temporary, JSON.stringify(next), {
                  encoding: "utf8",
                  mode: 0o600,
                  flag: "wx",
                })
                await renameWithRetry(temporary, path)
              } catch (error) {
                await rm(temporary, { force: true })
                throw error
              }
            })
            return next
          }),
        ),
      )
    return { read, write, readNudge, updateNudge }
  })

/** Default store: at most one todo may be `in_progress`. */
export const makeTodoStore: Effect.Effect<TodoStore> = makeTodoStoreWithLimit(1)
