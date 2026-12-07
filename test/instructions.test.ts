import { expect, test } from "bun:test"
import {
  TodoCodeModeInstructions,
  todoInstructions,
  TodoLifecycleInstructions,
  todoLifecycleInstructions,
  TodoReadInstructions,
  TodoWriteInstructions,
} from "../src/instructions.ts"

test("todoLifecycleInstructions with limit 1 returns the legacy block unchanged", (): void => {
  expect(todoLifecycleInstructions(1)).toBe(TodoLifecycleInstructions)
})

test("the legacy lifecycle block states the default concurrency rule", (): void => {
  expect(TodoLifecycleInstructions).toContain("You MUST keep at most one task in_progress.")
})

test("todoLifecycleInstructions with limit 0 allows unlimited in_progress", (): void => {
  expect(todoLifecycleInstructions(0)).toBe(
    TodoLifecycleInstructions.replace(
      "You MUST keep at most one task in_progress.",
      "You MAY keep multiple tasks in_progress; there is no limit.",
    ),
  )
  expect(todoLifecycleInstructions(0)).not.toContain("at most one task in_progress")
})

test("todoLifecycleInstructions with limit 2 states the configured limit", (): void => {
  expect(todoLifecycleInstructions(2)).toBe(
    TodoLifecycleInstructions.replace(
      "You MUST keep at most one task in_progress.",
      "You MUST keep at most 2 tasks in_progress.",
    ),
  )
  expect(todoLifecycleInstructions(2)).not.toContain("at most one task in_progress")
})

test("todoInstructions without codeMode joins write and read blocks in order", (): void => {
  expect(todoInstructions(false)).toBe(`${TodoWriteInstructions}\n\n${TodoReadInstructions}`)
})

test("todoInstructions with codeMode appends the Code Mode block", (): void => {
  expect(todoInstructions(true)).toBe(
    `${TodoWriteInstructions}\n\n${TodoReadInstructions}\n\n${TodoCodeModeInstructions}`,
  )
})

test("todoInstructions carries no lifecycle block in either codeMode", (): void => {
  const unlimitedClause = "You MAY keep multiple tasks in_progress; there is no limit."
  const singleClause = "You MUST keep at most one task in_progress."
  for (const codeMode of [false, true]) {
    const instructions: string = todoInstructions(codeMode)
    expect(instructions).not.toContain("### TODO lifecycle")
    expect(instructions).not.toContain(singleClause)
    expect(instructions).not.toContain(unlimitedClause)
  }
  expect(todoInstructions(false)).not.toContain(TodoCodeModeInstructions)
})
