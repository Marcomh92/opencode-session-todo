import type { Registration } from "@opencode/plugin/effect/registration"
import type { RpcHandlers, RpcRegistration } from "@opencode/plugin/effect/rpc"
import type { SessionContext } from "@opencode/plugin/effect/session"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Permission } from "@opencode/schema/permission"
import { Rpc } from "@opencode/schema/rpc"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect, Result, Schema, type Scope, type Types } from "effect"
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { register, registerWithConfig, type TodoPluginContext } from "../index.ts"
import { parseConfigText, type TodoConfig } from "../src/config.ts"
import { todoInstructions, todoLifecycleInstructions } from "../src/instructions.ts"
import { Snapshot, Todos } from "../src/model.ts"

const directories: Set<string> = new Set()

const temporary = async (): Promise<string> => {
  const directory: string = await mkdtemp(join(tmpdir(), "opencode-todo-plugin-"))
  directories.add(directory)
  return directory
}

afterEach(async (): Promise<void> => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true })
  directories.clear()
})

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

const rule = (action: string, resource: string, effect: Permission.Effect): Permission.Rule => ({
  action,
  resource,
  effect,
})

const sessionInfo = (
  directory: string,
  permissions: readonly Permission.Rule[] = [],
  id: string = "ses_tools",
): Session.Info =>
  Schema.decodeUnknownSync(Session.Info)({
    id,
    projectID: "proj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    location: { directory },
    permissions,
  })

const agentInfo = (permissions: readonly Permission.Rule[]): Agent.Info => ({
  ...Agent.Info.default(Agent.ID.make("test")),
  permissions,
})

const toolContext = (sessionID: Session.ID, agentID: Agent.ID): Tool.Context => ({
  sessionID,
  agent: agentID,
  messageID: Schema.decodeUnknownSync(SessionMessage.ID)("msg_tools"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_tools"),
  progress: (): Effect.Effect<void> => Effect.void,
})

interface HostOptions {
  readonly directory: string
  readonly sessions: ReadonlyMap<string, Session.Info>
  readonly agents: ReadonlyMap<string, Agent.Info>
}

type ContextHook = (event: SessionContext) => Effect.Effect<void, never>

interface TodoHost {
  readonly context: TodoPluginContext
  readonly tools: ReadonlyMap<string, Tool.Info>
  readonly namespaces: ReadonlyArray<Tool.Namespace>
  readonly events: ReadonlyArray<ReadonlyArray<unknown>>
  readonly dispatchContext: ContextHook
  readonly activeContextHooks: () => number
  readonly rpcHandlers: () => unknown
}

const effectiveToolName = (tool: Tool.Info): string => {
  const name: string = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_")
  return tool.options?.namespace === undefined
    ? name
    : `${tool.options.namespace.replaceAll(".", "_")}_${name}`
}

const makeHost = (options: HostOptions): TodoHost => {
  const tools: Map<string, Tool.Info> = new Map()
  const namespaces: Tool.Namespace[] = []
  const events: unknown[][] = []
  const contextHooks: Array<ContextHook> = []
  let capturedRpcHandlers: unknown
  const editor: ToolEditor = {
    list: (): readonly (Tool.Info & { readonly id: string })[] =>
      [...tools.entries()].map(([id, tool]): Tool.Info & { readonly id: string } => ({
        ...tool,
        id,
      })),
    get: (id: string): (Tool.Info & { readonly id: string }) | undefined => {
      const tool: Tool.Info | undefined = tools.get(id)
      return tool === undefined ? undefined : { ...tool, id }
    },
    namespace: (value): void => {
      namespaces.push(value)
    },
    add: (tool): void => {
      tools.set(effectiveToolName(tool), tool)
    },
    update: (id, update): void => {
      const tool: Tool.Info | undefined = tools.get(id)
      if (tool === undefined) return
      const mutable: Types.Mutable<Tool.Info> = { ...tool }
      update(mutable)
      tools.set(id, mutable)
    },
    remove: (id: string): void => {
      tools.delete(id)
    },
  }
  const context: TodoPluginContext = {
    location: { directory: AbsolutePath.make(options.directory) },
    tool: {
      transform: (callback: (editor: ToolEditor) => void) => {
        callback(editor)
        return Effect.succeed({ dispose: Effect.void })
      },
    },
    rpc: {
      register: <const D extends Rpc.Definition>(
        definition: D,
        handlers: RpcHandlers<NoInfer<D>>,
      ): Effect.Effect<RpcRegistration<D>, unknown, Scope.Scope> => {
        void definition
        capturedRpcHandlers = handlers
        return Effect.succeed({
          dispose: Effect.void,
          events: {
            emit: (...args: Rpc.EventInput<D>): Effect.Effect<void, unknown> => {
              events.push(args)
              return Effect.void
            },
          },
        })
      },
    },
    session: {
      get: (input: { readonly sessionID: Session.ID }): Effect.Effect<Session.Info, unknown> => {
        const session: Session.Info | undefined = options.sessions.get(input.sessionID)
        return session === undefined
          ? Effect.fail(new Error(`Unknown session: ${input.sessionID}`))
          : Effect.succeed(session)
      },
      hook: (name, callback): Effect.Effect<Registration, never, Scope.Scope> => {
        void name
        return Effect.acquireRelease(
          Effect.sync((): void => {
            contextHooks.push(callback)
          }),
          (): Effect.Effect<void> =>
            Effect.sync((): void => {
              const index: number = contextHooks.indexOf(callback)
              if (index !== -1) contextHooks.splice(index, 1)
            }),
        ).pipe(Effect.map((): Registration => ({ dispose: Effect.void })))
      },
    },
    agent: {
      get: (input: { readonly agentID: Agent.ID }) => {
        const agent: Agent.Info | undefined = options.agents.get(input.agentID)
        return agent === undefined
          ? Effect.fail(new Error(`Unknown agent: ${input.agentID}`))
          : Effect.succeed({
            location: { directory: AbsolutePath.make(options.directory) },
            data: agent,
          })
      },
    },
  }
  const dispatchContext = (event: SessionContext): Effect.Effect<void, never> =>
    Effect.gen(function*(): Effect.fn.Return<void, never> {
      for (const callback of [...contextHooks]) yield* callback(event)
    })

  const activeContextHooks = (): number => contextHooks.length

  const rpcHandlers = (): unknown => capturedRpcHandlers

  return { context, tools, namespaces, events, dispatchContext, activeContextHooks, rpcHandlers }
}

type ToolOutcome = Result.Result<Tool.Result, unknown>

interface FourToolOutcomes {
  readonly nativeWrite: ToolOutcome
  readonly aliasWrite: ToolOutcome
  readonly nativeRead: ToolOutcome
  readonly aliasRead: ToolOutcome
}

const decodeInput = <A>(
  schema: Tool.ValueSchema<A>,
  input: unknown,
): Effect.Effect<A, Schema.SchemaError> =>
  Schema.isSchema(schema)
    ? Schema.decodeUnknownEffect(schema)(input)
    : Effect.die(new Error("Tool input is not an Effect schema"))

const callTool = (
  host: TodoHost,
  name: string,
  input: unknown,
  context: Tool.Context,
): Effect.Effect<ToolOutcome> =>
  Effect.result(
    Effect.gen(function*(): Effect.fn.Return<Tool.Result, Schema.SchemaError | Tool.Error> {
      const tool: Tool.Info | undefined = host.tools.get(name)
      if (tool === undefined) {
        return yield* Effect.die(new Error(`Tool not registered: ${name}`))
      }
      const decoded: unknown = yield* decodeInput(tool.input, input)
      return yield* tool.execute(decoded, context)
    }),
  )

const runPlugin = async <A>(host: TodoHost, program: Effect.Effect<A, never, never>): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*(): Effect.fn.Return<A, never, Scope.Scope> {
        yield* register(host.context)
        return yield* program
      }),
    ),
  )

const pinnedConfig: TodoConfig = {
  codeMode: true,
  maxInProgress: 1,
  nudge: { enabled: false, force: "soft", interval: 5 },
}

const runPluginWithConfig = async <A>(
  host: TodoHost,
  config: TodoConfig,
  program: Effect.Effect<A, never, never>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*(): Effect.fn.Return<A, never, Scope.Scope> {
        yield* registerWithConfig(host.context, config)
        return yield* program
      }),
    ),
  )

const baseAllow: Permission.Rule = rule("*", "*", "allow")

const gateMessage: string =
  "todowrite requires an allow permission. OpenCode V2 does not expose custom-tool approval prompts; deny and ask are rejected."

const requireTool = (host: TodoHost, name: string): Tool.Info => {
  const tool: Tool.Info | undefined = host.tools.get(name)
  if (tool === undefined) throw new Error(`Tool not registered: ${name}`)
  return tool
}

const expectSuccess = (outcome: ToolOutcome): Tool.Result => {
  if (Result.isFailure(outcome)) {
    throw new Error(`Expected a successful tool call, got: ${String(outcome.failure)}`)
  }
  return outcome.success
}

const expectToolError = (outcome: ToolOutcome): Tool.Error => {
  if (Result.isSuccess(outcome)) throw new Error("Expected a failing tool call")
  const failure: unknown = outcome.failure
  if (!(failure instanceof Tool.Error)) {
    throw new Error(`Expected Tool.Error, got: ${String(failure)}`)
  }
  return failure
}

const expectSchemaError = (outcome: ToolOutcome): void => {
  if (Result.isSuccess(outcome)) throw new Error("Expected a failing tool call")
  const failure: unknown = outcome.failure
  if (!Schema.isSchemaError(failure)) {
    throw new Error(`Expected SchemaError, got: ${String(failure)}`)
  }
}

type SystemPart = SessionContext["system"][number]

const sessionContext = (
  system: Array<SystemPart>,
  tools: SessionContext["tools"],
  messages: SessionContext["messages"] = [],
  options: SessionContext["options"] = {},
): SessionContext => ({
  sessionID: Session.ID.make("ses_hook"),
  agent: Agent.ID.make("test"),
  model: Schema.decodeUnknownSync(Model.Ref)({ id: "test", providerID: "test" }),
  system,
  messages,
  options,
  tools,
})

const toolEntry = (description: string): SessionContext["tools"][string] => ({
  description,
  input: {},
})

const bothTodoTools = (): SessionContext["tools"] => ({
  todowrite: toolEntry("writes the todo list"),
  todoread: toolEntry("reads the todo list"),
})

const occurrences = (parts: ReadonlyArray<SystemPart>, text: string): number =>
  parts.map((part): string => part.text).join("\n").split(text).length - 1

const rulePreserveTasks: string =
  "You MUST preserve existing tasks, order, statuses, and priorities unless actual progress or the user's instructions require a change."
const ruleInProgressBeforeStart: string = "You MUST mark a task in_progress before starting it."
const ruleCompletedAfterVerification: string =
  "You MUST mark a task completed immediately after finishing its work and required verification."
const ruleNoPrematureComplete: string =
  "You MUST NOT mark blocked, failed, skipped, unfinished, or unverified work completed."
const ruleNoBatchTransitions: string =
  "You MUST NOT batch status updates until the end of the conversation"
const ruleReconcileBeforeFinal: string =
  "Before your final response, you MUST reconcile the list with what was actually done"

const contractRules: ReadonlyArray<string> = [
  rulePreserveTasks,
  ruleInProgressBeforeStart,
  ruleCompletedAfterVerification,
  ruleNoPrematureComplete,
  ruleNoBatchTransitions,
  ruleReconcileBeforeFinal,
]

const snapshotOf = (result: Tool.Result): Snapshot =>
  Schema.decodeUnknownSync(Snapshot)(result.output)

const textOf = (result: Tool.Result): string => {
  const content: string | ReadonlyArray<Tool.Content> | undefined = result.content
  if (typeof content !== "string") throw new Error("Expected text tool result content")
  return content
}

const todosOf = (result: Tool.Result): Todos =>
  Schema.decodeUnknownSync(Todos)(JSON.parse(textOf(result)))

const writeOutcome = (
  host: TodoHost,
  session: Session.Info,
  agent: Agent.Info,
  previous: unknown,
  todos: unknown,
): Effect.Effect<ToolOutcome> =>
  Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
    return yield* callTool(
      host,
      "todowrite",
      { previous, todos },
      toolContext(session.id, agent.id),
    )
  })

const sessionHost = (directory: string, session: Session.Info, agent: Agent.Info): TodoHost =>
  makeHost({
    directory,
    sessions: new Map([[session.id, session]]),
    agents: new Map([[agent.id, agent]]),
  })

test("register installs native todo tools plus codemode aliases under the todo namespace", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map<string, Agent.Info>(),
  })
  await runPluginWithConfig(host, pinnedConfig, Effect.void)
  expect([...host.tools.keys()]).toEqual([
    "todowrite",
    "todoread",
    "todo_write",
    "todo_read",
  ])
  const todowrite: Tool.Info = requireTool(host, "todowrite")
  const todoread: Tool.Info = requireTool(host, "todoread")
  expect(todowrite.options).toEqual({ codemode: false, permission: "todowrite" })
  expect(todoread.options).toEqual({ codemode: false, permission: "todowrite" })
  expect(todowrite.output).toBe(Snapshot)
  expect(todoread.output).toBe(Snapshot)
  const aliasWrite: Tool.Info = requireTool(host, "todo_write")
  const aliasRead: Tool.Info = requireTool(host, "todo_read")
  expect(aliasWrite.name).toBe("write")
  expect(aliasRead.name).toBe("read")
  expect(aliasWrite.options).toEqual({
    namespace: "todo",
    codemode: true,
    pinned: true,
    permission: "todowrite",
  })
  expect(aliasRead.options).toEqual({
    namespace: "todo",
    codemode: true,
    pinned: true,
    permission: "todowrite",
  })
  expect(aliasWrite.output).toBe(Snapshot)
  expect(aliasRead.output).toBe(Snapshot)
  expect(host.namespaces).toHaveLength(1)
  expect(host.namespaces[0]?.name).toBe("todo")
  expect(host.namespaces[0]?.description).toContain("one execute call per update")
  expect(host.namespaces[0]?.description).toContain(
    "pass `previous` as the `todos` array from the latest read or write",
  )
  expect(host.namespaces[0]?.description).toContain("(the whole result is also accepted)")
  expect(host.namespaces[0]?.description).toContain(
    "read only when the saved list is unknown or a write reports a conflict",
  )
  expect(aliasWrite.description).toBe(
    "Replace this session’s TODO list. `previous` must be the `todos` array from the latest read or write result — the whole result is also accepted; never retype or edit it.",
  )
  expect(aliasRead.description).toBe(
    "Read this session’s saved TODO list. The returned `todos` array is exactly the value the next write must pass as `previous`.",
  )
})

test("todowrite input schema exposes the previous contract and requires both lists", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map<string, Agent.Info>(),
  })
  await runPluginWithConfig(host, pinnedConfig, Effect.void)
  const input: Tool.Info["input"] = requireTool(host, "todowrite").input
  if (!Schema.isSchema(input)) throw new Error("Expected todowrite input to be an Effect schema")
  const schema: { readonly properties?: unknown; readonly required?: unknown } =
    Schema.toJsonSchemaDocument(input).schema
  const properties = schema.properties as Record<string, { readonly description?: string }>
  expect(properties.previous?.description).toContain("The OLD todo list")
  expect(properties.previous?.description).toContain("pass its `todos` array unchanged")
  expect(properties.previous?.description).toContain(
    "The whole `{ path, todos }` result is also accepted",
  )
  expect(properties.previous?.description).toContain("Never pass the new `todos` list")
  expect(properties.previous?.description).toContain("a summary, or a re-typed copy")
  expect(properties.previous?.description).toContain("a new session's list is empty")
  expect(properties.todos?.description).toContain("complete NEW list")
  expect(properties.todos?.description).toContain("Not a delta")
  expect(properties.todos?.description).toContain("{ content, status, priority }")
  const required = schema.required as ReadonlyArray<string>
  expect(required).toContain("previous")
  expect(required).toContain("todos")
})

test("todowrite persists exact bytes and todoread returns the same list and path", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Ship +plugin @opencode", status: "in_progress", priority: "high" },
    { content: "Read docs", status: "pending", priority: "medium" },
  ])
  const context: Tool.Context = toolContext(session.id, agent.id)
  const outcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<
      { readonly write: ToolOutcome; readonly read: ToolOutcome },
      never
    > {
      const write: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: [], todos },
        context,
      )
      const read: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      return { write, read }
    }),
  )
  const written: Tool.Result = expectSuccess(outcome.write)
  const readResult: Tool.Result = expectSuccess(outcome.read)
  const read: Snapshot = snapshotOf(readResult)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const stored: Snapshot = Schema.decodeUnknownSync(Snapshot)(written.output)
  expect(stored.path).toBe(path)
  expect(stored.todos).toEqual(todos)
  expect(written.content).toStartWith(
    "Todo list updated:\n+ [in_progress|high] Ship +plugin @opencode\n+ [pending|medium] Read docs\n\n",
  )
  expect(read.path).toBe(path)
  expect(read.todos).toEqual(todos)
  expect(todosOf(readResult)).toEqual(todos)
  expect(readResult.content).toBe(JSON.stringify(todos))
  expect(await readFile(path, "utf8")).toBe(
    "(A) Ship +plugin @opencode status:in_progress\n(B) Read docs\n",
  )
  expect(await readdir(join(directory, ".agents", "sessions", "ses_tools"))).toEqual(["todo.txt"])
  expect(host.events).toHaveLength(1)
  expect(host.events[0]).toEqual([
    "updated",
    {
      sessionID: "ses_tools",
      diff: "+ [in_progress|high] Ship +plugin @opencode\n+ [pending|medium] Read docs",
      summary: "[•] Ship +plugin @opencode · high\n[ ] Read docs · medium",
    },
  ])
})

test("codemode aliases read and write the same snapshot output as native tools, with bare-array content", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const todos: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alias write", status: "in_progress", priority: "high" },
    { content: "Native read", status: "pending", priority: "medium" },
  ])
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const context: Tool.Context = toolContext(session.id, agent.id)
  const outcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<
      {
        readonly write: ToolOutcome
        readonly aliasRead: ToolOutcome
        readonly nativeRead: ToolOutcome
      },
      never
    > {
      const write: ToolOutcome = yield* callTool(
        host,
        "todo_write",
        { previous: [], todos },
        context,
      )
      const aliasRead: ToolOutcome = yield* callTool(host, "todo_read", {}, context)
      const nativeRead: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      return { write, aliasRead, nativeRead }
    }),
  )
  const written: Tool.Result = expectSuccess(outcome.write)
  expect(Schema.decodeUnknownSync(Snapshot)(written.output)).toEqual({ path, todos })
  expect(written.content).toStartWith(
    "Todo list updated:\n+ [in_progress|high] Alias write\n+ [pending|medium] Native read\n\n",
  )
  const aliasSnapshot: Tool.Result = expectSuccess(outcome.aliasRead)
  expect(Schema.decodeUnknownSync(Snapshot)(aliasSnapshot.output)).toEqual({ path, todos })
  expect(snapshotOf(aliasSnapshot)).toEqual({ path, todos })
  expect(todosOf(aliasSnapshot)).toEqual(todos)
  expect(aliasSnapshot.content).toBe(JSON.stringify(todos))
  const nativeSnapshot: Tool.Result = expectSuccess(outcome.nativeRead)
  expect(snapshotOf(nativeSnapshot)).toEqual({ path, todos })
  expect(todosOf(nativeSnapshot)).toEqual(todos)
  expect(await readFile(path, "utf8")).toBe(
    "(A) Alias write status:in_progress\n(B) Native read\n",
  )
  expect(host.events).toHaveLength(1)
})

test("codemode alias todowrite enforces the same permissions and conflicts as native todowrite", async (): Promise<void> => {
  // Matcher-level coverage: these arrays omit the stock base allow-all rule,
  // so the "synthetic" case asserts matcher behaviour, not stock-host behaviour.
  const cases: ReadonlyArray<readonly [string, readonly Permission.Rule[]]> = [
    ["deny", [rule("todowrite", "*", "deny")]],
    ["ask", [rule("todowrite", "*", "ask")]],
    ["synthetic: no base rule, no matching allow", [rule("todoread", "*", "allow")]],
  ]
  for (const [label, permissions] of cases) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, permissions)
    const agent: Agent.Info = agentInfo(permissions)
    const host: TodoHost = sessionHost(directory, session, agent)
    const outcome: ToolOutcome = await runPluginWithConfig(
      host,
      pinnedConfig,
      Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
        return yield* callTool(
          host,
          "todo_write",
          { previous: [], todos: [{ content: "Blocked", status: "pending", priority: "high" }] },
          toolContext(session.id, agent.id),
        )
      }),
    )
    const failure: Tool.Error = expectToolError(outcome)
    expect(failure.message, label).toContain("requires an allow permission")
    expect(host.events, label).toHaveLength(0)
    expect(await pathExists(join(directory, ".agents")), label).toBe(false)
  }
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const context: Tool.Context = toolContext(session.id, agent.id)
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void> {
      expectSuccess(
        yield* callTool(
          host,
          "todo_write",
          { previous: [], todos: [{ content: "Alpha", status: "pending", priority: "high" }] },
          context,
        ),
      )
    }),
  )
  const stale: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
      return yield* callTool(
        host,
        "todo_write",
        { previous: [], todos: [{ content: "Beta", status: "pending", priority: "medium" }] },
        context,
      )
    }),
  )
  const failure: Tool.Error = expectToolError(stale)
  expect(failure.message).toContain("does not match the `previous` list")
  expect(failure.message).toContain(
    "You sent an empty `previous` list, but the stored list has 1 item.",
  )
  expect(failure.message).toContain(
    "Call todoread and pass its `todos` array unchanged as `previous`",
  )
  expect(failure.message).toContain("The todo file was not modified.")
  expect(failure.message).toContain("todoread")
  expect(await readFile(path, "utf8")).toBe("(A) Alpha\n")
  expect(host.events).toHaveLength(1)
})

// NOTE: one store instance serializes its own reads and writes with an
// in-process semaphore, so two concurrent writes through the same plugin
// registration collapse to exactly one CAS winner. Each store instance holds
// its own semaphore and a write checks `expected` only against the list it
// loaded, so concurrent interleaving across instances can let both writers
// pass with the last rename winning; the sequential stale-`previous` case is
// pinned by test/todo.test.ts. The interleaved outcome is timing-dependent,
// so it is documented here instead of asserted.
test("concurrent writes with the same previous list cannot both succeed", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void> {
      const outcomes: ToolOutcome[] = yield* Effect.all(
        ["First", "Second"].map((content): Effect.Effect<ToolOutcome> =>
          writeOutcome(host, session, agent, [], [
            { content, status: "pending", priority: "high" },
          ])
        ),
        { concurrency: "unbounded" },
      )
      expect(outcomes.filter((outcome): boolean => Result.isSuccess(outcome))).toHaveLength(1)
      expect(outcomes.filter((outcome): boolean => Result.isFailure(outcome))).toHaveLength(1)
      const stored: Snapshot = snapshotOf(expectSuccess(
        yield* callTool(host, "todoread", {}, toolContext(session.id, agent.id)),
      ))
      for (const outcome of outcomes) {
        if (Result.isSuccess(outcome)) {
          expect(Schema.decodeUnknownSync(Snapshot)(outcome.success.output)).toEqual(stored)
        } else {
          expect(expectToolError(outcome).message).toContain("does not match the `previous` list")
        }
      }
      expect(host.events).toHaveLength(1)
    }),
  )
})

test("todowrite reports a before/after diff over the stored list", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const first: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Alpha", status: "pending", priority: "high" },
      { content: "Beta", status: "pending", priority: "medium" },
    ]),
  )
  const second: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(
      host,
      session,
      agent,
      [
        { content: "Alpha", status: "pending", priority: "high" },
        { content: "Beta", status: "pending", priority: "medium" },
      ],
      [
        { content: "Alpha", status: "in_progress", priority: "high" },
        { content: "Gamma", status: "pending", priority: "low" },
      ],
    ),
  )
  const third: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(
      host,
      session,
      agent,
      [
        { content: "Alpha", status: "in_progress", priority: "high" },
        { content: "Gamma", status: "pending", priority: "low" },
      ],
      [
        { content: "Alpha", status: "in_progress", priority: "high" },
        { content: "Gamma", status: "pending", priority: "low" },
      ],
    ),
  )
  expect(expectSuccess(first).content).toStartWith(
    "Todo list updated:\n+ [pending|high] Alpha\n+ [pending|medium] Beta\n\n",
  )
  expect(expectSuccess(second).content).toStartWith(
    "Todo list updated:\n- [pending|high] Alpha\n- [pending|medium] Beta\n"
      + "+ [in_progress|high] Alpha\n+ [pending|low] Gamma\n\n",
  )
  expect(expectSuccess(third).content).toStartWith("Todo list unchanged.\n\n")
})

test("updated notifications show only the new versions of changed and added tasks", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const initial: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "in_progress", priority: "high" },
    { content: "Beta", status: "pending", priority: "low" },
    { content: "Removed", status: "pending", priority: "medium" },
  ])
  const changed: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "completed", priority: "high" },
    { content: "Beta", status: "pending", priority: "low" },
    { content: "Gamma", status: "pending", priority: "medium" },
  ])
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void> {
      expectSuccess(yield* writeOutcome(host, session, agent, [], initial))
      expectSuccess(yield* writeOutcome(host, session, agent, initial, changed))
    }),
  )
  expect(host.events[1]).toEqual([
    "updated",
    {
      sessionID: "ses_tools",
      diff: "- [in_progress|high] Alpha\n+ [completed|high] Alpha\n"
        + "- [pending|medium] Removed\n+ [pending|medium] Gamma",
      summary: "[✓] Alpha · high\n[ ] Gamma · medium",
    },
  ])
})

test("todowrite content carries the Next previous array for changed and unchanged writes", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const initial: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "pending", priority: "high" },
    { content: "Beta", status: "pending", priority: "medium" },
  ])
  const changed: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "in_progress", priority: "high" },
    { content: "Beta", status: "pending", priority: "medium" },
  ])
  const next: string = JSON.stringify(changed)
  const label: string = "Next `previous` (the new `todos` array, unchanged):"
  const first: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], initial),
  )
  const second: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, initial, changed),
  )
  const unchanged: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, changed, changed),
  )
  expectSuccess(first)
  const changedResult: Tool.Result = expectSuccess(second)
  expect(changedResult.content).toBe(
    "Todo list updated:\n- [pending|high] Alpha\n+ [in_progress|high] Alpha\n\n"
      + `${label}\n${next}`,
  )
  expect(snapshotOf(changedResult)).toEqual({ path, todos: changed })
  const unchangedResult: Tool.Result = expectSuccess(unchanged)
  expect(unchangedResult.content).toBe(`Todo list unchanged.\n\n${label}\n${next}`)
  expect(snapshotOf(unchangedResult)).toEqual({ path, todos: changed })
})

test("a todoread content string feeds the next todowrite previous verbatim", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const initial: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "pending", priority: "high" },
  ])
  const context: Tool.Context = toolContext(session.id, agent.id)
  const outcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<
      { readonly read: ToolOutcome; readonly write: ToolOutcome },
      never
    > {
      expectSuccess(yield* writeOutcome(host, session, agent, [], initial))
      const read: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      const content: string | ReadonlyArray<Tool.Content> | undefined = expectSuccess(read).content
      if (typeof content !== "string") throw new Error("Expected text todoread content")
      const copied: unknown = JSON.parse(content)
      const write: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        {
          previous: copied,
          todos: [
            { content: "Alpha", status: "in_progress", priority: "high" },
            { content: "Beta", status: "pending", priority: "medium" },
          ],
        },
        context,
      )
      return { read, write }
    }),
  )
  const readResult: Tool.Result = expectSuccess(outcome.read)
  expect(readResult.content).toBe(JSON.stringify(initial))
  expect(snapshotOf(readResult)).toEqual({ path, todos: initial })
  const written: Tool.Result = expectSuccess(outcome.write)
  const advanced: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "in_progress", priority: "high" },
    { content: "Beta", status: "pending", priority: "medium" },
  ])
  expect(snapshotOf(written).todos).toEqual(advanced)
  expect(await readFile(path, "utf8")).toBe("(A) Alpha status:in_progress\n(B) Beta\n")
  expect(host.events).toHaveLength(2)
})

test("todowrite previous accepts a bare todos wrapper and the whole read result", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const alpha: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "pending", priority: "high" },
  ])
  const beta: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "in_progress", priority: "high" },
    { content: "Beta", status: "pending", priority: "medium" },
  ])
  const done: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Alpha", status: "completed", priority: "high" },
    { content: "Beta", status: "pending", priority: "medium" },
  ])
  const context: Tool.Context = toolContext(session.id, agent.id)
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void> {
      expectSuccess(yield* writeOutcome(host, session, agent, [], alpha))
      const wrapped: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: { todos: alpha }, todos: beta },
        context,
      )
      expect(snapshotOf(expectSuccess(wrapped)).todos).toEqual(beta)
      const read: Tool.Result = expectSuccess(
        yield* callTool(host, "todoread", {}, context),
      )
      const whole: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: snapshotOf(read), todos: done },
        context,
      )
      expect(snapshotOf(expectSuccess(whole)).todos).toEqual(done)
    }),
  )
  expect(await readFile(path, "utf8")).toBe("x Alpha pri:A\n(B) Beta\n")
  expect(host.events).toHaveLength(3)
})

test("todowrite conflicts name the mismatch branch, demand a fresh read, and leave the file untouched", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  const pinned: string =
    "The stored todo list does not match the `previous` list you sent; nothing was written."
  const remedy: string =
    "Call todoread and pass its `todos` array unchanged as `previous`; do not retype, reorder, drop, or edit items."
  const untouched: string = "The todo file was not modified."
  const expectConflict = async (
    previous: unknown,
    todos: unknown,
    branch: string,
    storedText: string,
  ): Promise<void> => {
    const outcome: ToolOutcome = await runPluginWithConfig(
      host,
      pinnedConfig,
      writeOutcome(host, session, agent, previous, todos),
    )
    const failure: Tool.Error = expectToolError(outcome)
    expect(failure.message, branch).toContain(pinned)
    expect(failure.message, branch).toContain(branch)
    expect(failure.message, branch).toContain(remedy)
    expect(failure.message, branch).toContain(untouched)
    expect(await readFile(path, "utf8"), branch).toBe(storedText)
  }
  const first: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Alpha", status: "pending", priority: "high" },
    ]),
  )
  expectSuccess(first)
  await expectConflict(
    [],
    [{ content: "Beta", status: "pending", priority: "medium" }],
    "You sent an empty `previous` list, but the stored list has 1 item.",
    "(A) Alpha\n",
  )
  await expectConflict(
    [{ content: "Beta", status: "pending", priority: "medium" }],
    [{ content: "Beta", status: "pending", priority: "medium" }],
    "Your `previous` equals the new `todos` list; `previous` must be the OLD list",
    "(A) Alpha\n",
  )
  await expectConflict(
    [{ content: "Beta", status: "pending", priority: "medium" }],
    [{ content: "Gamma", status: "pending", priority: "low" }],
    "Item 1 `content` differs: stored \"Alpha\", received \"Beta\".",
    "(A) Alpha\n",
  )
  const grown: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(
      host,
      session,
      agent,
      [{ content: "Alpha", status: "pending", priority: "high" }],
      [
        { content: "Alpha", status: "in_progress", priority: "high" },
        { content: "Beta", status: "pending", priority: "medium" },
      ],
    ),
  )
  expectSuccess(grown)
  await expectConflict(
    [{ content: "Gamma", status: "pending", priority: "low" }],
    [{ content: "Delta", status: "pending", priority: "low" }],
    "The stored list has 2 items; you sent 1.",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [
      { content: "Beta", status: "pending", priority: "medium" },
      { content: "Alpha", status: "in_progress", priority: "high" },
    ],
    [
      { content: "Alpha", status: "completed", priority: "high" },
      { content: "Beta", status: "pending", priority: "medium" },
    ],
    "Item 1 `content` differs: stored \"Alpha\", received \"Beta\".",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [
      { content: "Alpha", status: "in_progress", priority: "high" },
      { content: "Beta", status: "completed", priority: "medium" },
    ],
    [
      { content: "Alpha", status: "completed", priority: "high" },
      { content: "Beta", status: "completed", priority: "medium" },
    ],
    "Item 2 `status` differs: stored \"pending\", received \"completed\".",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [
      { content: "Alpha", status: "in_progress", priority: "low" },
      { content: "Beta", status: "pending", priority: "medium" },
    ],
    [
      { content: "Alpha", status: "completed", priority: "high" },
      { content: "Beta", status: "pending", priority: "medium" },
    ],
    "Item 1 `priority` differs: stored \"high\", received \"low\".",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [
      { content: "Gamma", status: "pending", priority: "high" },
      { content: "Delta", status: "pending", priority: "medium" },
      { content: "Epsilon", status: "pending", priority: "low" },
    ],
    [{ content: "Zeta", status: "pending", priority: "low" }],
    "The stored list has 2 items; you sent 3.",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [],
    [{ content: "Gamma", status: "pending", priority: "low" }],
    "You sent an empty `previous` list, but the stored list has 2 items.",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  await expectConflict(
    [{ content: "Alpha", status: "pending", priority: "high" }],
    [
      { content: "Alpha", status: "in_progress", priority: "high" },
      { content: "Beta", status: "pending", priority: "medium" },
    ],
    "The new `todos` you sent are already stored, so your `previous` is stale",
    "(A) Alpha status:in_progress\n(B) Beta\n",
  )
  const read: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
      return yield* callTool(host, "todoread", {}, toolContext(session.id, agent.id))
    }),
  )
  const fresh: Todos = snapshotOf(expectSuccess(read)).todos
  const recovered: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, fresh, [
      { content: "Alpha", status: "in_progress", priority: "high" },
      { content: "Beta", status: "completed", priority: "medium" },
    ]),
  )
  expectSuccess(recovered)
  expect(await readFile(path, "utf8")).toBe("(A) Alpha status:in_progress\nx Beta pri:B\n")
  expect(host.events).toHaveLength(3)
})

test("deny, ask, and unmatched rules reject todowrite without creating .agents", async (): Promise<void> => {
  // Matcher-level coverage: these arrays omit the stock base allow-all rule,
  // so the "synthetic" case asserts matcher behaviour, not stock-host behaviour.
  const cases: ReadonlyArray<readonly [string, readonly Permission.Rule[]]> = [
    ["deny", [rule("todowrite", "*", "deny")]],
    ["ask", [rule("todowrite", "*", "ask")]],
    ["synthetic: no base rule, no matching allow", [rule("todoread", "*", "allow")]],
  ]
  for (const [label, permissions] of cases) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, permissions)
    const agent: Agent.Info = agentInfo(permissions)
    const host: TodoHost = sessionHost(directory, session, agent)
    const outcome: ToolOutcome = await runPluginWithConfig(
      host,
      pinnedConfig,
      writeOutcome(host, session, agent, [], [
        { content: "Blocked", status: "pending", priority: "high" },
      ]),
    )
    const failure: Tool.Error = expectToolError(outcome)
    expect(failure.message, label).toContain("requires an allow permission")
    expect(host.events, label).toHaveLength(0)
    expect(await pathExists(join(directory, ".agents")), label).toBe(false)
  }
})

test("a session deny overrides an earlier agent allow", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "deny")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Blocked", status: "pending", priority: "high" },
    ]),
  )
  const failure: Tool.Error = expectToolError(outcome)
  expect(failure.message).toContain("requires an allow permission")
  expect(host.events).toHaveLength(0)
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
})

test("a resource-specific deny after a generic allow denies with native separator patterns", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory)
  const agent: Agent.Info = agentInfo([
    rule("todowrite", "*", "allow"),
    rule("todowrite", ".agents\\sessions\\*", "deny"),
  ])
  const host: TodoHost = sessionHost(directory, session, agent)
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Blocked", status: "pending", priority: "high" },
    ]),
  )
  const failure: Tool.Error = expectToolError(outcome)
  expect(failure.message).toContain("requires an allow permission")
  expect(host.events).toHaveLength(0)
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
})

test("a session allow overrides an earlier agent deny", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "deny")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Override", status: "pending", priority: "high" },
    ]),
  )
  expectSuccess(outcome)
  const path: string = join(directory, ".agents", "sessions", "ses_tools", "todo.txt")
  expect(await readFile(path, "utf8")).toBe("(A) Override\n")
  expect(host.events).toHaveLength(1)
  expect(host.events[0]).toEqual([
    "updated",
    {
      sessionID: "ses_tools",
      diff: "+ [pending|high] Override",
      summary: "[ ] Override · high",
    },
  ])
})

test("an unknown session rejects todowrite without writing", async (): Promise<void> => {
  const directory: string = await temporary()
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map([[agent.id, agent]]),
  })
  const sessionID: Session.ID = Schema.decodeUnknownSync(Session.ID)("ses_missing")
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
      return yield* callTool(
        host,
        "todowrite",
        { previous: [], todos: [{ content: "Blocked", status: "pending", priority: "high" }] },
        toolContext(sessionID, agent.id),
      )
    }),
  )
  const failure: Tool.Error = expectToolError(outcome)
  expect(failure.message).toContain("Cannot find session")
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
})

test("a session bound to another location rejects todowrite without writing", async (): Promise<void> => {
  const directory: string = await temporary()
  const elsewhere: string = await temporary()
  const session: Session.Info = sessionInfo(elsewhere, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "Blocked", status: "pending", priority: "high" },
    ]),
  )
  const failure: Tool.Error = expectToolError(outcome)
  expect(failure.message).toContain("another project location")
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
  expect(await pathExists(join(elsewhere, ".agents"))).toBe(false)
})

test("invalid todo input fails decoding before execute and creates no file", async (): Promise<void> => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    [
      "empty status token",
      {
        previous: [],
        todos: [{ content: "Discuss status:", status: "pending", priority: "high" }],
      },
    ],
    [
      "empty priority token",
      { previous: [], todos: [{ content: "Discuss pri:", status: "pending", priority: "high" }] },
    ],
  ]
  for (const [label, input] of cases) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
    const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
    const host: TodoHost = sessionHost(directory, session, agent)
    const outcome: ToolOutcome = await runPluginWithConfig(
      host,
      pinnedConfig,
      Effect.gen(function*(): Effect.fn.Return<ToolOutcome, never> {
        return yield* callTool(host, "todowrite", input, toolContext(session.id, agent.id))
      }),
    )
    expectSchemaError(outcome)
    expect(host.events, label).toHaveLength(0)
    expect(await pathExists(join(directory, ".agents")), label).toBe(false)
  }
})

test("todowrite with two in_progress fails with a limit error and creates no file", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], [
      { content: "First", status: "in_progress", priority: "high" },
      { content: "Second", status: "in_progress", priority: "low" },
    ]),
  )
  const failure: Tool.Error = expectToolError(outcome)
  expect(failure.message).toBe("At most 1 todo may be in_progress (got 2).")
  expect(host.events).toHaveLength(0)
  expect(
    await pathExists(join(directory, ".agents", "sessions", "ses_tools", "todo.txt")),
  ).toBe(false)
})

test("todowrite with one top-level in_progress plus in_progress subtasks succeeds", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const todos: unknown = [
    { content: "Parent workstream", status: "in_progress", priority: "high" },
    { content: "- first subtask", status: "in_progress", priority: "high" },
    { content: "- second subtask", status: "in_progress", priority: "medium" },
  ]
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, [], todos),
  )
  const result = expectSuccess(outcome)
  const written: Todos = snapshotOf(result).todos
  expect(written).toEqual(Schema.decodeUnknownSync(Todos)(todos))
  const content: string = textOf(result)
  expect(content).toStartWith(
    "Todo list updated:\n+ [in_progress|high] Parent workstream\n"
      + "+ [in_progress|high]   first subtask\n+ [in_progress|medium]   second subtask\n\n",
  )
  const nextJson: string = content.slice(content.indexOf("Next `previous`"))
  expect(nextJson).toContain("\"- first subtask\"")
  expect(nextJson).toContain("\"- second subtask\"")
  expect(nextJson).not.toContain("\"  first subtask\"")
  expect(
    await pathExists(join(directory, ".agents", "sessions", "ses_tools", "todo.txt")),
  ).toBe(true)
})

test("the todowrite lifecycle description carries the subtask bullets", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map<string, Agent.Info>(),
  })
  await runPluginWithConfig(host, pinnedConfig, Effect.void)
  const writeDescription: string = requireTool(host, "todowrite").description
  expect(writeDescription).toContain(
    "A pending task may stand for a workstream (a group of related tasks).",
  )
  expect(writeDescription).toContain(
    "never count toward the in_progress limit \u2014 only top-level tasks count.",
  )
})

test.skipIf(process.platform !== "win32")(
  "permission patterns match case-insensitively on Windows",
  async (): Promise<void> => {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory)
    const agent: Agent.Info = agentInfo([
      rule("todowrite", "*", "allow"),
      rule("todowrite", ".AGENTS/SESSIONS/*", "deny"),
    ])
    const host: TodoHost = sessionHost(directory, session, agent)
    const outcome: ToolOutcome = await runPluginWithConfig(
      host,
      pinnedConfig,
      writeOutcome(host, session, agent, [], [
        { content: "Blocked", status: "pending", priority: "high" },
      ]),
    )
    const failure: Tool.Error = expectToolError(outcome)
    expect(failure.message).toContain("requires an allow permission")
    expect(await pathExists(join(directory, ".agents"))).toBe(false)
  },
)

test("only the todowrite description carries the RFC 2119 lifecycle rules", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map<string, Agent.Info>(),
  })
  await runPluginWithConfig(host, pinnedConfig, Effect.void)
  const writeDescription: string = requireTool(host, "todowrite").description
  const readDescription: string = requireTool(host, "todoread").description
  expect(writeDescription).toContain("### TODO lifecycle")
  expect(writeDescription).toContain("MUST NOT")
  for (const rule of contractRules) {
    expect(writeDescription, `todowrite missing: ${rule}`).toContain(rule)
    expect(readDescription, `todoread must not carry: ${rule}`).not.toContain(rule)
  }
  expect(readDescription).not.toContain("### TODO lifecycle")
})

test("the TODO lifecycle block appears exactly once across descriptions and injected instructions", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system.length).toBeGreaterThan(0)
  const injected: string = event.system.map((part): string => part.text).join("\n")
  const count = (text: string): number => text.split("### TODO lifecycle").length - 1
  expect(
    [
      count(requireTool(host, "todowrite").description),
      count(requireTool(host, "todoread").description),
      count(injected),
    ],
  ).toEqual([1, 0, 0])
})

test("todo prompts require multiple work items before starting a list", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  const lifecycleGates: ReadonlyArray<string> = [
    "You MUST create a TODO list when you have more than one work item to track.",
    "You MUST NOT create a TODO list for a straightforward question or a single work item.",
    "You MUST NOT split a single work item into artificial steps just to justify a TODO list.",
    "The following rules apply only when a TODO list is needed or already tracks unfinished work.",
  ]
  const writeDescription: string = requireTool(host, "todowrite").description
  const readDescription: string = requireTool(host, "todoread").description
  const injected: string = event.system[0]?.text ?? ""
  for (const gate of lifecycleGates) {
    expect(writeDescription, `todowrite missing: ${gate}`).toContain(gate)
    expect(readDescription, `todoread must not carry: ${gate}`).not.toContain(gate)
    expect(injected, `event.system must not carry: ${gate}`).not.toContain(gate)
  }
})

test("todo prompts reuse saved lists and reserve reads for unknown state or conflicts", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  const writeRules: string = `### \`todowrite\`

Replace this session’s TODO list. \`todos\` is the complete new list — every task you want to keep plus your changes, never a delta.

Call shape: \`todowrite({ previous: <OLD todos array>, todos: <NEW todos array> })\`. \`previous\` is the OLD list; \`todos\` is the NEW list. Never swap them.

\`previous\` is a safety check, not a formality: it stops a stale update from silently dropping tasks you have forgotten about. When you no longer hold the list verbatim, reading it first refreshes your memory and may resurface work you still have to do.

- You MUST pass as \`previous\` the \`todos\` array from your most recent \`todoread\` or \`todowrite\` result: same items, same order, same statuses, same priorities. Copy it unchanged — never retype, edit, drop, add, reorder, or recount it from memory or from a summary. The whole \`{ path, todos }\` result is also accepted.
- You MUST pass \`[]\` only when the stored list is genuinely empty (a new session's list is empty), never as a guess or a default.
- If you do not hold that array verbatim (after compaction, or only a summary) and do not know the stored list is empty, you MUST call \`todoread\` first and pass its \`todos\` array unchanged as \`previous\`.
- On conflict, you MUST call \`todoread\` and retry with its \`todos\` array unchanged as \`previous\`; never patch a remembered list.`
  const readRules: string = `### \`todoread\`

Read this session’s saved TODO list. The returned \`todos\` array is exactly the value the next \`todowrite\` must pass as \`previous\`.

- You MUST call \`todoread\` after the session was compressed or compacted, before acting on or updating the list again; the saved list may no longer be in context.
- You SHOULD use \`todoread\` only when the saved list is unknown or \`todowrite\` reports a conflict; reuse the last returned list in all other cases.
- When you read, copy the returned array into \`previous\` unchanged — never retype, reorder, or edit it.`
  const writeDescription: string = requireTool(host, "todowrite").description
  const readDescription: string = requireTool(host, "todoread").description
  expect(writeDescription).toBe(
    `${writeRules}\n\n${todoLifecycleInstructions(pinnedConfig.maxInProgress)}`,
  )
  expect(readDescription).toBe(readRules)
  expect(writeDescription).not.toContain(readRules)
  expect(readDescription).not.toContain(writeRules)
  expect(event.system).toHaveLength(1)
  const injected: string = event.system[0]?.text ?? ""
  expect(injected).toBe(todoInstructions(pinnedConfig.codeMode))
})

test("injected todo instructions carry compact Code Mode guidance with a sequential example", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  const injected: string = event.system[0]?.text ?? ""
  const rules: ReadonlyArray<string> = [
    "You SHOULD prefer Code Mode for TODO updates",
    "When the exact `todos` array from an earlier read or write is still in context, call `tools.todo.write` directly with it as `previous`; do not read first",
    "You MUST call `tools.todo.read()` after the session was compressed or compacted, before acting on or updating the list again",
    "Otherwise read with `tools.todo.read()` only when the saved list is unknown or a write reports a conflict",
    "perform them sequentially in one execute call",
    "return only the final snapshot",
    "You MUST NOT use `Promise.all` for dependent TODO operations",
    "You MUST NOT batch lifecycle transitions in one call",
  ]
  for (const rule of rules) {
    expect(injected, `missing: ${rule}`).toContain(rule)
  }
  expect(injected).toContain(
    `const { todos } = await tools.todo.read()
return await tools.todo.write({
  previous: todos,
  todos: [...todos, { content: "Run the tests", status: "pending", priority: "high" }],
})`,
  )
})

test("child sessions see neither todo tools nor todo instructions", async (): Promise<void> => {
  const directory: string = await temporary()
  const child: Session.Info = {
    ...sessionInfo(directory, [], "ses_hook"),
    parentID: Session.ID.make("ses_parent"),
  }
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([[child.id, child]]),
    agents: new Map<string, Agent.Info>(),
  })
  const base: SystemPart = { type: "text", text: "existing system prompt" }
  const unrelated: SessionContext["tools"][string] = toolEntry("unrelated tool")
  const event: SessionContext = sessionContext([base], {
    ...bothTodoTools(),
    unrelated,
  })
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.tools).toEqual({ unrelated })
  expect(event.system).toEqual([base])
  expect(host.tools.size).toBe(4)
})

test("child sessions hide either todo tool even when the other is already absent", async (): Promise<void> => {
  const directory: string = await temporary()
  const child: Session.Info = {
    ...sessionInfo(directory, [], "ses_hook"),
    parentID: Session.ID.make("ses_parent"),
  }
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([[child.id, child]]),
    agents: new Map<string, Agent.Info>(),
  })
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void> {
      for (const name of ["todowrite", "todoread"]) {
        const event: SessionContext = sessionContext([], { [name]: toolEntry(name) })
        yield* host.dispatchContext(event)
        expect(event.tools).toEqual({})
        expect(event.system).toEqual([])
      }
    }),
  )
})

test("child sessions reject native and codemode alias todo tools without changing data", async (): Promise<void> => {
  const directory: string = await temporary()
  const child: Session.Info = {
    ...sessionInfo(directory, [rule("todowrite", "*", "allow")], "ses_child"),
    parentID: Session.ID.make("ses_parent"),
  }
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, child, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_child", "todo.txt")
  await mkdir(join(directory, ".agents", "sessions", "ses_child"), { recursive: true })
  await writeFile(path, "(A) Kept\n", "utf8")
  const context: Tool.Context = toolContext(child.id, agent.id)
  const outcomes = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<
      {
        readonly nativeWrite: ToolOutcome
        readonly nativeRead: ToolOutcome
        readonly aliasWrite: ToolOutcome
        readonly aliasRead: ToolOutcome
      },
      never
    > {
      const blocked: Todos = Schema.decodeUnknownSync(Todos)([
        { content: "Blocked", status: "pending", priority: "high" },
      ])
      const nativeWrite: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: [], todos: blocked },
        context,
      )
      const nativeRead: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      const aliasWrite: ToolOutcome = yield* callTool(
        host,
        "todo_write",
        { previous: [], todos: blocked },
        context,
      )
      const aliasRead: ToolOutcome = yield* callTool(host, "todo_read", {}, context)
      return { nativeWrite, nativeRead, aliasWrite, aliasRead }
    }),
  )
  for (const [label, outcome] of Object.entries(outcomes)) {
    expect(expectToolError(outcome).message, label).toContain("root sessions")
  }
  expect(await readFile(path, "utf8")).toBe("(A) Kept\n")
  expect(host.events).toHaveLength(0)
})

test("child sessions denied by permissions still get the root-session error", async (): Promise<void> => {
  const directory: string = await temporary()
  const child: Session.Info = {
    ...sessionInfo(directory, [baseAllow, rule("todowrite", "*", "deny")], "ses_child"),
    parentID: Session.ID.make("ses_parent"),
  }
  const agent: Agent.Info = agentInfo([baseAllow, rule("todowrite", "*", "deny")])
  const host: TodoHost = sessionHost(directory, child, agent)
  const path: string = join(directory, ".agents", "sessions", "ses_child", "todo.txt")
  await mkdir(join(directory, ".agents", "sessions", "ses_child"), { recursive: true })
  await writeFile(path, "(A) Kept\n", "utf8")
  const context: Tool.Context = toolContext(child.id, agent.id)
  const outcomes: FourToolOutcomes = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<FourToolOutcomes, never> {
      const blocked: Todos = Schema.decodeUnknownSync(Todos)([
        { content: "Blocked", status: "pending", priority: "high" },
      ])
      const nativeWrite: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: [], todos: blocked },
        context,
      )
      const nativeRead: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      const aliasWrite: ToolOutcome = yield* callTool(
        host,
        "todo_write",
        { previous: [], todos: blocked },
        context,
      )
      const aliasRead: ToolOutcome = yield* callTool(host, "todo_read", {}, context)
      return { nativeWrite, nativeRead, aliasWrite, aliasRead }
    }),
  )
  for (const [label, outcome] of Object.entries(outcomes)) {
    const message: string = expectToolError(outcome).message
    expect(message, label).toContain("root sessions")
    expect(message, label).not.toContain("requires an allow permission")
  }
  expect(await readFile(path, "utf8")).toBe("(A) Kept\n")
  expect(host.events).toHaveLength(0)
})

test("an unresolved session hides todo tools without failing the model request", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map<string, Session.Info>(),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.tools).toEqual({})
  expect(event.system).toEqual([])
})

test("context hook appends one instruction after existing system text when both todo tools are present", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const base: SystemPart = { type: "text", text: "existing system prompt" }
  const system: Array<SystemPart> = [base]
  const event: SessionContext = sessionContext(system, bothTodoTools())
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system).toHaveLength(2)
  expect(event.system[0]).toBe(base)
  expect(base.text).toBe("existing system prompt")
  expect(event.system[1]?.type).toBe("text")
  const injected: string = event.system[1]?.text ?? ""
  expect(injected).toBe(todoInstructions(pinnedConfig.codeMode))
})

test("context hook skips injection when todowrite or todoread is missing", async (): Promise<void> => {
  const cases: ReadonlyArray<readonly [string, SessionContext["tools"]]> = [
    ["only todoread", { todoread: toolEntry("reads the todo list") }],
    ["only todowrite", { todowrite: toolEntry("writes the todo list") }],
    ["no todo tools", {}],
  ]
  for (const [label, tools] of cases) {
    const directory: string = await temporary()
    const host: TodoHost = makeHost({
      directory,
      sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
      agents: new Map<string, Agent.Info>(),
    })
    const base: SystemPart = { type: "text", text: "existing system prompt" }
    const event: SessionContext = sessionContext([base], tools)
    await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
    expect(event.system, label).toHaveLength(1)
    expect(event.system[0], label).toBe(base)
  }
})

test("context hook injects without replacing system messages options tools or config", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const base: SystemPart = { type: "text", text: "existing system prompt" }
  const system: Array<SystemPart> = [base]
  const messages: SessionContext["messages"] = []
  const options: SessionContext["options"] = {}
  const tools: SessionContext["tools"] = bothTodoTools()
  const event: SessionContext = sessionContext(system, tools, messages, options)
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system).toBe(system)
  expect(event.messages).toBe(messages)
  expect(event.options).toBe(options)
  expect(event.tools).toBe(tools)
  expect(event.system).toHaveLength(2)
  expect(event.system[0]).toBe(base)
  expect(base.text).toBe("existing system prompt")
  expect(messages).toHaveLength(0)
  expect(Object.keys(options)).toHaveLength(0)
  expect(Object.keys(tools)).toEqual(["todowrite", "todoread"])
  expect(host.tools.size).toBe(4)
})

test("repeated dispatch of the same event does not duplicate the instruction", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const event: SessionContext = sessionContext(
    [{ type: "text", text: "existing system prompt" }],
    bothTodoTools(),
  )
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void, never> {
      yield* host.dispatchContext(event)
      yield* host.dispatchContext(event)
    }),
  )
  expect(event.system).toHaveLength(2)
  expect(occurrences(event.system, "### `todowrite`")).toBe(1)
})

test("a distinct new-turn event receives the instruction", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const first: SessionContext = sessionContext(
    [{ type: "text", text: "first turn" }],
    bothTodoTools(),
  )
  const second: SessionContext = sessionContext(
    [{ type: "text", text: "second turn" }],
    bothTodoTools(),
  )
  await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<void, never> {
      yield* host.dispatchContext(first)
      yield* host.dispatchContext(second)
    }),
  )
  expect(first.system).toHaveLength(2)
  expect(second.system).toHaveLength(2)
  expect(occurrences(first.system, "### `todowrite`")).toBe(1)
  expect(occurrences(second.system, "### `todowrite`")).toBe(1)
})

test("context hook registration is scoped and re-registration leaves one active hook", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })
  const first: SessionContext = sessionContext(
    [{ type: "text", text: "first scope" }],
    bothTodoTools(),
  )
  const firstCount: number = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<number, never> {
      yield* host.dispatchContext(first)
      return host.activeContextHooks()
    }),
  )
  expect(firstCount).toBe(1)
  expect(first.system).toHaveLength(2)
  expect(host.activeContextHooks()).toBe(0)
  const between: SessionContext = sessionContext(
    [{ type: "text", text: "between scopes" }],
    bothTodoTools(),
  )
  await Effect.runPromise(host.dispatchContext(between))
  expect(between.system).toHaveLength(1)
  const second: SessionContext = sessionContext(
    [{ type: "text", text: "second scope" }],
    bothTodoTools(),
  )
  const secondCount: number = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<number, never> {
      yield* host.dispatchContext(second)
      yield* host.dispatchContext(second)
      return host.activeContextHooks()
    }),
  )
  expect(secondCount).toBe(1)
  expect(host.activeContextHooks()).toBe(0)
  expect(second.system).toHaveLength(2)
  expect(occurrences(second.system, "### `todowrite`")).toBe(1)
})

test("matrix: codeMode and maxInProgress select tools, aliases, instructions, and limits", async (): Promise<void> => {
  const cases: ReadonlyArray<{ readonly label: string; readonly config: TodoConfig }> = [
    { label: "strict", config: { codeMode: true, maxInProgress: 1 } },
    { label: "relaxed", config: { codeMode: false, maxInProgress: 0 } },
    { label: "no codemode with limit", config: { codeMode: false, maxInProgress: 1 } },
  ]
  for (const { label, config } of cases) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
    const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
    const host: TodoHost = makeHost({
      directory,
      sessions: new Map([
        [session.id, session],
        ["ses_hook", sessionInfo(directory, [], "ses_hook")],
      ]),
      agents: new Map([[agent.id, agent]]),
    })
    await runPluginWithConfig(host, config, Effect.void)
    expect(host.tools.size, label).toBe(config.codeMode ? 4 : 2)
    expect(host.tools.has("todo_write"), label).toBe(config.codeMode)
    expect(host.tools.has("todo_read"), label).toBe(config.codeMode)
    expect(host.namespaces, label).toHaveLength(config.codeMode ? 1 : 0)
    const event: SessionContext = sessionContext([], bothTodoTools())
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    expect(event.system, label).toHaveLength(1)
    const injected: string = event.system[0]?.text ?? ""
    expect(injected, label).not.toContain("### TODO lifecycle")
    const writeDescription: string = requireTool(host, "todowrite").description
    if (config.codeMode) {
      expect(injected, label).toContain("tools.todo.write")
    } else {
      expect(injected, label).not.toContain("tools.todo.write")
      expect(injected, label).toBe(todoInstructions(false))
    }
    if (config.maxInProgress === 1) {
      expect(writeDescription, label).toContain("at most one task in_progress")
    } else {
      expect(writeDescription, label).toContain("there is no limit")
    }
    const overLimit: ToolOutcome = await runPluginWithConfig(
      host,
      config,
      writeOutcome(host, session, agent, [], [
        { content: "First", status: "in_progress", priority: "high" },
        { content: "Second", status: "in_progress", priority: "low" },
      ]),
    )
    if (config.maxInProgress === 1) {
      expect(expectToolError(overLimit).message, label).toBe(
        "At most 1 todo may be in_progress (got 2).",
      )
      expect(
        await pathExists(join(directory, ".agents", "sessions", session.id, "todo.txt")),
        label,
      )
        .toBe(false)
    } else {
      expectSuccess(overLimit)
    }
  }
})

test("register loads the live todo.config.json and matches its parsed values", async (): Promise<void> => {
  // A missing file is a documented valid state: loadConfig falls back to the
  // defaults below (src/config.ts). Only a present-but-invalid file fails.
  const configUrl: URL = new URL("../todo.config.json", import.meta.url)
  const raw: string | undefined = await readFile(configUrl, "utf8").catch(
    (error: unknown): string | undefined => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    },
  )
  let live: TodoConfig = { codeMode: true, maxInProgress: 1 }
  if (raw !== undefined) {
    const parsed = parseConfigText(raw)
    if (parsed._tag !== "parsed") {
      throw new Error(`Live todo.config.json is invalid: ${String(parsed.error)}`)
    }
    live = parsed.config
  }
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([
      [session.id, session],
      ["ses_hook", sessionInfo(directory, [], "ses_hook")],
    ]),
    agents: new Map([[agent.id, agent]]),
  })
  await runPlugin(host, Effect.void)
  expect(host.tools.size).toBe(live.codeMode ? 4 : 2)
  expect(host.tools.has("todo_write")).toBe(live.codeMode)
  expect(host.tools.has("todo_read")).toBe(live.codeMode)
  expect(host.namespaces).toHaveLength(live.codeMode ? 1 : 0)
  const event: SessionContext = sessionContext([], bothTodoTools())
  await runPlugin(host, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(event.system[0]?.text).toBe(todoInstructions(live.codeMode))
  const active: number = live.maxInProgress === 0 ? 2 : live.maxInProgress + 1
  const todos: unknown = Array.from(
    { length: active },
    (_, index: number): unknown => ({
      content: `Task ${index}`,
      status: "in_progress",
      priority: "high",
    }),
  )
  const outcome: ToolOutcome = await runPlugin(host, writeOutcome(host, session, agent, [], todos))
  if (live.maxInProgress === 0) {
    expectSuccess(outcome)
  } else {
    expect(expectToolError(outcome).message).toContain(`in_progress (got ${active})`)
  }
})

test("base-default permissions allow native and alias reads and writes", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [baseAllow])
  const agent: Agent.Info = agentInfo([baseAllow])
  const host: TodoHost = sessionHost(directory, session, agent)
  const first: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Native", status: "pending", priority: "high" },
  ])
  const second: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Native", status: "in_progress", priority: "high" },
    { content: "Alias", status: "pending", priority: "medium" },
  ])
  const context: Tool.Context = toolContext(session.id, agent.id)
  const outcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    Effect.gen(function*(): Effect.fn.Return<
      {
        readonly nativeWrite: ToolOutcome
        readonly aliasWrite: ToolOutcome
        readonly nativeRead: ToolOutcome
        readonly aliasRead: ToolOutcome
      },
      never
    > {
      const nativeWrite: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: [], todos: first },
        context,
      )
      const aliasWrite: ToolOutcome = yield* callTool(
        host,
        "todo_write",
        { previous: first, todos: second },
        context,
      )
      const nativeRead: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      const aliasRead: ToolOutcome = yield* callTool(host, "todo_read", {}, context)
      return { nativeWrite, aliasWrite, nativeRead, aliasRead }
    }),
  )
  expect(Schema.decodeUnknownSync(Snapshot)(expectSuccess(outcome.nativeWrite).output).todos)
    .toEqual(first)
  expect(Schema.decodeUnknownSync(Snapshot)(expectSuccess(outcome.aliasWrite).output).todos)
    .toEqual(second)
  expect(snapshotOf(expectSuccess(outcome.nativeRead)).todos).toEqual(second)
  expect(snapshotOf(expectSuccess(outcome.aliasRead)).todos).toEqual(second)
  expect(host.events).toHaveLength(2)
})

test("an explicit deny after the base allow rejects native and alias reads and writes", async (): Promise<void> => {
  const agentRules: readonly Permission.Rule[] = [baseAllow, rule("todowrite", "*", "deny")]
  const attemptAll = (
    host: TodoHost,
    session: Session.Info,
    agent: Agent.Info,
  ): Effect.Effect<FourToolOutcomes, never> =>
    Effect.gen(function*(): Effect.fn.Return<FourToolOutcomes, never> {
      const context: Tool.Context = toolContext(session.id, agent.id)
      const blocked: Todos = Schema.decodeUnknownSync(Todos)([
        { content: "Blocked", status: "pending", priority: "high" },
      ])
      const nativeWrite: ToolOutcome = yield* callTool(
        host,
        "todowrite",
        { previous: [], todos: blocked },
        context,
      )
      const aliasWrite: ToolOutcome = yield* callTool(
        host,
        "todo_write",
        { previous: [], todos: blocked },
        context,
      )
      const nativeRead: ToolOutcome = yield* callTool(host, "todoread", {}, context)
      const aliasRead: ToolOutcome = yield* callTool(host, "todo_read", {}, context)
      return { nativeWrite, aliasWrite, nativeRead, aliasRead }
    })
  const fresh: string = await temporary()
  const freshSession: Session.Info = sessionInfo(fresh, [])
  const freshAgent: Agent.Info = agentInfo(agentRules)
  const freshHost: TodoHost = sessionHost(fresh, freshSession, freshAgent)
  const freshOutcomes = await runPluginWithConfig(
    freshHost,
    pinnedConfig,
    attemptAll(freshHost, freshSession, freshAgent),
  )
  for (const [label, outcome] of Object.entries(freshOutcomes)) {
    expect(expectToolError(outcome).message, `fresh ${label}`).toBe(gateMessage)
  }
  expect(await pathExists(join(fresh, ".agents"))).toBe(false)
  expect(freshHost.events).toHaveLength(0)
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [])
  const agent: Agent.Info = agentInfo(agentRules)
  const host: TodoHost = sessionHost(directory, session, agent)
  const path: string = join(directory, ".agents", "sessions", session.id, "todo.txt")
  await mkdir(join(directory, ".agents", "sessions", session.id), { recursive: true })
  await writeFile(path, "(A) Kept\n", "utf8")
  const outcomes = await runPluginWithConfig(host, pinnedConfig, attemptAll(host, session, agent))
  for (const [label, outcome] of Object.entries(outcomes)) {
    expect(expectToolError(outcome).message, `seeded ${label}`).toBe(gateMessage)
  }
  expect(await readFile(path, "utf8")).toBe("(A) Kept\n")
  expect(host.events).toHaveLength(0)
})

test("synthetic edge case: empty permissions reject reads and writes (a stock host always carries the base allow)", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [])
  const agent: Agent.Info = agentInfo([])
  const host: TodoHost = sessionHost(directory, session, agent)
  const context: Tool.Context = toolContext(session.id, agent.id)
  const write: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    callTool(
      host,
      "todowrite",
      {
        previous: [],
        todos: [{ content: "Blocked", status: "pending", priority: "high" }],
      },
      context,
    ),
  )
  expect(expectToolError(write).message).toBe(gateMessage)
  const read: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    callTool(host, "todoread", {}, context),
  )
  expect(expectToolError(read).message).toBe(gateMessage)
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
  expect(host.events).toHaveLength(0)
})

// Matcher-level: omits the stock base allow-all rule to isolate which action
// the read gate consults. A todoread-only allow must not unlock either read path.
test("reads are gated by the todowrite action, not a todoread action", async (): Promise<void> => {
  const directory: string = await temporary()
  const permissions: readonly Permission.Rule[] = [rule("todoread", "*", "allow")]
  const session: Session.Info = sessionInfo(directory, permissions)
  const agent: Agent.Info = agentInfo(permissions)
  const host: TodoHost = sessionHost(directory, session, agent)
  const context: Tool.Context = toolContext(session.id, agent.id)
  const nativeRead: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    callTool(host, "todoread", {}, context),
  )
  expect(expectToolError(nativeRead).message).toBe(gateMessage)
  const aliasRead: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    callTool(host, "todo_read", {}, context),
  )
  expect(expectToolError(aliasRead).message).toBe(gateMessage)
  expect(await pathExists(join(directory, ".agents"))).toBe(false)
  expect(host.events).toHaveLength(0)
})

test("duplicate-content date carry-over keeps the oldest date first", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const sessionPath: string = join(directory, ".agents", "sessions", session.id)
  const path: string = join(sessionPath, "todo.txt")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(
    path,
    "(A) 2026-11-01 Red\n"
      + "(B) 2026-11-02 Blue\n"
      + "x 2026-11-04 2026-11-03 Red pri:C\n"
      + "(B) 2026-11-05 Red\n",
    "utf8",
  )
  const context: Tool.Context = toolContext(session.id, agent.id)
  const read: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    callTool(host, "todoread", {}, context),
  )
  const previous: Todos = snapshotOf(expectSuccess(read)).todos
  expect(previous).toHaveLength(4)
  const next: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "Red", status: "pending", priority: "high" },
    { content: "Red", status: "pending", priority: "medium" },
    { content: "Red", status: "pending", priority: "low" },
    { content: "Blue", status: "pending", priority: "medium" },
  ])
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, previous, next),
  )
  const written: Tool.Result = expectSuccess(outcome)
  expect(Schema.decodeUnknownSync(Snapshot)(written.output).todos).toEqual(next)
  const stored: string = await readFile(path, "utf8")
  expect(stored).toStartWith("(A) 2026-11-01 Red\n")
  expect(stored).toContain("2026-11-03 Red")
  expect(stored).toContain("2026-11-05 Red")
  expect(stored).toContain("2026-11-02 Blue")
})

test("an over-limit identical rewrite returns unchanged without failing the limit check", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [rule("todowrite", "*", "allow")])
  const agent: Agent.Info = agentInfo([rule("todowrite", "*", "allow")])
  const host: TodoHost = sessionHost(directory, session, agent)
  const sessionPath: string = join(directory, ".agents", "sessions", session.id)
  const path: string = join(sessionPath, "todo.txt")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(path, "(A) First status:in_progress\n(C) Second status:in_progress\n", "utf8")
  const overLimit: Todos = Schema.decodeUnknownSync(Todos)([
    { content: "First", status: "in_progress", priority: "high" },
    { content: "Second", status: "in_progress", priority: "low" },
  ])
  const outcome: ToolOutcome = await runPluginWithConfig(
    host,
    pinnedConfig,
    writeOutcome(host, session, agent, overLimit, overLimit),
  )
  const result: Tool.Result = expectSuccess(outcome)
  expect(result.content).toStartWith("Todo list unchanged.")
  expect(Schema.decodeUnknownSync(Snapshot)(result.output).todos).toEqual(overLimit)
  expect(await readFile(path, "utf8")).toBe(
    "(A) First status:in_progress\n(C) Second status:in_progress\n",
  )
})

type NudgeHookMessages = SessionContext["messages"]
type NudgeHookMessage = NudgeHookMessages[number]

const nudgeHookMessage = (value: Record<string, unknown>): NudgeHookMessage =>
  value as unknown as NudgeHookMessage

const nudgeHookUser = (text: string, id?: string): NudgeHookMessage =>
  nudgeHookMessage({
    ...(id === undefined ? {} : { id }),
    role: "user",
    content: [{ type: "text", text }],
  })

const nudgeHookAssistant = (text = "ack", id?: string): NudgeHookMessage =>
  nudgeHookMessage({
    ...(id === undefined ? {} : { id }),
    role: "assistant",
    content: [{ type: "text", text }],
  })

const nudgeHookAssistantToolCall = (): NudgeHookMessage =>
  nudgeHookMessage({
    role: "assistant",
    content: [{ type: "tool-call", id: "call_1", name: "todowrite", input: {} }],
  })

const nudgeHookHistory = (assistants: number, lastToolCall = false): NudgeHookMessages => {
  const messages: NudgeHookMessage[] = [nudgeHookUser("start")]
  for (let index = 0; index < assistants; index += 1) {
    messages.push(
      lastToolCall && index === assistants - 1
        ? nudgeHookAssistantToolCall()
        : nudgeHookAssistant(`reply ${index}`),
    )
  }
  return messages as unknown as NudgeHookMessages
}

const nudgeHookConfig = (force: "soft" | "strong" = "soft", interval = 5): TodoConfig => ({
  codeMode: true,
  maxInProgress: 1,
  nudge: { enabled: true, force, interval },
})

const nudgeHookHost = (directory: string): TodoHost =>
  makeHost({
    directory,
    sessions: new Map([["ses_hook", sessionInfo(directory, [], "ses_hook")]]),
    agents: new Map<string, Agent.Info>(),
  })

const nudgeReminders = (messages: NudgeHookMessages): NudgeHookMessage[] =>
  messages.filter((current): boolean =>
    current.id !== undefined && current.id.startsWith("msg_session_todo_nudge_")
  )

const nudgeStatePath = (directory: string): string =>
  join(directory, ".agents", "sessions", "ses_hook", "nudge.json")

const readNudgeFile = async (directory: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(nudgeStatePath(directory), "utf8")) as Record<string, unknown>

const nudgeHookIgnoredUser = (text: string): NudgeHookMessage =>
  nudgeHookMessage({ role: "user", ignored: true, content: [{ type: "text", text }] })

const nudgeHookSyntheticAssistant = (text: string): NudgeHookMessage =>
  nudgeHookMessage({ role: "assistant", synthetic: true, content: [{ type: "text", text }] })

const nudgeHookAllFlaggedUser = (): NudgeHookMessage =>
  nudgeHookMessage({
    role: "user",
    content: [
      { type: "text", text: "one", ignored: true },
      { type: "text", text: "two", synthetic: true },
    ],
  })

const nudgeMarkerOf = (value: unknown): unknown =>
  (value as { readonly metadata?: Record<string, unknown> }).metadata?.["session-todo-nudge"]

const captureConsoleLog = (): { readonly lines: Array<string>; readonly restore: () => void } => {
  const lines: Array<string> = []
  const spy = spyOn(console, "log").mockImplementation((...args: Array<unknown>): void => {
    lines.push(args.map(String).join(" "))
  })
  return { lines, restore: (): void => spy.mockRestore() }
}

const lastTextOf = (current: NudgeHookMessage): string =>
  current.content.map((part): string => part.type === "text" ? part.text : "").join("\n")

test("nudge hook delivers a separate flagged user message at the first due boundary", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(6)
  const last: NudgeHookMessage | undefined = messages.at(-1)
  expect(last?.role).toBe("user")
  expect(last?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(nudgeMarkerOf(last)).toBe(true)
  expect(last?.content).toHaveLength(1)
  const part: NudgeHookMessage["content"][number] | undefined = last?.content.at(0)
  expect(part?.type).toBe("text")
  const text: string = part?.type === "text" ? part.text : ""
  expect(text).toContain("<session-todo-nudge>")
  expect(text).toContain("Automatic TODO reminder")
  expect(text).toContain("No TODO list has been created")
  expect((part as unknown as { readonly ignored?: unknown }).ignored).toBe(true)
  expect((part as unknown as { readonly synthetic?: unknown }).synthetic).toBe(true)
  expect(nudgeMarkerOf(part)).toBe(true)
  expect(nudgeReminders(messages)).toHaveLength(1)
})

test("nudge hook injects the stored list in order at the due boundary", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(join(sessionPath, "todo.txt"), "(A) Alpha\n(B) Beta\n", "utf8")
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
  const text: string = lastTextOf(messages.at(-1) as NudgeHookMessage)
  expect(text).toContain("- [ ] Alpha · high")
  expect(text).toContain("- [ ] Beta · medium")
  expect(text.indexOf("Alpha")).toBeLessThan(text.indexOf("Beta"))
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
})

test("nudge hook stays quiet off the interval while keeping the instruction", async (): Promise<void> => {
  const frames: Readonly<Record<number, string>> = {
    0: `user:[{"type":"text","text":"start"}]`,
    3: `assistant:[{"type":"text","text":"reply 2"}]`,
  }
  for (const assistants of [0, 3]) {
    const directory: string = await temporary()
    const host: TodoHost = nudgeHookHost(directory)
    const messages: NudgeHookMessages = nudgeHookHistory(assistants)
    const event: SessionContext = sessionContext([], bothTodoTools(), messages)
    await runPluginWithConfig(host, nudgeHookConfig("soft", 5), host.dispatchContext(event))
    expect(event.system, `assistants=${assistants}`).toHaveLength(1)
    expect(messages, `assistants=${assistants}`).toHaveLength(assistants + 1)
    expect(nudgeReminders(messages), `assistants=${assistants}`).toHaveLength(0)
    expect(await readNudgeFile(directory), `assistants=${assistants}`).toEqual({
      request: 1,
      frame: frames[assistants],
      readAt: 0,
      fireAt: 0,
      emitted: 0,
    })
  }
})

test("nudge hook delays delivery after a todoread or todo.read reset", async (): Promise<void> => {
  for (const name of ["todoread", "todo_read"] as const) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, [baseAllow], "ses_hook")
    const agent: Agent.Info = agentInfo([baseAllow])
    const host: TodoHost = sessionHost(directory, session, agent)
    const config: TodoConfig = nudgeHookConfig("soft", 5)
    const messages: NudgeHookMessages = nudgeHookHistory(4)
    const event: SessionContext = sessionContext([], bothTodoTools(), messages)
    const context: Tool.Context = toolContext(session.id, agent.id)
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    const read = await runPluginWithConfig(host, config, callTool(host, name, {}, context))
    expectSuccess(read)
    for (let index = 0; index < 4; index += 1) {
      messages.push(nudgeHookAssistant(`later ${index}`))
      await runPluginWithConfig(host, config, host.dispatchContext(event))
      expect(nudgeReminders(messages), `${name} request ${index + 2}`).toHaveLength(0)
    }
    messages.push(nudgeHookAssistant("due"))
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    expect(nudgeReminders(messages), `${name} (due)`).toHaveLength(1)
    expect(messages.at(-1)?.id, `${name} (due)`).toBe("msg_session_todo_nudge_ses_hook_6_1")
    expect(await readNudgeFile(directory), `${name} (due)`).toMatchObject({ readAt: 1 })
  }
})

test("nudge hook reaches the boundary after repeated new-frame requests", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const config: TodoConfig = nudgeHookConfig("soft", 5)
  const messages: NudgeHookMessages = [nudgeHookUser("start", "u0")]
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  for (let index = 0; index < 4; index += 1) {
    messages.push(nudgeHookAssistant(`reply ${index}`, `a${index}`))
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    expect(nudgeReminders(messages), `request ${index + 1}`).toHaveLength(0)
  }
  messages.push(nudgeHookAssistant("reply 4", "a4"))
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_5_1")
  expect(await readNudgeFile(directory)).toMatchObject({
    request: 5,
    frame: "a4",
    emitted: 1,
    fireAt: 5,
  })
})

test("nudge hook allocates a new emission at the second boundary", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const config: TodoConfig = nudgeHookConfig("soft", 5)
  const messages: NudgeHookMessages = [nudgeHookUser("start", "u0")]
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  for (let index = 0; index < 10; index += 1) {
    messages.push(nudgeHookAssistant(`reply ${index}`, `a${index}`))
    await runPluginWithConfig(host, config, host.dispatchContext(event))
  }
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_10_2")
  expect(await readNudgeFile(directory)).toMatchObject({
    request: 10,
    frame: "a9",
    emitted: 2,
    fireAt: 10,
  })
})

test("nudge hook fires at the default boundary when nudge settings are omitted", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = [nudgeHookUser("start")]
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const config: TodoConfig = { codeMode: true, maxInProgress: 1 }
  for (let index = 0; index < 4; index += 1) {
    messages.push(nudgeHookAssistant(`reply ${index}`))
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    expect(nudgeReminders(messages), `request ${index + 1}`).toHaveLength(0)
  }
  messages.push(nudgeHookAssistant("reply 4"))
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_5_1")
})

test("nudge hook with a disabled nudge creates no nudge state", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [baseAllow], "ses_hook")
  const agent: Agent.Info = agentInfo([baseAllow])
  const host: TodoHost = sessionHost(directory, session, agent)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, pinnedConfig, host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(await pathExists(nudgeStatePath(directory))).toBe(false)
  const context: Tool.Context = toolContext(session.id, agent.id)
  expectSuccess(
    await runPluginWithConfig(host, pinnedConfig, callTool(host, "todoread", {}, context)),
  )
  expect(await pathExists(nudgeStatePath(directory))).toBe(false)
})

test("nudge hook without todowrite skips delivery and writes no state", async (): Promise<void> => {
  for (const tools of [{ todoread: toolEntry("reads") }, {}] as const) {
    const directory: string = await temporary()
    const host: TodoHost = nudgeHookHost(directory)
    const messages: NudgeHookMessages = nudgeHookHistory(4)
    const event: SessionContext = sessionContext([], tools, messages)
    await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
    expect(messages).toHaveLength(5)
    expect(nudgeReminders(messages)).toHaveLength(0)
    expect(await pathExists(nudgeStatePath(directory))).toBe(false)
  }
})

test("nudge hook skips delivery for child sessions and strips the todo tools", async (): Promise<void> => {
  const directory: string = await temporary()
  const child: Session.Info = {
    ...sessionInfo(directory, [], "ses_hook"),
    parentID: Session.ID.make("ses_parent"),
  }
  const host: TodoHost = makeHost({
    directory,
    sessions: new Map([[child.id, child]]),
    agents: new Map<string, Agent.Info>(),
  })
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, nudgeHookConfig("soft", 5), host.dispatchContext(event))
  expect(event.tools).toEqual({})
  expect(event.system).toHaveLength(0)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(await pathExists(nudgeStatePath(directory))).toBe(false)
})

test("repeated due dispatches keep one instruction and one reminder", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const config: TodoConfig = nudgeHookConfig("soft", 1)
  await runPluginWithConfig(
    host,
    config,
    Effect.gen(function*(): Effect.fn.Return<void, never> {
      yield* host.dispatchContext(event)
      yield* host.dispatchContext(event)
    }),
  )
  expect(event.system).toHaveLength(1)
  expect(occurrences(event.system, "### `todowrite`")).toBe(1)
  expect(messages).toHaveLength(6)
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, emitted: 1, fireAt: 1 })
})

test("nudge hook in strong mode delivers the same separate message as soft", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, nudgeHookConfig("strong", 1), host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(6)
  expect(nudgeReminders(messages)).toHaveLength(1)
  const last: NudgeHookMessage | undefined = messages.at(-1)
  expect(last?.role).toBe("user")
  expect(last?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(last?.content).toHaveLength(1)
  expect(nudgeMarkerOf(last)).toBe(true)
  expect(lastTextOf(last as NudgeHookMessage)).toContain("Automatic TODO reminder")
  const first: NudgeHookMessage = messages[0] as NudgeHookMessage
  expect(first.content).toHaveLength(1)
  expect(lastTextOf(first)).toBe("start")
})

test("ignored and synthetic messages do not shift the nudge cadence", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const config: TodoConfig = nudgeHookConfig("soft", 1)
  const messages: NudgeHookMessages = nudgeHookHistory(1)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  messages.push(nudgeHookIgnoredUser("hidden"))
  messages.push(nudgeHookSyntheticAssistant("also hidden"))
  messages.push(nudgeHookAllFlaggedUser())
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, emitted: 1 })
})

test("nudge hook ignores removal of retired mid-history messages", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const config: TodoConfig = nudgeHookConfig("soft", 5)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  messages.splice(1, 2)
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, emitted: 0 })
  messages.push(nudgeHookAssistant("fresh"))
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(await readNudgeFile(directory)).toMatchObject({ request: 2, emitted: 0 })
})

test("nudge hook with a non-positive interval delivers nothing and writes no state", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  await runPluginWithConfig(host, nudgeHookConfig("soft", 0), host.dispatchContext(event))
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(await pathExists(nudgeStatePath(directory))).toBe(false)
})

test("nudge hook with a malformed todo file logs and skips without failing the model request", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(join(sessionPath, "todo.txt"), "(Z) Bad priority\n", "utf8")
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const captured = captureConsoleLog()
  try {
    await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
  } finally {
    captured.restore()
  }
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(captured.lines.join("\n")).toContain("Todo reminder skipped for ses_hook:")
})

test("nudge hook with an unreadable todo path logs and skips without failing the model request", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
  await mkdir(join(sessionPath, "todo.txt"), { recursive: true })
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const captured = captureConsoleLog()
  try {
    await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
  } finally {
    captured.restore()
  }
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(captured.lines.join("\n")).toContain("Todo reminder skipped for ses_hook:")
})

test("nudge hook with a malformed nudge file logs and skips without failing the model request", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
  await mkdir(sessionPath, { recursive: true })
  const path: string = join(sessionPath, "nudge.json")
  await writeFile(path, "{not json", "utf8")
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const captured = captureConsoleLog()
  try {
    await runPluginWithConfig(host, nudgeHookConfig("soft", 1), host.dispatchContext(event))
  } finally {
    captured.restore()
  }
  expect(event.system).toHaveLength(1)
  expect(messages).toHaveLength(5)
  expect(nudgeReminders(messages)).toHaveLength(0)
  expect(captured.lines.join("\n")).toContain("Todo reminder skipped for ses_hook:")
  expect(captured.lines.join("\n")).toContain("Invalid nudge state")
  expect(await readFile(path, "utf8")).toBe("{not json")
})

test("todoread and its alias still succeed when nudge.json is corrupt", async (): Promise<void> => {
  for (const name of ["todoread", "todo_read"] as const) {
    const directory: string = await temporary()
    const session: Session.Info = sessionInfo(directory, [baseAllow], "ses_hook")
    const agent: Agent.Info = agentInfo([baseAllow])
    const host: TodoHost = sessionHost(directory, session, agent)
    const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
    await mkdir(sessionPath, { recursive: true })
    await writeFile(join(sessionPath, "todo.txt"), "(A) Alpha\n", "utf8")
    const path: string = join(sessionPath, "nudge.json")
    await writeFile(path, "{not json", "utf8")
    const context: Tool.Context = toolContext(session.id, agent.id)
    const captured = captureConsoleLog()
    try {
      const outcome = await runPluginWithConfig(
        host,
        nudgeHookConfig("soft", 5),
        callTool(host, name, {}, context),
      )
      const result = expectSuccess(outcome)
      expect(snapshotOf(result).todos).toEqual(
        Schema.decodeUnknownSync(Todos)([{
          content: "Alpha",
          status: "pending",
          priority: "high",
        }]),
      )
    } finally {
      captured.restore()
    }
    expect(captured.lines.join("\n"), name).toContain("Todo read marker not saved for ses_hook:")
    expect(await readFile(path, "utf8"), name).toBe("{not json")
  }
})

type RpcRead = (
  input: { readonly sessionID: Session.ID },
  context: unknown,
) => Effect.Effect<Snapshot, unknown>

test("the registered RPC read returns the snapshot without touching the nudge cadence", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [baseAllow], "ses_hook")
  const agent: Agent.Info = agentInfo([baseAllow])
  const host: TodoHost = sessionHost(directory, session, agent)
  const sessionPath: string = join(directory, ".agents", "sessions", "ses_hook")
  await mkdir(sessionPath, { recursive: true })
  await writeFile(join(sessionPath, "todo.txt"), "(A) Alpha\n", "utf8")
  const path: string = join(sessionPath, "nudge.json")
  const cadence = JSON.stringify({ request: 3, frame: "tail", readAt: 1, fireAt: 2, emitted: 1 })
  await writeFile(path, cadence, "utf8")
  const snapshot = await runPluginWithConfig(
    host,
    nudgeHookConfig("soft", 5),
    Effect.gen(function*(): Effect.fn.Return<Snapshot, never> {
      const handlers = host.rpcHandlers() as { readonly read: RpcRead }
      return yield* handlers.read({ sessionID: session.id }, {}).pipe(
        Effect.catch((error: unknown): Effect.Effect<never> =>
          Effect.die(new Error(`RPC read failed: ${String(error)}`))
        ),
      )
    }),
  )
  expect(snapshot.todos).toEqual(
    Schema.decodeUnknownSync(Todos)([{ content: "Alpha", status: "pending", priority: "high" }]),
  )
  expect(snapshot.path).toBe(join(sessionPath, "todo.txt"))
  expect(await readFile(path, "utf8")).toBe(cadence)
})

test("nudge hook records no emission when delivery is skipped", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const config: TodoConfig = nudgeHookConfig("soft", 1)
  const pending: NudgeHookMessages = nudgeHookHistory(4, true)
  const pendingEvent: SessionContext = sessionContext([], bothTodoTools(), pending)
  await runPluginWithConfig(host, config, host.dispatchContext(pendingEvent))
  expect(pending).toHaveLength(5)
  expect(nudgeReminders(pending)).toHaveLength(0)
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, fireAt: 0, emitted: 0 })
  await runPluginWithConfig(host, config, host.dispatchContext(pendingEvent))
  expect(pending).toHaveLength(5)
  expect(nudgeReminders(pending)).toHaveLength(0)
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, fireAt: 0, emitted: 0 })
})

test("nudge hook never resets the phase on a todowrite", async (): Promise<void> => {
  const directory: string = await temporary()
  const session: Session.Info = sessionInfo(directory, [baseAllow], "ses_hook")
  const agent: Agent.Info = agentInfo([baseAllow])
  const host: TodoHost = sessionHost(directory, session, agent)
  const config: TodoConfig = nudgeHookConfig("soft", 5)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const context: Tool.Context = toolContext(session.id, agent.id)
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  const written = await runPluginWithConfig(
    host,
    config,
    callTool(host, "todowrite", {
      previous: [],
      todos: [{ content: "Task", status: "pending", priority: "high" }],
    }, context),
  )
  expectSuccess(written)
  for (let index = 0; index < 3; index += 1) {
    messages.push(nudgeHookAssistant(`later ${index}`))
    await runPluginWithConfig(host, config, host.dispatchContext(event))
    expect(nudgeReminders(messages), `request ${index + 2}`).toHaveLength(0)
  }
  messages.push(nudgeHookAssistant("due"))
  await runPluginWithConfig(host, config, host.dispatchContext(event))
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_5_1")
  expect(await readNudgeFile(directory)).toMatchObject({ readAt: 0 })
})

test("nudge hook same-request re-fire reuses the emission id and is byte-identical", async (): Promise<void> => {
  const directory: string = await temporary()
  const host: TodoHost = nudgeHookHost(directory)
  const messages: NudgeHookMessages = nudgeHookHistory(4)
  const event: SessionContext = sessionContext([], bothTodoTools(), messages)
  const config: TodoConfig = nudgeHookConfig("soft", 1)
  await runPluginWithConfig(
    host,
    config,
    Effect.gen(function*(): Effect.fn.Return<void, never> {
      yield* host.dispatchContext(event)
      const first: string = JSON.stringify(messages)
      yield* host.dispatchContext(event)
      expect(JSON.stringify(messages)).toBe(first)
    }),
  )
  expect(messages).toHaveLength(6)
  expect(nudgeReminders(messages)).toHaveLength(1)
  expect(messages.at(-1)?.id).toBe("msg_session_todo_nudge_ses_hook_1_1")
  expect(await readNudgeFile(directory)).toMatchObject({ request: 1, emitted: 1, fireAt: 1 })
})
