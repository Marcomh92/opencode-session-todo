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
}

const ConfigFile = Schema.Struct({ codeMode: Schema.optional(Schema.Boolean) })

const configPath: string = fileURLToPath(new URL("../todo.config.json", import.meta.url))

const defaultConfig: TodoConfig = { codeMode: true }

const missing = (error: unknown): boolean =>
  Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))(error)

// Windows editors may save JSON with a byte order mark, which JSON.parse rejects.
const parse = (text: string): TodoConfig | undefined => {
  try {
    const decoded: typeof ConfigFile.Type = Schema.decodeUnknownSync(ConfigFile)(
      JSON.parse(text.replace(/^\uFEFF/, "")),
    )
    return { codeMode: decoded.codeMode ?? defaultConfig.codeMode }
  } catch {
    return undefined
  }
}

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
      `Ignoring unreadable todo configuration at ${configPath}; falling back to codeMode: ${defaultConfig.codeMode}`,
      read.error,
    )
    return defaultConfig
  }
  const config: TodoConfig | undefined = parse(read.text)
  if (config === undefined) {
    yield* Effect.logWarning(
      `Ignoring invalid todo configuration at ${configPath}; falling back to codeMode: ${defaultConfig.codeMode}`,
    )
    return defaultConfig
  }
  return config
})
