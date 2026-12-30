import { mkdir, rename } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getHomeDir } from "../home.ts"

// ─── Two-way skill sync memory ───────────────────────────────────────────────
//
// What each root held after the last two-way pass, so a skill that disappears
// from one root can be told apart from one that was never there: the first is a
// deletion to carry to the other roots, the second a new skill to copy in. Kept
// on disk so deletions made while no watch was running are still recognised.
// Runtime state, deliberately separate from settings.

export interface SkillSyncState {
  /** Root directory → skill name → tree stamp of that root's copy after the last pass. */
  roots: Record<string, Record<string, string>>
  /** Time of the most recent successful two-way pass for each root and skill. */
  lastSyncAt: Record<string, Record<string, string>>
}

export function skillSyncStatePath(homeDir = getHomeDir()): string {
  return join(homeDir, ".swiz", "skill-sync-state.json")
}

/** Missing or unreadable state starts empty: nothing is treated as deleted until seen once. */
export async function loadSkillSyncState(path: string): Promise<SkillSyncState> {
  try {
    const parsed = (await Bun.file(path).json()) as Partial<SkillSyncState>
    if (parsed?.roots && typeof parsed.roots === "object") {
      // Older state files contain stamps only. File mtimes are not sync times.
      const times = parsed.lastSyncAt
      return { roots: parsed.roots, lastSyncAt: times && typeof times === "object" ? times : {} }
    }
  } catch {
    // Missing or unreadable baseline.
  }
  return { roots: {}, lastSyncAt: {} }
}

/** Update a root's deletion baseline without treating a conflict as a successful sync. */
export function recordSkillStamp(
  state: SkillSyncState,
  root: string,
  name: string,
  stamp: string,
  syncedAt: string | null
): void {
  state.roots[root] ??= {}
  state.lastSyncAt[root] ??= {}
  const entries = state.roots[root]
  const times = state.lastSyncAt[root]
  if (stamp) {
    entries[name] = stamp
    if (syncedAt) times[name] = syncedAt
  } else {
    delete entries[name]
    delete times[name]
  }
}

/** Atomic replace, so a watch stopped mid-write never leaves truncated state. */
export async function saveSkillSyncState(path: string, state: SkillSyncState): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await Bun.write(temporary, `${JSON.stringify(state, null, 2)}\n`)
  await rename(temporary, path)
}
