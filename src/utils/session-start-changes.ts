/** Tells apart files that were already changed when a session started from its own work. */

import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { git } from "../git-helpers.ts"
import { streamJsonlLines, tryParseJsonLine } from "./jsonl.ts"
import { fileRevisionTime } from "./session-file-disowns.ts"

/**
 * When the session's first dated event happened. At the first prompt there may be none yet, so the
 * transcript's own creation time stands in.
 */
export async function sessionStartedAt(
  transcriptPath: string | undefined
): Promise<number | undefined> {
  if (!transcriptPath) return undefined
  try {
    for await (const line of streamJsonlLines(transcriptPath)) {
      const entry = tryParseJsonLine(line) as { timestamp?: unknown } | null | undefined
      const at = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN
      if (Number.isFinite(at)) return at
    }
    return (await stat(transcriptPath)).birthtimeMs || undefined
  } catch {
    // An unreadable transcript cannot establish when the session began.
    return undefined
  }
}

/** Git can list a new folder as one entry, whose own date misses changes deeper inside it. */
async function filesIn(gitRoot: string, entry: string): Promise<string[]> {
  if (!entry.endsWith("/")) return [entry]
  const listed = await git(
    ["ls-files", "-z", "--others", "--exclude-standard", "--", entry],
    gitRoot
  )
  return listed.split("\0").filter(Boolean)
}

/**
 * A deleted file has no date. Swiz records what each tool call deletes, so a deletion that reaches
 * here without a record was not made by this session.
 */
function changedBefore(path: string, startedAt: number): boolean {
  const changedAt = fileRevisionTime(path)
  return changedAt === undefined || changedAt < startedAt
}

/** Which of these dirty paths, none with a recorded edit, this session cannot have changed. */
export async function changedBeforeSession(
  gitRoot: string,
  files: readonly string[],
  transcriptPath: string | undefined
): Promise<Set<string>> {
  const startedAt = files.length ? await sessionStartedAt(transcriptPath) : undefined
  const earlier = new Set<string>()
  if (startedAt === undefined) return earlier
  for (const file of files) {
    /** Git quotes unusual names, so this is not the real path and would look like a deletion. */
    if (file.startsWith('"')) continue
    const contents = await filesIn(gitRoot, file)
    if (
      contents.length &&
      contents.every((path) => changedBefore(resolve(gitRoot, path), startedAt))
    )
      earlier.add(file)
  }
  return earlier
}
