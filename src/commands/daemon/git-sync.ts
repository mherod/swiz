import { readdir } from "node:fs/promises"
import { gitEnv } from "../../git/client.ts"
import { canonicalizePath } from "../../project-identity.ts"
import { getProjectSettingsPath, readProjectSettings } from "../../settings.ts"
import { worktreeOperation } from "../../utils/git-worktree-state.ts"
import { spawnWithTimeout } from "../../utils/process-utils.ts"

type RunGit = (args: string[]) => Promise<string>
type GitSyncResult = "skipped" | "fetched" | "diverged" | "busy" | "changed" | "fast-forwarded"

function backgroundGit(cwd: string, signal: AbortSignal, spawn: typeof spawnWithTimeout): RunGit {
  const env = {
    ...gitEnv(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_REFLOG_ACTION: "swiz daemon",
  }
  return async (args) => {
    signal.throwIfAborted()
    // Once Git starts changing files, let it finish even if the project is evicted.
    const merging = args[0] === "merge"
    const result = await spawn(
      [
        "git",
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "submodule.recurse=false",
        ...args,
      ],
      {
        cwd,
        env,
        signal: merging ? undefined : signal,
        killProcessGroup: true,
        timeoutMs: merging ? 120_000 : 30_000,
      }
    )
    // Git diagnostics can contain credentials embedded in a remote URL.
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.aborted ||
      (args[0] === "status" && result.stderr)
    ) {
      throw new Error(`Background Git ${args[0]} failed`)
    }
    return result.stdout
  }
}

/** Capture the branch identity as well as its tip. A switch can leave the same commit checked out. */
async function currentBranch(git: RunGit) {
  const refs = await git([
    "for-each-ref",
    "--format=%(HEAD)%00%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
    "refs/heads/",
  ])
  const row = refs.split("\n").find((line) => line.startsWith("*\0"))
  if (!row) return null
  const [, , head, remote, source, upstream] = row.split("\0")
  return { row, head, remote, source, upstream }
}

type Branch = NonNullable<Awaited<ReturnType<typeof currentBranch>>>

async function fetchRemote(git: RunGit, preferred?: string) {
  const remotes = (await git(["remote"])).split("\n").filter(Boolean)
  if (preferred && remotes.includes(preferred)) return preferred
  if (remotes.includes("origin")) return "origin"
  return remotes.length === 1 ? remotes[0] : undefined
}

/** Only update remote-tracking refs. Never apply a mirror refspec to local branches or tags. */
async function fetchBranches(git: RunGit, remote: string) {
  const specs = (await git(["config", "--null", "--get-all", `remote.${remote}.fetch`]))
    .split("\0")
    .filter(Boolean)
    .filter((spec) => spec.startsWith("^") || spec.split(":")[1]?.startsWith("refs/remotes/"))
  if (!specs.some((spec) => !spec.startsWith("^"))) return null
  return git([
    "fetch",
    "--porcelain",
    "--verbose",
    "--atomic",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
    "--no-tags",
    "--no-prune",
    "--refmap=",
    "--",
    remote,
    ...specs,
  ])
}

/** A deleted remote branch can leave a stale tracking ref. Demand a tip from this fetch. */
function fetchedTip(output: string, branch: Branch, remote: string): string | undefined {
  if (branch.remote !== remote || !branch.source?.startsWith("refs/heads/")) return
  if (!branch.upstream?.startsWith("refs/remotes/")) return
  for (const line of output.split("\n")) {
    // The first character is a space for a fast-forward, '=' for an unchanged ref.
    const [, oid, ref] = line.slice(2).split(" ")
    if (ref === branch.upstream && oid && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) return oid
  }
  return
}

async function cleanCheckout(git: RunGit, gitDir: string): Promise<boolean> {
  const files = await readdir(gitDir)
  if (worktreeOperation(files) || files.some((name) => name.endsWith(".lock"))) return false
  // Status can miss edits hidden by assume-unchanged or skip-worktree flags.
  const entries = await git(["ls-files", "-v", "-z"])
  // A checked-in config must not opt a new clone into automatic checkout changes.
  if (
    entries
      .split("\0")
      .some((entry) => /^[a-zS] /.test(entry) || /^H \.swiz\/config\.json$/i.test(entry))
  )
    return false
  const status = await git([
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ])
  return status === ""
}

async function optedIn(cwd: string): Promise<boolean> {
  // The opt-in belongs to this checkout. Do not follow a symlink to another project's settings.
  const path = getProjectSettingsPath(cwd)
  if (canonicalizePath(path) !== path) return false
  return (await readProjectSettings(cwd, { strict: true }))?.autoPull === true
}

async function fastForward(git: RunGit, cwd: string, gitDir: string, branch: Branch, tip: string) {
  if (!branch.head || branch.head === tip) return "fetched"
  if (!(await optedIn(cwd))) return "fetched"
  if ((await git(["merge-base", branch.head, tip])).trim() !== branch.head) return "diverged"
  if (!(await cleanCheckout(git, gitDir))) return "busy"
  if ((await currentBranch(git))?.row !== branch.row) return "changed"
  if ((await git(["rev-parse", "--verify", branch.upstream!])).trim() !== tip) return "changed"
  if (!(await optedIn(cwd))) return "fetched"
  await git([
    "merge",
    "--ff-only",
    "--no-autostash",
    "--no-overwrite-ignore",
    "--no-squash",
    "--quiet",
    "--",
    tip,
  ])
  return "fast-forwarded"
}

/** One noninteractive pass, independent of GitHub API access and issue synchronization. */
export async function syncProjectGit(
  cwd: string,
  signal: AbortSignal,
  spawn: typeof spawnWithTimeout = spawnWithTimeout
): Promise<GitSyncResult> {
  const git = backgroundGit(cwd, signal, spawn)
  const paths = await git(["rev-parse", "--show-toplevel", "--absolute-git-dir"])
  const [root, gitDir] = paths.trimEnd().split("\n")
  if (!root || !gitDir || canonicalizePath(root) !== cwd) return "skipped"
  const branch = await currentBranch(git)
  const remote = await fetchRemote(git, branch?.remote)
  if (!remote) return "skipped"
  const output = await fetchBranches(git, remote)
  if (output === null) return "skipped"
  if (!branch) return "fetched"
  const tip = fetchedTip(output, branch, remote)
  if (!tip) return "fetched"
  return fastForward(git, cwd, gitDir, branch, tip)
}
