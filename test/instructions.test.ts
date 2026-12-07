import { expect, test } from "bun:test"
import {
  TodoCodeModeInstructions,
  todoInstructions,
  TodoLifecycleInstructions,
  todoLifecycleInstructions,
  TodoReadInstructions,
  TodoWriteInstructions,
} from "../src/instructions.ts"

test("todoLifecycleInstructions with limit 1 returns the default block unchanged", (): void => {
  expect(todoLifecycleInstructions(1)).toBe(TodoLifecycleInstructions)
})

test("the default lifecycle block states the default concurrency rule", (): void => {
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

test("the default lifecycle block carries the workstream expansion bullet", (): void => {
  expect(TodoLifecycleInstructions).toContain(
    "A pending task may stand for a workstream (a group of related tasks).",
  )
  expect(TodoLifecycleInstructions).toContain("You MAY create its subtasks in advance")
  expect(TodoLifecycleInstructions).toContain('each content starting with "- "')
  expect(TodoLifecycleInstructions).toContain(
    "forming a single flat block directly under the parent;",
  )
  expect(TodoLifecycleInstructions).toContain(
    'the first task without a leading "- " ends the group.',
  )
  expect(TodoLifecycleInstructions).toContain(
    "When you start it, mark the parent task in_progress.",
  )
})

test("the default lifecycle block carries the subtask status limit-exemption bullet", (): void => {
  expect(TodoLifecycleInstructions).toContain(
    "Subtasks carry their own statuses but never count toward the in_progress limit \u2014 only top-level tasks count.",
  )
  expect(TodoLifecycleInstructions).toContain("When every subtask is completed or cancelled,")
  expect(TodoLifecycleInstructions).toContain(
    "you MAY remove the subtask lines or keep them as a record,",
  )
  expect(TodoLifecycleInstructions).toContain("and mark the parent completed or cancelled.")
})

test("each subtask bullet appears exactly once in the default lifecycle block", (): void => {
  const occurrences = (text: string, phrase: string): number =>
    text.split(phrase).length - 1
  for (const phrase of [
    "A pending task may stand for a workstream",
    "Subtasks carry their own statuses but never count toward the in_progress limit",
    "When every subtask is completed or cancelled,",
  ]) {
    expect(occurrences(TodoLifecycleInstructions, phrase), `duplicated: ${phrase}`).toBe(1)
  }
})

test("the subtask bullets survive the limit-1, limit-0, and limit-N renderings", (): void => {
  const bullets: ReadonlyArray<string> = [
    "A pending task may stand for a workstream (a group of related tasks).",
    "When you start it, mark the parent task in_progress.",
    "never count toward the in_progress limit \u2014 only top-level tasks count.",
    "When every subtask is completed or cancelled,",
    "you MAY remove the subtask lines or keep them as a record,",
  ]
  for (const limit of [1, 0, 2]) {
    const rendering: string = todoLifecycleInstructions(limit)
    for (const bullet of bullets) {
      expect(rendering, `limit ${limit} missing: ${bullet}`).toContain(bullet)
    }
  }
})
