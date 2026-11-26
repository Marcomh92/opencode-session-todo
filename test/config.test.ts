import { expect, test } from "bun:test"
import { parseConfigText, type ParsedConfig } from "../src/config.ts"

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
