import { realpath } from "node:fs/promises"
import { dirname, isAbsolute } from "node:path"
import { isPathInsideRoot } from "../session-edit-identity.ts"
import { listWorktrees, removalProblem, type Worktree } from "./git-worktree-state.ts"

interface Checkouts {
  primary: Worktree
  source: Worktree
}

export async function assertLinkedCheckout(source: Worktree): Promise<void> {
  if (source.prunable) throw new Error("The linked checkout is unavailable (prunable).")
  if (!source.head || /^0+$/.test(source.head))
    throw new Error("The linked checkout needs an available commit.")
  if ((await realCheckoutPath(source.path)) !== source.path)
    throw new Error("The registered path points elsewhere. Check the worktree registration.")
}

export async function destinationBranch(primary: Worktree): Promise<string> {
  if (primary.bare || !primary.branch)
    throw new Error("The primary checkout needs an attached default branch.")
  // Keep manifest initialization independent of git-utils and its settings imports.
  const { getDefaultBranch } = await import("./git-utils.ts")
  const branch = await getDefaultBranch(primary.path, { fresh: true })
  if (primary.branch !== branch) {
    throw new Error(
      `The primary checkout at ${primary.path} must be on ${branch}. It is on ${primary.branch}.`
    )
  }
  if (!primary.head || /^0+$/.test(primary.head))
    throw new Error("The primary checkout needs an available commit.")
  return branch
}

/** Keep ".." intact until realpath can follow any preceding symlinks, just as Git does. */
export function checkoutPath(cwd: string, path: string): string {
  return isAbsolute(path) ? path : `${cwd}/${path}`
}

/** Bun 1.3 folds ".." before following symlinks. Resolve each prefix first, as Git does. */
export async function realCheckoutPath(path: string): Promise<string> {
  const absolute = isAbsolute(path) ? path : checkoutPath(process.cwd(), path)
  const [first, ...parents] = absolute.split(/\/\.\.(?=\/|$)/)
  let current = await realpath(first || "/")
  for (const suffix of parents) current = await realpath(dirname(current) + suffix)
  return current
}

async function removalPath(cwd: string, path: string, trees: Worktree[]): Promise<string> {
  // Git also accepts a unique trailing path, e.g. the name of a sibling checkout.
  if (!isAbsolute(path)) {
    const matches = trees.filter((tree) => tree.path.endsWith(`/${path}`))
    if (matches.length > 1) throw new Error("Ambiguous worktree name. Use its absolute path.")
    if (matches[0]) return matches[0].path
  }
  return realCheckoutPath(checkoutPath(cwd, path))
}

export function assertNoNestedWorktrees(source: Worktree, trees: Worktree[]): void {
  const nested = trees.find((tree) => isPathInsideRoot(source.path, tree.path))
  if (nested)
    throw new Error(`Cannot remove a checkout containing another worktree at ${nested.path}.`)
}

export async function selectCheckouts(
  cwd: string,
  path: string,
  action: "mainline" | "remove" | "git-remove"
): Promise<Checkouts> {
  const trees = await listWorktrees(cwd)
  const target =
    action === "git-remove"
      ? await removalPath(cwd, path, trees)
      : await realCheckoutPath(checkoutPath(cwd, path))
  const [primary, ...linked] = trees
  const source = linked.find((tree) => tree.path === target)
  if (!primary || !source) throw new Error("Choose a linked checkout from swiz worktree list.")
  await assertLinkedCheckout(source)
  if (action !== "mainline") assertNoNestedWorktrees(source, trees)
  return { primary, source }
}

function assertRemovalTarget(
  { primary, source }: Checkouts,
  { primary: current, source: target }: Checkouts
): void {
  if (
    current.path !== primary.path ||
    current.branch !== primary.branch ||
    current.head !== primary.head
  )
    throw new Error("The primary checkout changed. Preview removal again.")
  if (
    target.path !== source.path ||
    target.head !== source.head ||
    target.branch !== source.branch ||
    target.locked ||
    target.prunable
  )
    throw new Error("The linked checkout changed. Preview removal again.")
}

/** Read-only preflight shared by the CLI and direct Git commands. */
export async function inspectWorktreeRemoval(
  cwd: string,
  path: string,
  options: { preview?: boolean; gitCaller?: string } = {}
): Promise<Checkouts & { branch: string; issue: string | null }> {
  const select = () =>
    selectCheckouts(cwd, path, options.gitCaller !== undefined ? "git-remove" : "remove")
  const { primary, source } = await select()
  const branch = await destinationBranch(primary)
  const issue = await removalProblem(primary, source)
  if (!options.preview) {
    if (issue) throw new Error(issue)
    // A -C option can put Git outside the checkout while the caller stays inside it.
    for (const dir of new Set([cwd, options.gitCaller ?? cwd])) {
      const here = await realCheckoutPath(dir)
      if (here === source.path || isPathInsideRoot(source.path, here))
        throw new Error(
          `Run removal from outside the linked checkout, for example from ${primary.path}.`
        )
    }
    // Re-resolve the original argument after checking history and files. A path or
    // detached HEAD can change even when the previously inspected checkout is clean.
    assertRemovalTarget({ primary, source }, await select())
  }
  return { primary, source, branch, issue }
}
