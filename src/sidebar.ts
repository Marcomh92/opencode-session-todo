import { Effect, Schema } from "effect"
import type { Todo, Todos } from "./model.ts"

export const SidebarLimit = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("TodoSidebarLimit"),
)
export type SidebarLimit = typeof SidebarLimit.Type

export const SidebarOptions = Schema.Struct({
  sidebarLimit: SidebarLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
})

export type TodoProjection =
  | { readonly kind: "all"; readonly items: readonly Todo[]; readonly remaining: number }
  | {
    readonly kind: "limited"
    readonly items: readonly Todo[]
    readonly remaining: number
    readonly total: number
  }

const incomplete = (todo: Todo): boolean =>
  todo.status === "pending" || todo.status === "in_progress"

/**
 * Projects the list for the sidebar.
 *
 * In limited mode, all `in_progress` items come first (original order), then
 * pending items (original order), capped at the limit; `remaining` still counts
 * every incomplete item. Full mode returns the stored order unchanged.
 */
export const projectTodos = (todos: Todos, mode: "full" | SidebarLimit): TodoProjection => {
  if (mode === "full" || todos.length <= mode) {
    return {
      kind: "all",
      items: todos,
      remaining: todos.reduce((count, todo): number => count + Number(incomplete(todo)), 0),
    }
  }
  let remaining: number = 0
  const active: Todo[] = []
  const pending: Todo[] = []
  for (const todo of todos) {
    if (!incomplete(todo)) continue
    remaining += 1
    if (todo.status === "in_progress") active.push(todo)
    else pending.push(todo)
  }
  const items: Todo[] = [...active, ...pending].slice(0, mode)
  return { kind: "limited", items, remaining, total: todos.length }
}
