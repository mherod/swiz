import { getCollaborationModePolicy } from "../collaboration-policy.ts"
import { getGitClient, withTemporaryGitObjects } from "../git/client.ts"
import { settingsStore } from "../settings.ts"
import { checkCheckout, gitAt, type Worktree } from "./git-worktree-state.ts"
import { quotePosixShellArg } from "./shell-patterns.ts"

async function integrationPolicy(primary: Worktree): Promise<string | null> {
  const settings = await settingsStore.effective(primary.path)
  const policy = getCollaborationModePolicy(settings.collaborationMode)
  if (settings.strictNoDirectMain || (!settings.trunkMode && policy.requirePullRequest))
    return "This project requires a pull request. Use the project's review workflow."
  return null
}

function parentPaths(path: string): string[] {
  const parents: string[] = []
  for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1))
    parents.push(path.slice(0, end))
  return parents
}

// An ort merge can overwrite ignored files even with --no-overwrite-ignore.
// Check the actual merged tree, including file/directory replacements.
async function localCollision(primary: Worktree, tree: string): Promise<string | null> {
  const additions = await gitAt(
    primary.path,
    "diff-tree",
    "-r",
    "--no-renames",
    "--diff-filter=A",
    "--name-only",
    "-z",
    primary.head,
    tree
  )
  if (!additions) return null
  const ignoreCase = await gitAt(
    primary.path,
    "config",
    "--bool",
    "--default=false",
    "--get",
    "core.ignorecase"
  )
  const fold = (path: string) => (ignoreCase.trim() === "true" ? path.toLowerCase() : path)
  const paths = additions.split("\0").filter(Boolean).map(fold)
  const incoming = new Set(paths)
  const directories = new Set(paths.flatMap(parentPaths))
  // Include ignored files, but avoid walking unrelated directories such as node_modules.
  // Fall back to an unrestricted scan if a large merge might exceed the command line limit.
  const roots = new Set(paths.map((path) => `:(literal,icase)${path.split("/", 1)[0]}`))
  const scope = roots.size <= 100 ? [...roots] : []
  const local = await gitAt(primary.path, "ls-files", "--others", "-z", "--", ...scope)
  return (
    local.split("\0").find((file) => {
      const path = fold(file.replace(/\/$/, ""))
      return (
        incoming.has(path) ||
        directories.has(path) ||
        parentPaths(path).some((dir) => incoming.has(dir))
      )
    }) ?? null
  )
}

async function collisionProblem(primary: Worktree, tree: string): Promise<string | null> {
  const collision = await localCollision(primary, tree)
  return collision
    ? `Preserve the local file ${collision} in ${primary.path} before merging.`
    : null
}

/** Check the actual merge result, including paths introduced by renames. */
async function mergeProblem(primary: Worktree, source: Worktree): Promise<string | null> {
  const result = await getGitClient().run([
    "-C",
    primary.path,
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "--name-only",
    "-z",
    primary.head,
    source.head,
  ])
  const [tree, conflict] = result.stdout.split("\0", 2)
  if (result.exitCode === 1) {
    const detail = conflict ? ` (including ${JSON.stringify(conflict)})` : ""
    return (
      `Merge conflicts prevent mainlining${detail}.\nInspect the conflicting paths with\n` +
      `git -C ${quotePosixShellArg(primary.path)} merge-tree --write-tree --name-only ${primary.head} ${source.head}`
    )
  }
  if (result.exitCode !== 0)
    return `Git could not check the merge. ${result.stderr.trim() || "Check git merge-tree support."}`
  if (!tree || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree))
    return "Git did not return a merged tree."
  return collisionProblem(primary, tree)
}

async function integrationProblem(
  primary: Worktree,
  source: Worktree,
  diverged: boolean,
  apply: boolean
): Promise<string | null> {
  if (!diverged) return collisionProblem(primary, source.head)
  if (apply) return mergeProblem(primary, source)
  const objects = await gitAt(
    primary.path,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects"
  )
  return withTemporaryGitObjects(objects.trimEnd(), () => mergeProblem(primary, source))
}

export type MainlineInspector = (
  source: Worktree,
  apply?: boolean
) => Promise<{ ahead: number; behind: number; issue: string | null }>

/** Share the primary checkout probes only within one listing or mainline invocation. */
export function createMainlineInspector(primary: Worktree): MainlineInspector {
  let common: Promise<[string | null, string | null]> | undefined
  return async (source: Worktree, apply = false) => {
    const range = `${primary.head}...${source.head}`
    const counts = await gitAt(primary.path, "rev-list", "--left-right", "--count", range)
    const match = /^(\d+)\s+(\d+)$/.exec(counts.trim())
    if (!match) throw new Error("Git could not verify the commit counts.")
    const behind = Number(match[1])
    const ahead = Number(match[2])
    if (ahead === 0) return { ahead, behind, issue: null }
    common ??= Promise.all([checkCheckout(primary), integrationPolicy(primary)])
    const [[primaryProblem, policyProblem], sourceProblem] = await Promise.all([
      common,
      checkCheckout(source),
    ])
    const issue =
      primaryProblem ??
      sourceProblem ??
      policyProblem ??
      (await integrationProblem(primary, source, behind !== 0, apply))
    return { ahead, behind, issue }
  }
}
