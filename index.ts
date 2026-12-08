import { Plugin } from "@opencode/plugin/effect"
import type { Registration } from "@opencode/plugin/effect/registration"
import type { RpcHandlers } from "@opencode/plugin/effect/rpc"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/schema/agent"
import { Permission } from "@opencode/schema/permission"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema, type Scope } from "effect"
import { resolve } from "node:path"
import { TodoRpc } from "./rpc.ts"
import { defaultNudge, loadConfig, type NudgeConfig, type TodoConfig } from "./src/config.ts"
import { diffTodos } from "./src/diff.ts"
import {
  todoInstructions,
  todoLifecycleInstructions,
  TodoNamespaceDescription,
  TodoReadAliasDescription,
  TodoReadInstructions,
  TodoWriteAliasDescription,
  TodoWriteInstructions,
} from "./src/instructions.ts"
import { NudgeState, Snapshot, TodoError, Todos } from "./src/model.ts"
import {
  advanceNudgeRequest,
  deliverNudge,
  nudgeDue,
  nudgeMessageId,
  todoNudgeText,
} from "./src/nudge.ts"
import {
  makeTodoStoreWithLimit,
  SessionDirectory,
  type TodoStore,
  type WriteResult,
} from "./src/store.ts"
import { summarizeTodos } from "./src/summary.ts"

// The `previous` contract is deliberately restated at every model-facing
// point: this parameter schema, `TodoWriteInstructions`/`TodoReadInstructions`,
// the `todo.*` alias and namespace descriptions, and the `src/store.ts`
// conflict message. Keep them in one voice when editing any of them.
// The wrapper branch accepts the whole `todoread` result (`{ path, todos }`)
// as well as a bare `{ todos }`; `executeWrite` normalizes both to `Todos`.
const Previous = Schema.Union([Todos, Schema.Struct({ todos: Todos })])
const isTodoList = (previous: typeof Previous.Type): previous is Todos => Array.isArray(previous)
const WriteInput = Schema.Struct({
  previous: Previous.annotate({
    description:
      "Required. The OLD todo list from your most recent `todoread` or `todowrite` result: pass its `todos` array unchanged — same items, same order, same statuses, same priorities. The whole `{ path, todos }` result is also accepted. Never pass the new `todos` list, a summary, or a re-typed copy. Pass [] only when you have read the list and it is empty; a new session's list is empty.",
  }),
  todos: Todos.annotate({
    description:
      "The complete NEW list: every task to keep plus your changes. Not a delta. Each item is { content, status, priority }.",
  }),
})
const ReadInput = Schema.Struct({})

const toolError = (error: TodoError): Tool.Error => new Tool.Error({ message: error.message })

export interface TodoPluginContext {
  readonly location: Pick<Plugin.Context["location"], "directory">
  readonly tool: Pick<Plugin.Context["tool"], "transform">
  readonly rpc: Pick<Plugin.Context["rpc"], "register">
  readonly session: Pick<Plugin.Context["session"], "get"> & {
    readonly hook: (
      name: "context",
      callback: (event: SessionContext) => Effect.Effect<void>,
    ) => Effect.Effect<Registration, never, Scope.Scope>
  }
  readonly agent: Pick<Plugin.Context["agent"], "get">
}

const matches = (value: string, pattern: string): boolean => {
  const normalized: string = value.replaceAll("\\", "/")
  let expression: string = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (expression.endsWith(" .*")) expression = `${expression.slice(0, -3)}( .*)?`
  return new RegExp(`^${expression}$`, process.platform === "win32" ? "si" : "s").test(normalized)
}

const allowed = (action: string, resource: string, rules: readonly Permission.Rule[]): boolean =>
  rules.findLast(
    (rule): boolean => matches(action, rule.action) && matches(resource, rule.resource),
  )?.effect === "allow"

/**
 * Registers the todo tools, RPC, and context hook with an already resolved
 * configuration.
 *
 * `register` is the packaged entry point and loads `todo.config.json` first.
 * This entry point exists so tests and other embedders can register with an
 * explicit configuration; the caller is responsible for supplying a valid one
 * (`loadConfig` performs that sanitization on the packaged path).
 * `maxInProgress` must be a non-negative safe integer, where `0` means
 * unlimited. `nudge` is optional: when omitted or partially supplied, missing
 * fields fall back to `defaultNudge` (`enabled: true`, `force: "soft"`,
 * `interval: 5`). Unlike `maxInProgress`, a supplied `nudge` is not validated.
 */
export const registerWithConfig = (
  ctx: TodoPluginContext,
  config: TodoConfig,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function*(): Effect.fn.Return<void, unknown, Scope.Scope> {
    const store: TodoStore = yield* makeTodoStoreWithLimit(config.maxInProgress)
    const lifecycle: string = todoLifecycleInstructions(config.maxInProgress)
    const instructions: string = todoInstructions(config.codeMode)
    const nudge: NudgeConfig = { ...defaultNudge, ...config.nudge }
    const getSession = Effect.fnUntraced(function*(
      sessionID: Session.ID,
    ): Effect.fn.Return<Session.Info, TodoError> {
      const session: Session.Info = yield* ctx.session
        .get({ sessionID })
        .pipe(
          Effect.mapError(
            (error): TodoError =>
              new TodoError({ message: `Cannot find session: ${String(error)}` }),
          ),
        )
      if (resolve(session.location.directory) !== resolve(ctx.location.directory)) {
        return yield* new TodoError({
          message: "The todo session belongs to another project location",
        })
      }
      return session
    })

    const requireRoot = (session: Session.Info): Effect.Effect<Session.Info, Tool.Error> =>
      session.parentID === undefined
        ? Effect.succeed(session)
        : Effect.fail(
          new Tool.Error({
            message:
              "TODO tools are only available in root sessions. Subagent sessions cannot read or update the session's TODO list.",
          }),
        )

    const gateTodos = Effect.fnUntraced(function*(
      session: Session.Info,
      agentID: Agent.ID,
    ): Effect.fn.Return<void, Tool.Error> {
      const agent: Agent.Info = (yield* ctx.agent
        .get({ agentID })
        .pipe(
          Effect.mapError(
            (error): Tool.Error =>
              new Tool.Error({ message: `Cannot resolve todo permissions: ${String(error)}` }),
          ),
        )).data
      const rules: readonly Permission.Rule[] = [
        ...agent.permissions,
        ...(session.permissions ?? []),
      ]
      const resource: string = `.agents/sessions/${session.id}/todo.txt`
      // Reads and writes share the todowrite action and resource on purpose:
      // V2's options.permission is declarative only, so the executor is the real
      // gate and a configuration that allows writes must keep allowing reads.
      if (!allowed("todowrite", resource, rules)) {
        return yield* new Tool.Error({
          message:
            "todowrite requires an allow permission. OpenCode V2 does not expose custom-tool approval prompts; deny and ask are rejected.",
        })
      }
    })

    const directoryFor = (session: Session.Info): Effect.Effect<SessionDirectory, TodoError> =>
      Schema.decodeUnknownEffect(SessionDirectory)({
        directory: session.location.directory,
        name: session.id,
      }).pipe(Effect.mapError((error): TodoError => new TodoError({ message: error.message })))

    const skipNudge = (sessionID: Session.ID, error: TodoError): Effect.Effect<undefined> =>
      Effect.logWarning(`Todo reminder skipped for ${sessionID}: ${error.message}`).pipe(
        Effect.as(undefined),
      )

    /**
     * Injects the reminder when the current request is due.
     *
     * The installed host exposes separate hooks for compaction, title, and
     * generate; this hook's event is the primary `SessionContext` and carries no
     * `kind` discriminator. The `todowrite` gate is what keeps a reminder out of
     * any auxiliary request. Cadence is persisted in the session's `nudge.json`,
     * never derived from the message array: the compress plugin filters retired
     * messages out of that array, and counting them would re-time reminders. A
     * path or read failure is logged and skipped; the model request must never
     * fail because of a nudge.
     */
    const deliverTodoNudge = Effect.fnUntraced(function*(
      event: SessionContext,
      session: Session.Info,
    ): Effect.fn.Return<void> {
      if (!nudge.enabled || nudge.interval <= 0) return
      const target: SessionDirectory | undefined = yield* directoryFor(session).pipe(
        Effect.catch((error): Effect.Effect<undefined> => skipNudge(event.sessionID, error)),
      )
      if (target === undefined) return
      const state: NudgeState | undefined = yield* store.updateNudge(
        target,
        (current) => advanceNudgeRequest(current, event.messages),
      ).pipe(Effect.catch((error): Effect.Effect<undefined> => skipNudge(event.sessionID, error)))
      if (state === undefined) return
      if (!nudgeDue(state, nudge.interval)) return
      // A due request that was already served is retried without recording a
      // new emission: reuse the recorded emission id so a host that re-created
      // the request array still receives the reminder exactly once per request.
      const emission: number = state.fireAt === state.request ? state.emitted : state.emitted + 1
      const snapshot: Snapshot | undefined = yield* store.read(target).pipe(
        Effect.catch((error): Effect.Effect<undefined> => skipNudge(event.sessionID, error)),
      )
      if (snapshot === undefined) return
      const id: string = nudgeMessageId(event.sessionID, state.request, emission)
      if (!deliverNudge(event.messages, todoNudgeText(snapshot.todos), id)) return
      if (state.fireAt === state.request) return
      yield* store.updateNudge(target, (current) => {
        if (current.request !== state.request) return current
        return { ...current, fireAt: state.request, emitted: emission }
      }).pipe(
        Effect.catch((error): Effect.Effect<void> =>
          Effect.logWarning(`Todo reminder not recorded for ${event.sessionID}: ${error.message}`)
        ),
      )
    })

    const read = Effect.fnUntraced(function*(
      sessionID: Session.ID,
    ): Effect.fn.Return<Snapshot, TodoError> {
      return yield* store.read(yield* directoryFor(yield* getSession(sessionID)))
    })

    yield* ctx.session.hook(
      "context",
      (event): Effect.Effect<void> =>
        Effect.gen(function*(): Effect.fn.Return<void> {
          const hasWrite: boolean = Object.hasOwn(event.tools, "todowrite")
          const hasRead: boolean = Object.hasOwn(event.tools, "todoread")
          if (!hasWrite && !hasRead) return
          const session: Session.Info | undefined = yield* getSession(event.sessionID).pipe(
            Effect.match({
              onSuccess: (info): Session.Info => info,
              onFailure: (): undefined => undefined,
            }),
          )
          if (session === undefined || session.parentID !== undefined) {
            delete event.tools.todowrite
            delete event.tools.todoread
            return
          }
          if (hasWrite && hasRead) {
            const present: boolean = event.system.some(
              (part): boolean => part.type === "text" && part.text === instructions,
            )
            if (!present) event.system.push({ type: "text", text: instructions })
          }
          if (hasWrite) yield* deliverTodoNudge(event, session)
        }),
    )

    const rpcHandlers: RpcHandlers<typeof TodoRpc> = {
      read: (input, context): ReturnType<RpcHandlers<typeof TodoRpc>["read"]> =>
        read(input.sessionID).pipe(
          Effect.mapError(
            (error): ReturnType<typeof context.error<"storage">> =>
              context.error("storage", error.message, { message: error.message }),
          ),
        ),
    }
    const rpc = yield* ctx.rpc.register(TodoRpc, rpcHandlers)

    const executeWrite: Tool.Info<typeof WriteInput, typeof Snapshot>["execute"] = Effect.fn(
      "todo.write",
    )(function*(input, context): Effect.fn.Return<Tool.Result<typeof Snapshot>, Tool.Error> {
      const session: Session.Info = yield* getSession(context.sessionID).pipe(
        Effect.mapError(toolError),
        Effect.flatMap(requireRoot),
      )
      yield* gateTodos(session, context.agent)
      const target: SessionDirectory = yield* directoryFor(session).pipe(
        Effect.mapError(toolError),
      )
      const expected: Todos = isTodoList(input.previous) ? input.previous : input.previous.todos
      const saved: WriteResult = yield* store.write(target, input.todos, expected).pipe(
        Effect.mapError(toolError),
      )
      const diff: string = diffTodos(saved.previous, saved.todos)
      yield* rpc.events
        .emit("updated", {
          sessionID: context.sessionID,
          diff,
          summary: summarizeTodos(saved.previous, saved.todos),
        })
        .pipe(
          Effect.catch(
            (error): Effect.Effect<void> =>
              Effect.logWarning("Todo saved, but notification failed", error),
          ),
        )
      const snapshot: Snapshot = { path: saved.path, todos: saved.todos }
      const message: string = diff === "" ? "Todo list unchanged." : `Todo list updated:\n${diff}`
      const next: string = JSON.stringify(saved.todos)
      const content: string =
        `${message}\n\nNext \`previous\` (the new \`todos\` array, unchanged):\n${next}`
      return {
        output: snapshot,
        content,
        metadata: { todos: saved.todos, path: saved.path },
      }
    })

    const executeRead: Tool.Info<typeof ReadInput, typeof Snapshot>["execute"] = (
      _input,
      context,
    ): Effect.Effect<Tool.Result<typeof Snapshot>, Tool.Error> =>
      Effect.gen(function*(): Effect.fn.Return<Tool.Result<typeof Snapshot>, Tool.Error> {
        const session: Session.Info = yield* getSession(context.sessionID).pipe(
          Effect.mapError(toolError),
          Effect.flatMap(requireRoot),
        )
        yield* gateTodos(session, context.agent)
        const target: SessionDirectory = yield* directoryFor(session).pipe(
          Effect.mapError(toolError),
        )
        if (nudge.enabled) {
          // A todo read resets the reminder phase. Record the request number
          // from the persisted cadence; a marker failure must not fail the read.
          yield* store.updateNudge(target, (state) => ({ ...state, readAt: state.request })).pipe(
            Effect.catch((error): Effect.Effect<void> =>
              Effect.logWarning(
                `Todo read marker not saved for ${session.id}: ${error.message}`,
              )
            ),
          )
        }
        return yield* store.read(target).pipe(
          Effect.map(
            (snapshot): Tool.Result<typeof Snapshot> => ({
              output: snapshot,
              content: JSON.stringify(snapshot.todos),
            }),
          ),
          Effect.mapError(toolError),
        )
      })

    yield* ctx.tool.transform((editor): void => {
      if (config.codeMode) {
        editor.namespace({ name: "todo", description: TodoNamespaceDescription })
      }
      editor.add({
        name: "todowrite",
        description: `${TodoWriteInstructions}\n\n${lifecycle}`,
        input: WriteInput,
        output: Snapshot,
        options: { codemode: false, permission: "todowrite" },
        execute: executeWrite,
      })
      editor.add({
        name: "todoread",
        description: TodoReadInstructions,
        input: ReadInput,
        output: Snapshot,
        options: { codemode: false, permission: "todowrite" },
        execute: executeRead,
      })
      if (config.codeMode) {
        editor.add({
          name: "write",
          description: TodoWriteAliasDescription,
          input: WriteInput,
          output: Snapshot,
          options: { namespace: "todo", codemode: true, pinned: true, permission: "todowrite" },
          execute: executeWrite,
        })
        editor.add({
          name: "read",
          description: TodoReadAliasDescription,
          input: ReadInput,
          output: Snapshot,
          options: { namespace: "todo", codemode: true, pinned: true, permission: "todowrite" },
          execute: executeRead,
        })
      }
    })
  }).pipe(Effect.orDie)

/**
 * Registers the todo plugin, loading `todo.config.json` from the package root.
 *
 * A missing or malformed configuration falls back to the defaults in
 * `src/config.ts`. Use `registerWithConfig` to register with an explicit
 * configuration.
 */
export const register = (ctx: TodoPluginContext): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function*(): Effect.fn.Return<void, never, Scope.Scope> {
    const config: TodoConfig = yield* loadConfig
    yield* registerWithConfig(ctx, config)
  })

export default Plugin.define({ id: "session-todo", effect: register })
