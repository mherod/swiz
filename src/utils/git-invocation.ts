import { checkoutPath, realCheckoutPath } from "./git-worktree-target.ts"

/** Resolve each -C against its predecessor, retaining the final subdirectory for pathspecs. */
export async function gitInvocationDirectory(
  globals: string[],
  cwd: string
): Promise<string | null> {
  let directory = cwd
  for (let i = 0; i < globals.length; i++) {
    const arg = globals[i]!
    if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) {
      i++
      continue
    }
    if (!arg.startsWith("-C")) continue
    const next = arg === "-C" ? globals[++i] : arg.slice(2)
    if (next === undefined) return null
    if (!next) continue
    const resolved = await realCheckoutPath(checkoutPath(directory, next)).catch(() => null)
    if (!resolved) return null
    directory = resolved
  }
  return directory
}
