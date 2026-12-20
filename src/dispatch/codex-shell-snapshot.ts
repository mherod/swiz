import { join } from "node:path"

// Codex saves environment variables, sources this thread's snapshot, restores
// variables and execs a shell. Never discard an arbitrary prefix ending in exec.
// Match only the generated setup statements, with simple variable reads only.
const SETUP_LINES = [
  /^__CODEX_SNAPSHOT_\w+="VAR"$/,
  /^case "VAR" in$/,
  /^(?:CODEX_PROXY_GIT_SSH_COMMAND=1\\ )?\*\) __CODEX_SNAPSHOT_PROXY_GIT_SSH_COMMAND_\w+=1? ;;$/,
  /^(?:esac|else|fi|unset GIT_SSH_COMMAND|export GIT_SSH_COMMAND="VAR")$/,
  /^(?:if|elif) \[ -[nz] "VAR" \](?: \|\| \[ -n "VAR" \])?; then$/,
  /^if \[ -z "VAR" \] \|\| \[ "VAR" != "VAR" \]; then export (\w+)="VAR"; else export \1; fi$/,
  /^else builtin unset (\w+) 2>\/dev\/null \|\| command unset \1; fi$/,
  /^builtin unset (__CODEX_SNAPSHOT_\w+ __CODEX_SNAPSHOT_\w+) 2>\/dev\/null \|\| command unset \1$/,
  /^if \[ -n "VAR" \]; then export PATH='(\/[^']+\/codex-path)':"VAR"; else export PATH='\1'; fi$/,
]

function isSetupLine(line: string): boolean {
  if (!line) return true
  const shape = line.replace(/\$(?:\{\w+(?:\+x|:-|-)?\}|\w+)/g, "VAR")
  return SETUP_LINES.some((pattern) => pattern.test(shape))
}

function isThreadSnapshot(line: string): boolean {
  const match = /^if \. '([^']+)\.\d+\.sh' >\/dev\/null 2>&1; then :; fi$/.exec(line)
  if (!match) return false
  const { CODEX_HOME, HOME, CODEX_THREAD_ID } = process.env
  const home = CODEX_HOME || (HOME && join(HOME, ".codex"))
  if (!home || !CODEX_THREAD_ID) return false
  return match[1] === join(home, "shell_snapshots", CODEX_THREAD_ID)
}

/** Return the literal inner request, or the original text for normal resource checks. */
export function unwrapCodexSnapshot(request: string): string {
  if (!request.startsWith("__CODEX_SNAPSHOT_OVERRIDE_SET_0=")) return request
  const start = request.indexOf("\n\nexec ")
  if (start < 0) return request
  const setup = request.slice(0, start).split("\n")
  const source = setup.findIndex(isThreadSnapshot)
  if (source < 0 || !setup.every((line, i) => i === source || isSetupLine(line.trim()))) {
    return request
  }
  const exec = request.slice(start + 2)
  const match = /^exec '\/(?:usr\/)?bin\/(?:bash|zsh|sh)' -c '([\s\S]*)'$/.exec(exec)
  if (!match) return request
  // Only POSIX single-quoted data and the two common escapes for a literal quote.
  const pieces = match[1]!.split(/'\\''|'"'"'/)
  return pieces.some((part) => part.includes("'")) ? request : pieces.join("'")
}
