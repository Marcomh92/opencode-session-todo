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

test("todoInstructions without codeMode joins write, read, and lifecycle blocks in order", (): void => {
  expect(todoInstructions(false, 1)).toBe(
    `${TodoWriteInstructions}\n\n${TodoReadInstructions}\n\n${TodoLifecycleInstructions}`,
  )
})

test("todoInstructions with codeMode appends the Code Mode block", (): void => {
  expect(todoInstructions(true, 1)).toBe(
    `${TodoWriteInstructions}\n\n${TodoReadInstructions}\n\n${TodoLifecycleInstructions}\n\n${TodoCodeModeInstructions}`,
  )
})

test("todoInstructions without codeMode and unlimited limit carries the unlimited clause", (): void => {
  const instructions: string = todoInstructions(false, 0)
  expect(instructions).toContain("You MAY keep multiple tasks in_progress; there is no limit.")
  expect(instructions).not.toContain(TodoCodeModeInstructions)
})
