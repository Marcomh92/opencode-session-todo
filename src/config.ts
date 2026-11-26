import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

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
}

const ConfigFile = Schema.Struct({
  codeMode: Schema.optional(Schema.Boolean),
  maxInProgress: Schema.optional(Schema.Unknown),
})

const configPath: string = fileURLToPath(new URL("../todo.config.json", import.meta.url))

const defaultConfig: TodoConfig = { codeMode: true, maxInProgress: 1 }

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

/**
 * Parses raw `todo.config.json` text.
 *
 * Exposed for tests: `loadConfig` adds file IO and warning logging around it.
 * Missing keys fall back to `{ codeMode: true, maxInProgress: 1 }`, a UTF-8 BOM
 * is tolerated, and `invalid` means the file itself could not be decoded. An
 * invalid `maxInProgress` is reported per-field instead: it warns and falls
 * back to `1` without changing `codeMode`.
 */
export const parseConfigText = (text: string): ParsedConfig => {
  try {
    // Windows editors may save JSON with a byte order mark, which JSON.parse rejects.
    const decoded: typeof ConfigFile.Type = Schema.decodeUnknownSync(ConfigFile)(
      JSON.parse(text.replace(/^\uFEFF/, "")),
    )
    const warnings: string[] = []
    let maxInProgress: number = defaultConfig.maxInProgress
    if (decoded.maxInProgress !== undefined) {
      if (isLimit(decoded.maxInProgress)) {
        maxInProgress = decoded.maxInProgress
      } else {
        const value: string = String(decoded.maxInProgress)
        warnings.push(
          `Ignoring invalid maxInProgress ${value} in ${configPath}; `
            + `using ${defaultConfig.maxInProgress}`,
        )
      }
    }
    return {
      _tag: "parsed",
      config: { codeMode: decoded.codeMode ?? defaultConfig.codeMode, maxInProgress },
      warnings,
    }
  } catch (error) {
    return { _tag: "invalid", error }
  }
}

const fallbackMessage = (reason: string): string =>
  `${reason} at ${configPath}; falling back to `
  + `codeMode: ${defaultConfig.codeMode}, maxInProgress: ${defaultConfig.maxInProgress}`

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
