import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

/**
 * Delivery side for the automatic TODO reminder.
 *
 * Both values deliver a separate synthetic user message. Folding a reminder
 * into a real user message is no longer supported: the compress plugin's
 * exclusion contract requires every nudge to be its own message. `"strong"` is
 * retained only so existing configurations keep loading.
 */
export type NudgeForce = "soft" | "strong"

/** Automatic TODO reminder settings. */
export interface NudgeConfig {
  /** When `false`, no reminder is ever injected. Defaults to `true`. */
  readonly enabled: boolean
  /**
   * Retained for configuration compatibility; both values now insert a
   * separate synthetic user message. `"strong"` logs a deprecation warning.
   * Defaults to `"soft"`.
   */
  readonly force: NudgeForce
  /**
   * Deliver a reminder on every Nth model request (including tool-loop steps
   * within one user turn). Defaults to `5`; must be a positive safe integer.
   */
  readonly interval: number
}

/**
 * Plugin configuration, read from `todo.config.json` in the plugin's own
 * directory (the package root, next to `index.ts`).
 */
export interface TodoConfig {
  /**
   * When `true` (the default), the plugin also exposes `todo.write`/`todo.read`
   * in the Code Mode catalog and appends Code Mode guidance to the injected
   * instructions. When `false`, only the native `todowrite`/`todoread` tools are
   * registered and no Code Mode guidance is injected.
   */
  readonly codeMode: boolean
  /**
   * Maximum number of todos allowed to be `in_progress` at once.
   *
   * Defaults to `1`. `0` means unlimited. Any other value must be a
   * non-negative safe integer; invalid values are ignored with a warning so a
   * bad setting cannot prevent the plugin from loading.
   */
  readonly maxInProgress: number
  /**
   * Automatic reminder settings. Optional so an explicit `registerWithConfig`
   * caller keeps the previous shape; `loadConfig` always resolves it.
   */
  readonly nudge?: NudgeConfig
}

const ConfigFile = Schema.Struct({
  codeMode: Schema.optional(Schema.Boolean),
  maxInProgress: Schema.optional(Schema.Unknown),
  nudgeEnabled: Schema.optional(Schema.Unknown),
  nudgeForce: Schema.optional(Schema.Unknown),
  nudgeInterval: Schema.optional(Schema.Unknown),
})

const configPath: string = fileURLToPath(new URL("../todo.config.json", import.meta.url))

export const defaultNudge: NudgeConfig = Object.freeze({
  enabled: true,
  force: "soft",
  interval: 5,
})

const defaultConfig: TodoConfig = { codeMode: true, maxInProgress: 1, nudge: defaultNudge }

const missing = (error: unknown): boolean =>
  Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))(error)

export type ParsedConfig =
  | {
    readonly _tag: "parsed"
    readonly config: TodoConfig
    readonly warnings: ReadonlyArray<string>
  }
  | { readonly _tag: "invalid"; readonly error: unknown }

const isLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const isInterval = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1

const invalid = (key: string, value: unknown, fallback: unknown): string =>
  `Ignoring invalid ${key} ${String(value)} in ${configPath}; using ${String(fallback)}`

/**
 * Parses raw `todo.config.json` text.
 *
 * Exposed for tests: `loadConfig` adds file IO and warning logging around it.
 * Missing keys fall back to `{ codeMode: true, maxInProgress: 1, nudge: defaultNudge }`,
 * a UTF-8 BOM is tolerated, and `invalid` means the file itself could not be
 * decoded. Invalid per-field values are reported as warnings and fall back
 * without changing the other fields.
 */
export const parseConfigText = (text: string): ParsedConfig => {
  try {
    // Windows editors may save JSON with a byte order mark, which JSON.parse rejects.
    const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ""))
    const decoded: typeof ConfigFile.Type = Schema.decodeUnknownSync(ConfigFile)(raw)
    const warnings: string[] = []
    if (typeof raw === "object" && raw !== null && Object.hasOwn(raw, "nudge")) {
      warnings.push(
        `Ignoring unsupported nested "nudge" in ${configPath}; `
          + `use nudgeEnabled, nudgeForce, and nudgeInterval`,
      )
    }
    let maxInProgress: number = defaultConfig.maxInProgress
    if (decoded.maxInProgress !== undefined) {
      if (isLimit(decoded.maxInProgress)) {
        maxInProgress = decoded.maxInProgress
      } else {
        warnings.push(invalid("maxInProgress", decoded.maxInProgress, defaultConfig.maxInProgress))
      }
    }
    let nudge: NudgeConfig = defaultNudge
    if (decoded.nudgeEnabled !== undefined && typeof decoded.nudgeEnabled !== "boolean") {
      warnings.push(invalid("nudgeEnabled", decoded.nudgeEnabled, defaultNudge.enabled))
    } else if (decoded.nudgeEnabled !== undefined) {
      nudge = { ...nudge, enabled: decoded.nudgeEnabled }
    }
    if (
      decoded.nudgeForce !== undefined
      && decoded.nudgeForce !== "soft"
      && decoded.nudgeForce !== "strong"
    ) {
      warnings.push(invalid("nudgeForce", decoded.nudgeForce, defaultNudge.force))
    } else if (decoded.nudgeForce !== undefined) {
      if (decoded.nudgeForce === "strong") {
        warnings.push(
          `nudgeForce "strong" is deprecated in ${configPath}; `
            + `every reminder is now a separate user message (same as "soft")`,
        )
      }
      nudge = { ...nudge, force: decoded.nudgeForce }
    }
    if (decoded.nudgeInterval !== undefined && !isInterval(decoded.nudgeInterval)) {
      warnings.push(invalid("nudgeInterval", decoded.nudgeInterval, defaultNudge.interval))
    } else if (decoded.nudgeInterval !== undefined) {
      nudge = { ...nudge, interval: decoded.nudgeInterval }
    }
    return {
      _tag: "parsed",
      config: { codeMode: decoded.codeMode ?? defaultConfig.codeMode, maxInProgress, nudge },
      warnings,
    }
  } catch (error) {
    return { _tag: "invalid", error }
  }
}

const fallbackMessage = (reason: string): string =>
  `${reason} at ${configPath}; falling back to `
  + `codeMode: ${defaultConfig.codeMode}, maxInProgress: ${defaultConfig.maxInProgress}, `
  + `nudge: ${JSON.stringify(defaultNudge)}`

type ConfigRead =
  | { readonly _tag: "text"; readonly text: string }
  | { readonly _tag: "missing" }
  | { readonly _tag: "unreadable"; readonly error: unknown }

const readConfigFile: Effect.Effect<ConfigRead> = Effect.tryPromise({
  try: async (): Promise<string> => readFile(configPath, "utf8"),
  catch: (error): unknown => error,
}).pipe(
  Effect.match({
    onFailure: (error): ConfigRead =>
      missing(error) ? { _tag: "missing" } : { _tag: "unreadable", error },
    onSuccess: (text): ConfigRead => ({ _tag: "text", text }),
  }),
)

/**
 * Loads the plugin configuration.
 *
 * A missing file silently keeps the defaults. An unreadable or malformed file
 * logs a warning and also keeps the defaults, so a bad config cannot prevent
 * the plugin from loading.
 */
export const loadConfig: Effect.Effect<TodoConfig> = Effect.gen(function*(): Effect.fn.Return<
  TodoConfig
> {
  const read: ConfigRead = yield* readConfigFile
  if (read._tag === "missing") return defaultConfig
  if (read._tag === "unreadable") {
    yield* Effect.logWarning(
      fallbackMessage("Ignoring unreadable todo configuration"),
      read.error,
    )
    return defaultConfig
  }
  const parsed: ParsedConfig = parseConfigText(read.text)
  if (parsed._tag === "invalid") {
    yield* Effect.logWarning(fallbackMessage("Ignoring invalid todo configuration"), parsed.error)
    return defaultConfig
  }
  for (const warning of parsed.warnings) {
    yield* Effect.logWarning(warning)
  }
  return parsed.config
})
