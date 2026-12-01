/** Recognize Git LFS setup failures without weakening repository enforcement. */
import { basename, join } from "node:path"
import { findGitWorkTree } from "../git-helpers.ts"
import { shellInvocations } from "./dependency-commands.ts"
import { parseGitInvocationTokens } from "./shell-patterns.ts"

const LFS_WRITES = new Set(["install", "fetch", "pull", "push", "checkout", "prune", "dedup"])
const GIT_LFS_OPERATIONS = new Set([
  "add",
  "commit",
  "push",
  "pull",
  "fetch",
  "clone",
  "checkout",
  "switch",
  "worktree",
  "lfs",
])

function gitInvocations(command: string) {
  return shellInvocations(command).flatMap(({ args, env }) => {
    const name = basename(args[0] ?? "")
    if (name === "git-lfs") return [{ globalArgs: [], subcommand: "lfs", args: args.slice(1), env }]
    if (name !== "git") return []
    // This string is parsed, never executed; retain argument boundaries after wrapper removal.
    const parsed = parseGitInvocationTokens(
      ["git", ...args.slice(1)].map((arg) => JSON.stringify(arg)).join(" ")
    )
    return parsed ? [{ ...parsed, env }] : []
  })
}

export const LFS_PREFLIGHT =
  "Git LFS may write object, log and lock-cache data under the shared Git directory even from a linked worktree. Inspect git rev-parse --git-common-dir and git lfs env in the command's target repository. Keep the normal pre-push hook and LFS verification enabled. If the normal command reports a filesystem denial, request only the required shared-path permission and retry that same command; do not disable locksverify, skip LFS or replace managed hooks to clear it."

function changesTarget(command: string, pushes: ReturnType<typeof gitInvocations>): boolean {
  return (
    pushes.some(
      ({ globalArgs, env }) =>
        globalArgs.some((arg) => /^-C|^--(?:git-dir|work-tree)(?:=|$)/.test(arg)) ||
        ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].some((key) => env.has(key))
    ) ||
    shellInvocations(command).some(({ args }) => ["cd", "pushd"].includes(args[0] ?? "")) ||
    /\benv\b[^\n;]*(?:\s-C\b|\s--chdir(?:\s|=))/.test(command)
  )
}

async function hasLfsAttributes(cwd: string): Promise<boolean> {
  const root = findGitWorkTree(cwd)
  if (!root) return false
  try {
    const file = Bun.file(join(root, ".gitattributes"))
    if (!(await file.exists()) || file.size > 1024 * 1024) return false
    return (await file.text())
      .split("\n")
      .some((line) => !line.trimStart().startsWith("#") && /(?:^|\s)filter=lfs(?:\s|$)/.test(line))
  } catch {
    return false
  }
}

/** Advisory only: a writable worktree does not establish access to its shared LFS cache. */
export async function gitLfsPreflightAdvice(command: string, cwd: string): Promise<string[]> {
  const invocations = gitInvocations(command).filter(
    ({ args }) => !args.includes("--help") && !args.includes("--version")
  )
  if (
    invocations.some(
      ({ subcommand, args }) => subcommand === "lfs" && LFS_WRITES.has(args[0] ?? "")
    )
  )
    return [LFS_PREFLIGHT]
  const pushes = invocations.filter(({ subcommand }) => subcommand === "push")
  if (!pushes.length) return []
  // Do not inspect the wrong checkout when Git or the shell changes its target directory.
  if (changesTarget(command, pushes)) return []
  return (await hasLfsAttributes(cwd)) ? [LFS_PREFLIGHT] : []
}

export function gitLfsRecoveryAdvice(command: string, output: string): string[] {
  if (!gitInvocations(command).some(({ subcommand }) => GIT_LFS_OPERATIONS.has(subcommand)))
    return []
  const text = Bun.stripANSI(output).normalize("NFKC")
  const lfsContext = /git[- ]lfs|\blfs\b|smudge/i.test(text)
  if (!lfsContext) return []
  if (
    text
      .split("\n")
      .some(
        (line) =>
          /\blfs\b/i.test(line) &&
          /EACCES|EPERM|permission denied|operation not permitted/i.test(line)
      )
  )
    return [
      "Git LFS hit a filesystem permission denial. Resolve the failing path against git rev-parse --git-common-dir and git lfs env: linked worktrees can write to the main checkout's .git/lfs/cache/locks, objects or logs. Obtain the exact required shared-directory permission when authorized, then retry the unchanged normal Git command with all hooks enabled. A nearby unsupported-locking-API warning does not explain this filesystem failure; do not change lfs.*.locksverify, use GIT_LFS_SKIP_PUSH/GIT_LFS_SKIP_SMUDGE or bypass managed hooks as a repair. Verify the normal push or checkout actually finishes.",
    ]
  if (
    /git-lfs:\s*(?:command )?not found|cannot run git-lfs[^\n]*no such file|['"]lfs['"] is not a git command/i.test(
      text
    )
  )
    return [
      "The required Git LFS executable is unavailable. Check git lfs version in the same environment as the failing Git command, then repair its approved installation or PATH. Preserve repository filters and managed hooks; skipping smudge or pre-push would hide missing LFS content rather than complete setup. Retry the normal command and verify the resulting objects.",
    ]
  if (
    text
      .split("\n")
      .some(
        (line) =>
          /git[- ]lfs|\blfs\b|batch response/i.test(line) &&
          /authentication required|authentication failed|authorization error|401|403|forbidden|unauthorized/i.test(
            line
          )
      )
  )
    return [
      "Git LFS authentication or access failed. Inspect the repository account and LFS endpoint with git lfs env and git lfs logs last, keeping credentials out of shared output. Correct the authorized account/endpoint and retry normally with TLS and hooks intact; disabling lock verification does not grant object access.",
    ]
  if (
    /smudge (?:error|filter.*failed)|filter ['"]lfs['"] failed|object[^\n]*(?:does not exist|not found|missing)|missing[^\n]*object/i.test(
      text
    )
  )
    return [
      "Git LFS could not materialize a required object. Inspect git lfs logs last and the affected pointer/object ID, then restore the object through the repository's authorized LFS source and normal checkout workflow. Verify real file content rather than a remaining pointer. Do not treat GIT_LFS_SKIP_SMUDGE, missing-object tolerance or hook bypasses as a completed repair.",
    ]
  return []
}
