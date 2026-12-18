import { parseArgs } from "node:util"

const apiOptions = {
  hostname: { type: "string" },
  method: { type: "string", short: "X" },
  header: { type: "string", short: "H", multiple: true },
  field: { type: "string", short: "F", multiple: true },
  "raw-field": { type: "string", short: "f", multiple: true },
  input: { type: "string" },
  include: { type: "boolean", short: "i" },
  silent: { type: "boolean" },
  paginate: { type: "boolean" },
  slurp: { type: "boolean" },
  jq: { type: "string", short: "q" },
} as const

const apiConfig = { options: apiOptions, allowPositionals: true } as const
type ApiArguments = ReturnType<typeof parseArgs<typeof apiConfig>>
export type ApiFlags = ApiArguments["values"]

export function parseApiFlags(args: string[]): ApiArguments {
  return parseArgs({ ...apiConfig, args })
}

export function apiMethod(flags: ApiFlags): string {
  return (
    flags.method?.toUpperCase() ??
    (flags.field || flags["raw-field"] || flags.input ? "POST" : "GET")
  )
}

/** Read the endpoint without mistaking a filter, field or header value for a repository. */
export function githubApiTarget(args: string[]): { endpoint: string; flags: ApiFlags } | undefined {
  if (args[0] !== "api") return undefined
  try {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      options: {
        ...apiOptions,
        cache: { type: "string" },
        preview: { type: "string", short: "p", multiple: true },
        template: { type: "string", short: "t" },
        verbose: { type: "boolean" },
      },
      allowPositionals: true,
    })
    return positionals.length === 1 ? { endpoint: positionals[0]!, flags: values } : undefined
  } catch {
    return undefined
  }
}

/** Only cache a known GET. Flags unsupported by the native client can still
 * be used through gh, without implicitly applying a cache to a write. */
export function isReadOnlyGhApiArgs(args: string[]): boolean {
  const api = githubApiTarget(args)
  return !!api && apiMethod(api.flags) === "GET" && !api.flags.input
}

/** The daemon query cache only serves reads used by hooks. */
export function isGithubReadQuery(args: string[]): boolean {
  if (args[0] === "api") return isReadOnlyGhApiArgs(args)
  return (
    /^(?:issue|pr|run|label|repo|release|workflow)$/.test(args[0] ?? "") &&
    (args[1] === "list" || args[1] === "view")
  )
}
