// Extensions and user-defined aliases can execute arbitrary commands when
// passed --help. Only recognise unambiguous help for built-in gh commands.
const builtins = new Set([
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "codespace",
  "completion",
  "config",
  "extension",
  "gist",
  "gpg-key",
  "issue",
  "label",
  "org",
  "pr",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "ssh-key",
  "status",
  "variable",
  "workflow",
])

/** Local gh operations don't need an account lookup or a quota bootstrap. */
export function isLocalGhCommand(args: string[]): boolean {
  const [command, subcommand] = args
  if (!command) return false
  if (["help", "version", "licenses", "completion"].includes(command)) return true
  if (command === "alias" && subcommand === "list") return true
  if (command === "config" && ["get", "list"].includes(subcommand ?? "")) return true
  if (args.length === 1) return ["--version", "--help", "-h"].includes(command)
  return isBuiltinHelp(command, args)
}

// A flag value or a positional after -- can literally be "--help".
function isBuiltinHelp(command: string, args: string[]): boolean {
  return (
    builtins.has(command) &&
    args.at(-1) === "--help" &&
    args.slice(1, -1).every((arg) => /^[a-z][\w-]*$/.test(arg))
  )
}
