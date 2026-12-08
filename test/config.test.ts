import { expect, test } from "bun:test"
import { defaultNudge, parseConfigText, type ParsedConfig, type TodoConfig } from "../src/config.ts"

const parsedOf = (text: string): Extract<ParsedConfig, { _tag: "parsed" }> => {
  const parsed: ParsedConfig = parseConfigText(text)
  if (parsed._tag !== "parsed") throw new Error(`expected parsed, got invalid: ${text}`)
  return parsed
}

test("parseConfigText with empty object falls back to codeMode true and maxInProgress 1", (): void => {
  const parsed = parsedOf("{}")
  expect(parsed._tag).toBe("parsed")
  expect(parsed.config.codeMode).toBe(true)
  expect(parsed.config.maxInProgress).toBe(1)
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with codeMode false keeps the default limit", (): void => {
  const parsed = parsedOf(`{"codeMode": false}`)
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.maxInProgress).toBe(1)
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with maxInProgress 0 means unlimited", (): void => {
  const parsed = parsedOf(`{"maxInProgress": 0}`)
  expect(parsed.config.codeMode).toBe(true)
  expect(parsed.config.maxInProgress).toBe(0)
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with maxInProgress 2 and codeMode false keeps both values", (): void => {
  const parsed = parsedOf(`{"maxInProgress": 2, "codeMode": false}`)
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.maxInProgress).toBe(2)
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText tolerates a UTF-8 BOM prefix", (): void => {
  const parsed = parsedOf(`\uFEFF{"codeMode": false, "maxInProgress": 2}`)
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.maxInProgress).toBe(2)
  expect(parsed.warnings).toEqual([])
})

const invalidLimits: ReadonlyArray<{ readonly label: string; readonly json: string }> = [
  { label: "negative", json: `{"maxInProgress": -1}` },
  { label: "fractional", json: `{"maxInProgress": 1.5}` },
  { label: "string", json: `{"maxInProgress": "2", "codeMode": false}` },
  { label: "null", json: `{"maxInProgress": null}` },
]

for (const { label, json } of invalidLimits) {
  test(`parseConfigText with ${label} maxInProgress warns once and falls back to 1`, (): void => {
    const parsed = parsedOf(json)
    expect(parsed._tag).toBe("parsed")
    expect(parsed.config.maxInProgress).toBe(1)
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("maxInProgress")
  })
}

test("parseConfigText preserves codeMode false alongside an invalid maxInProgress", (): void => {
  const parsed = parsedOf(`{"maxInProgress": "2", "codeMode": false}`)
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.maxInProgress).toBe(1)
  expect(parsed.warnings).toHaveLength(1)
})

test("parseConfigText with malformed JSON reports invalid with an error", (): void => {
  const parsed: ParsedConfig = parseConfigText("{not json")
  expect(parsed._tag).toBe("invalid")
  if (parsed._tag === "invalid") expect(parsed.error).toBeDefined()
})

test("parseConfigText with a string codeMode reports invalid without a partial config", (): void => {
  const parsed: ParsedConfig = parseConfigText(`{"codeMode": "true"}`)
  expect(parsed._tag).toBe("invalid")
  if (parsed._tag === "invalid") expect(parsed.error).toBeDefined()
})

test("parseConfigText with a string codeMode and an invalid maxInProgress reports invalid", (): void => {
  const parsed: ParsedConfig = parseConfigText(`{"codeMode": "true", "maxInProgress": -1}`)
  expect(parsed._tag).toBe("invalid")
  if (parsed._tag === "invalid") expect(parsed.error).toBeDefined()
})

test("parseConfigText with a full valid nudge config keeps every nudge value", (): void => {
  const parsed = parsedOf(`{"nudgeEnabled": false, "nudgeForce": "strong", "nudgeInterval": 3}`)
  expect(parsed.config.nudge).toEqual({ enabled: false, force: "strong", interval: 3 })
  expect(parsed.warnings).toHaveLength(1)
  expect(parsed.warnings[0]).toContain(`nudgeForce "strong" is deprecated`)
})

test("parseConfigText with explicit valid nudge defaults keeps them without warnings", (): void => {
  const parsed = parsedOf(`{"nudgeEnabled": true, "nudgeForce": "soft", "nudgeInterval": 5}`)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with a minimum interval of 1 keeps it without warnings", (): void => {
  const parsed = parsedOf(`{"nudgeInterval": 1}`)
  expect(parsed.config.nudge?.interval).toBe(1)
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with only nudgeEnabled resolves the other nudge defaults", (): void => {
  const parsed = parsedOf(`{"nudgeEnabled": false}`)
  expect(parsed.config.nudge).toEqual({ enabled: false, force: "soft", interval: 5 })
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with only nudgeForce resolves the other nudge defaults", (): void => {
  const parsed = parsedOf(`{"nudgeForce": "strong"}`)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "strong", interval: 5 })
  expect(parsed.warnings).toHaveLength(1)
  expect(parsed.warnings[0]).toContain(`nudgeForce "strong" is deprecated`)
})

test("parseConfigText with nudgeForce strong warns once that every reminder is a separate message", (): void => {
  const parsed = parsedOf(`{"nudgeForce": "strong"}`)
  expect(parsed.warnings).toHaveLength(1)
  expect(parsed.warnings[0]).toContain("deprecated")
  expect(parsed.warnings[0]).toContain("separate user message")
  expect(parsed.warnings[0]).toContain("same as \"soft\"")
})

test("parseConfigText with nudgeForce soft or the default emits no deprecation warning", (): void => {
  expect(parsedOf(`{"nudgeForce": "soft"}`).warnings).toEqual([])
  expect(parsedOf(`{}`).warnings).toEqual([])
})

test("parseConfigText with only nudgeInterval resolves the other nudge defaults", (): void => {
  const parsed = parsedOf(`{"nudgeInterval": 10}`)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 10 })
  expect(parsed.warnings).toEqual([])
})

const invalidNudgeEnabled: ReadonlyArray<{ readonly label: string; readonly json: string }> = [
  { label: "string", json: `{"nudgeEnabled": "yes"}` },
  { label: "number", json: `{"nudgeEnabled": 1}` },
  { label: "null", json: `{"nudgeEnabled": null}` },
]

for (const { label, json } of invalidNudgeEnabled) {
  test(`parseConfigText with ${label} nudgeEnabled warns once and falls back to true`, (): void => {
    const parsed = parsedOf(json)
    expect(parsed.config.nudge?.enabled).toBe(true)
    expect(parsed.config.nudge?.force).toBe("soft")
    expect(parsed.config.nudge?.interval).toBe(5)
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("nudgeEnabled")
    expect(parsed.warnings[0]).toContain("using true")
  })
}

const invalidNudgeForce: ReadonlyArray<{ readonly label: string; readonly json: string }> = [
  { label: "unknown mode", json: `{"nudgeForce": "urgent"}` },
  { label: "wrong case", json: `{"nudgeForce": "SOFT"}` },
  { label: "boolean", json: `{"nudgeForce": true}` },
  { label: "number", json: `{"nudgeForce": 5}` },
  { label: "null", json: `{"nudgeForce": null}` },
]

for (const { label, json } of invalidNudgeForce) {
  test(`parseConfigText with ${label} nudgeForce warns once and falls back to soft`, (): void => {
    const parsed = parsedOf(json)
    expect(parsed.config.nudge?.force).toBe("soft")
    expect(parsed.config.nudge?.enabled).toBe(true)
    expect(parsed.config.nudge?.interval).toBe(5)
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("nudgeForce")
    expect(parsed.warnings[0]).toContain("using soft")
  })
}

const invalidNudgeInterval: ReadonlyArray<{ readonly label: string; readonly json: string }> = [
  { label: "zero", json: `{"nudgeInterval": 0}` },
  { label: "negative", json: `{"nudgeInterval": -2}` },
  { label: "fractional", json: `{"nudgeInterval": 2.5}` },
  { label: "string", json: `{"nudgeInterval": "5"}` },
  { label: "null", json: `{"nudgeInterval": null}` },
  { label: "above MAX_SAFE_INTEGER", json: `{"nudgeInterval": 9007199254740992}` },
  { label: "large exponent", json: `{"nudgeInterval": 1e21}` },
]

test("parseConfigText with MAX_SAFE_INTEGER nudgeInterval keeps it without warnings", (): void => {
  const parsed = parsedOf(`{"nudgeInterval": 9007199254740991}`)
  expect(parsed.config.nudge?.interval).toBe(Number.MAX_SAFE_INTEGER)
  expect(parsed.warnings).toEqual([])
})

for (const { label, json } of invalidNudgeInterval) {
  test(`parseConfigText with ${label} nudgeInterval warns once and falls back to 5`, (): void => {
    const parsed = parsedOf(json)
    expect(parsed.config.nudge?.interval).toBe(5)
    expect(parsed.config.nudge?.enabled).toBe(true)
    expect(parsed.config.nudge?.force).toBe("soft")
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("nudgeInterval")
    expect(parsed.warnings[0]).toContain("using 5")
  })
}

test("parseConfigText with three invalid nudge fields warns three times and keeps codeMode", (): void => {
  const parsed = parsedOf(
    `{"codeMode": false, "nudgeEnabled": 1, "nudgeForce": "urgent", "nudgeInterval": 0}`,
  )
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(parsed.warnings).toHaveLength(3)
  expect(parsed.warnings.join("\n")).toContain("nudgeEnabled")
  expect(parsed.warnings.join("\n")).toContain("nudgeForce")
  expect(parsed.warnings.join("\n")).toContain("nudgeInterval")
})

test("parseConfigText with an invalid nudge field preserves the valid nudge fields", (): void => {
  const parsed = parsedOf(`{"nudgeEnabled": false, "nudgeForce": "strong", "nudgeInterval": 0}`)
  expect(parsed.config.nudge).toEqual({ enabled: false, force: "strong", interval: 5 })
  expect(parsed.warnings).toHaveLength(2)
  expect(parsed.warnings.join("\n")).toContain("nudgeInterval")
  expect(parsed.warnings.join("\n")).toContain(`nudgeForce "strong" is deprecated`)
})

test("parseConfigText with missing nudge keys resolves the nudge defaults", (): void => {
  const parsed = parsedOf(`{}`)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with codeMode false and no nudge keys still resolves the nudge defaults", (): void => {
  const parsed = parsedOf(`{"codeMode": false}`)
  expect(parsed.config.codeMode).toBe(false)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(parsed.warnings).toEqual([])
})

test("parseConfigText with a nested nudge object warns and keeps the flat defaults", (): void => {
  const parsed = parsedOf(`{"nudge": {"enabled": false}}`)
  expect(parsed.config.nudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(parsed.warnings).toHaveLength(1)
  expect(parsed.warnings[0]).toContain("Ignoring unsupported nested \"nudge\"")
})

test("parseConfigText with a nested nudge object still applies the flat nudge keys", (): void => {
  const parsed = parsedOf(`{"nudge": {"enabled": false}, "nudgeEnabled": false}`)
  expect(parsed.config.nudge).toEqual({ enabled: false, force: "soft", interval: 5 })
  expect(parsed.warnings).toHaveLength(1)
  expect(parsed.warnings[0]).toContain("Ignoring unsupported nested \"nudge\"")
})

test("defaultNudge carries the documented whole-file fallback values", (): void => {
  // loadConfig composes its whole-file fallback (invalid/unreadable file) from
  // these defaults against a fixed package-root path (src/config.ts), so the
  // fallback branch itself is not drivable in-process; this pins the exact
  // nudge fragment that fallback message embeds.
  expect(defaultNudge).toEqual({ enabled: true, force: "soft", interval: 5 })
  expect(JSON.stringify(defaultNudge)).toBe(`{"enabled":true,"force":"soft","interval":5}`)
})

test("TodoConfig nudge stays optional for explicit-config callers", (): void => {
  // Type pin: this literal must compile without a nudge key (enforced by
  // tsc --noEmit); the runtime asserts document the resolved default.
  const explicit: TodoConfig = { codeMode: true, maxInProgress: 1 }
  expect(explicit.nudge).toBeUndefined()
  expect(parsedOf(`{}`).config.nudge).toEqual(defaultNudge)
})
