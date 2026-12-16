import { quotePosixShellArg } from "./shell-patterns.ts"

// Keep strings, comments and regex literals opaque. These snippets are untrusted tool input.
const TOKEN_RE =
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|#[^\r\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/(?:\\.|[^/\\\r\n])+\/[a-z]*|[$\w]+|[^\s]/g

function literal(token?: string): string | null {
  if (!token) return null
  if (token.startsWith("`")) return token.includes("${") ? null : token.slice(1, -1)
  if (!/^["']/.test(token)) return null
  try {
    const value = Bun.JSON5.parse(token)
    return typeof value === "string" ? value : null
  } catch {
    return null
  }
}

function literalArgv(tokens: string[], start: number, prefix: string[] = []): string | null {
  if (tokens[start] !== "[") return null
  const words = [...prefix]
  let i = start + 1
  while (tokens[i] !== "]") {
    const word = literal(tokens[i++])
    if (word === null) return null
    words.push(word)
    if (tokens[i] === ",") i++
    else if (tokens[i] !== "]") return null
  }
  if (![",", ")", "}"].includes(tokens[i + 1] ?? "")) return null
  return words.map(quotePosixShellArg).join(" ")
}

/** Only the outer options object's literal cmd field supplies the executable. */
function bunCommand(tokens: string[], start: number): string | null {
  if (tokens[start] !== "{") return literalArgv(tokens, start)
  let depth = 1
  for (let i = start + 1; i < tokens.length && depth; i++) {
    const token = tokens[i]!
    if (depth === 1 && tokens[i + 1] === ":" && (token === "cmd" || literal(token) === "cmd")) {
      return literalArgv(tokens, i + 2)
    }
    if ("{[(".includes(token)) depth++
    if ("}])".includes(token)) depth--
  }
  return null
}

function receiver(tokens: string[], index: number): string {
  if (tokens[index - 1] !== ".") return ""
  if (tokens[index - 2] === ")" && tokens[index - 5] === "require") {
    const moduleName = literal(tokens[index - 3])
    return moduleName === "node:child_process" || moduleName === "child_process" ? "cp" : "other"
  }
  return tokens[index - 3] === "." ? "other" : (tokens[index - 2] ?? "other")
}

function nodeCommand(tokens: string[], start: number, method: string): string | null {
  const first = literal(tokens[start])
  if (!first || ![",", ")"].includes(tokens[start + 1] ?? "")) return null
  if (method === "exec" || method === "execSync") return first
  const args = tokens[start + 2]
  if (tokens[start + 1] === ")" || args === "{") return quotePosixShellArg(first)
  return literalArgv(tokens, start + 2, [first])
}

const NODE_RECEIVERS = new Set(["", "child_process", "childProcess", "cp"])
const NODE_METHOD_RE = /^(?:exec(?:File)?|spawn)(?:Sync)?$/

function shellTemplate(owner: string, token?: string): string | null {
  if (owner !== "" && owner !== "Bun") return null
  return token?.startsWith("`") ? literal(token) : null
}

function commandAt(tokens: string[], index: number): string | null {
  const method = tokens[index]!
  const owner = receiver(tokens, index)
  if (method === "$") return shellTemplate(owner, tokens[index + 1])
  const start = index + 2
  const call = `${owner}.${method}`
  if (call === "Bun.spawn" || call === "Bun.spawnSync") return bunCommand(tokens, start)
  if (call === "subprocess.run") return literalArgv(tokens, start)
  if (call === "os.system") return nodeCommand(tokens, start, "exec")
  if (!NODE_RECEIVERS.has(owner) || !NODE_METHOD_RE.test(method)) return null
  return nodeCommand(tokens, start, method)
}

/** Extract literal child-process calls from inline scripts without evaluating the code. */
export function extractInlineShellCommands(code: string): string[] {
  const tokens = (code.match(TOKEN_RE) ?? []).filter((token) => !/^(?:\/\/|\/\*|#)/.test(token))
  const commands: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i + 1] !== "(" && tokens[i] !== "$") continue
    const command = commandAt(tokens, i)
    if (command) commands.push(command)
  }
  return commands
}
