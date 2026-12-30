/**
 * Which session each running Claude process is on right now.
 *
 * Claude Code keeps one record per process at `~/.claude/sessions/<pid>.json` and rewrites its
 * `sessionId` when that process moves to another session, for example after `/clear`. That makes it
 * the only reliable link between a session and a process: provider and project directory are shared
 * by many sessions, so matching on those can point at somebody else's work.
 *
 * Anything that cannot be confirmed is left out. A missing match only hides an action, while a
 * wrong one stops the wrong session.
 */

import { join } from "node:path"
import { z } from "zod"
import { getHomeDir } from "../../home.ts"

const claudeProcessRecordSchema = z.object({
  pid: z.number().int().positive(),
  sessionId: z.string().min(1),
  procStart: z.string().min(1),
})

type StartTimeReader = (pids: number[]) => Promise<Map<number, string>>

function normalizeStartTime(value: string): string {
  return value.trim().replace(/\s+/g, " ")
}

/** Parses `ps -o pid=,lstart=` rows, such as `43444 Wed Dec 30 17:35:35 2026`. */
export function parseProcessStartTimes(stdout: string): Map<number, string> {
  const startTimes = new Map<number, string>()
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (match) startTimes.set(Number(match[1]), normalizeStartTime(match[2]!))
  }
  return startTimes
}

async function readProcessStartTimes(pids: number[]): Promise<Map<number, string>> {
  // Claude records the start time in the C locale, so ask `ps` for the same wording.
  const proc = Bun.spawn(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], {
    env: { ...process.env, LC_ALL: "C" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  return parseProcessStartTimes(stdout)
}

async function readSessionId(
  directory: string,
  pid: number,
  startTime: string | undefined
): Promise<string | null> {
  if (!startTime) return null
  try {
    const raw: unknown = await Bun.file(join(directory, `${pid}.json`)).json()
    const record = claudeProcessRecordSchema.safeParse(raw)
    if (!record.success || record.data.pid !== pid) return null
    // macOS reuses process IDs. A record left by an earlier process has a different start time.
    if (normalizeStartTime(record.data.procStart) !== startTime) return null
    return record.data.sessionId
  } catch {
    return null
  }
}

/** Maps session ID to the running Claude processes confirmed to be on that session. */
export async function readClaudeSessionPids(
  pids: number[],
  options: { home?: string; readStartTimes?: StartTimeReader } = {}
): Promise<Record<string, number[]>> {
  if (pids.length === 0) return {}
  const directory = join(options.home ?? getHomeDir(), ".claude", "sessions")
  const startTimes = await (options.readStartTimes ?? readProcessStartTimes)(pids).catch(
    () => new Map<number, string>()
  )
  const sessionIds = await Promise.all(
    pids.map((pid) => readSessionId(directory, pid, startTimes.get(pid)))
  )
  const sessionPids: Record<string, number[]> = {}
  for (const [index, sessionId] of sessionIds.entries()) {
    if (sessionId) sessionPids[sessionId] = [...(sessionPids[sessionId] ?? []), pids[index]!]
  }
  return sessionPids
}

/** Processes confirmed to be running this session; empty when there is no certain match. */
export function sessionProcessPids(
  snapshot: { sessionPids?: Record<string, number[]> },
  sessionId: string
): number[] {
  const { sessionPids } = snapshot
  return sessionPids && Object.hasOwn(sessionPids, sessionId) ? sessionPids[sessionId]! : []
}
