/**
 * Process management route handlers for the daemon web server.
 * Extracted from web-server.ts (issue #685) to keep routing code focused.
 */

import { z } from "zod"
import { deleteSessionData, resolveSessionDeletionTargets } from "../../session-data-delete.ts"
import { getActiveAgentProcesses, getCachedAgentProcesses } from "./agent-process-discovery.ts"
import { sessionProcessPids } from "./agent-session-pids.ts"

const killRequestSchema = z.object({
  pid: z.number().int().min(2),
  sessionId: z.string().min(1),
})

/**
 * Stop the process running one session.
 *
 * The caller names both the session and the process, and the pair is checked against a fresh scan.
 * The dashboard's copy can be seconds old, and a process can move to another session in that time.
 */
export async function handleProcessKill(req: Request): Promise<Response> {
  const body = killRequestSchema.safeParse(await req.json().catch(() => null))
  if (!body.success) {
    return Response.json(
      { error: "Missing required fields: pid (positive integer), sessionId (string)" },
      { status: 400 }
    )
  }
  const { pid, sessionId } = body.data
  if (!sessionProcessPids(await getActiveAgentProcesses(), sessionId).includes(pid)) {
    return Response.json(
      { error: `Process ${pid} is not running session ${sessionId}. Nothing was stopped.` },
      { status: 409 }
    )
  }
  const killProc = Bun.spawn(["kill", "-TERM", String(pid)], { stdout: "pipe", stderr: "pipe" })
  const stderr = await new Response(killProc.stderr).text()
  await killProc.exited
  if (killProc.exitCode !== 0) {
    return Response.json(
      { error: stderr.trim() || `Failed to terminate pid ${pid}` },
      { status: 500 }
    )
  }
  return Response.json({ ok: true, pid })
}

function findBlockedProviders(
  sessions: Array<{ provider?: string }>,
  activeProcesses: { providers: Record<string, number[]> }
): Map<string, number[]> {
  const blocked = new Map<string, number[]>()
  for (const session of sessions) {
    const provider = (session.provider ?? "unknown").toLowerCase()
    const pids = activeProcesses.providers[provider] ?? []
    if (pids.length > 0) blocked.set(provider, pids)
  }
  return blocked
}

export async function handleSessionDelete(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    cwd?: string
    sessionId?: string
  } | null
  if (typeof body?.cwd !== "string" || !body.cwd || typeof body?.sessionId !== "string") {
    return Response.json(
      { error: "Missing required fields: cwd (string), sessionId (string)" },
      { status: 400 }
    )
  }
  const targets = await resolveSessionDeletionTargets(body.cwd, body.sessionId)
  if (targets.matchedSessions.length === 0) {
    return Response.json({ error: `Session ${body.sessionId} not found` }, { status: 404 })
  }
  const activeProcesses = await getActiveAgentProcesses()
  const blocked = findBlockedProviders(targets.matchedSessions, activeProcesses)
  if (blocked.size > 0) {
    return Response.json(
      {
        error: "Cannot delete session while provider process is active",
        providers: Object.fromEntries(blocked),
      },
      { status: 409 }
    )
  }
  const result = await deleteSessionData(targets)
  if (result.failedPaths.length > 0) {
    return Response.json(
      { error: "Failed to delete one or more session paths", failedPaths: result.failedPaths },
      { status: 500 }
    )
  }
  return Response.json({
    ok: true,
    deletedCount: result.deletedCount,
    sessionIds: result.sessionIds,
  })
}

export async function handleProcessAgents(): Promise<Response> {
  try {
    return Response.json(await getCachedAgentProcesses())
  } catch (error) {
    return Response.json(
      {
        error: error instanceof Error ? error.message : "Failed to inspect active agent processes",
      },
      { status: 500 }
    )
  }
}
