/**
 * The shared push-cooldown sentinel record (#847).
 *
 * The cooldown guards a repo-wide resource (the CI runner), so it stays keyed by repository.
 * The record also names the session that armed it, so a peer session blocked by it is not told
 * that it pushed. One parser serves the pre-tool hook and `swiz push-wait`, and it still accepts
 * the legacy bare-timestamp sentinel.
 */

import { z } from "zod"
import type { JsonLike } from "./schemas.ts"

export interface PushCooldownRecord {
  /** Epoch milliseconds of the push that armed the cooldown. */
  at: number
  /** Session that armed it; absent for legacy records or payloads without a session. */
  sessionId?: string
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/

/** The stored JSON shape; the session id is re-checked by `safeSessionId` before use. */
const storedRecordSchema = z.object({ at: z.number().finite(), sessionId: z.string().optional() })

/** Keep only a bounded, printable session id; anything else becomes unknown provenance. */
function safeSessionId(value: string | null | undefined): string | undefined {
  return value && SAFE_SESSION_ID_RE.test(value) ? value : undefined
}

export function serializePushCooldownRecord(at: number, sessionId?: string | null): string {
  const safe = safeSessionId(sessionId)
  return JSON.stringify(safe ? { at, sessionId: safe } : { at })
}

/** Parse a sentinel's text, or null when it is missing, empty or corrupt. */
export function parsePushCooldownRecord(raw: string): PushCooldownRecord | null {
  const text = raw.trim()
  if (text === "") return null
  if (/^\d+$/.test(text)) return { at: Number(text) }
  let json: JsonLike
  try {
    json = JSON.parse(text) as JsonLike
  } catch {
    return null
  }
  const parsed = storedRecordSchema.safeParse(json)
  if (!parsed.success) return null
  const sessionId = safeSessionId(parsed.data.sessionId)
  return sessionId ? { at: parsed.data.at, sessionId } : { at: parsed.data.at }
}

/** Read and parse the sentinel at `path`, treating any read failure as no cooldown. */
export async function readPushCooldownRecord(path: string): Promise<PushCooldownRecord | null> {
  try {
    const file = Bun.file(path)
    if (!(await file.exists())) return null
    return parsePushCooldownRecord(await file.text())
  } catch {
    return null
  }
}

/** Who armed the cooldown, phrased relative to the session now being blocked. */
export function describePushCooldownArmer(
  record: PushCooldownRecord,
  currentSessionId?: string | null
): string {
  if (!record.sessionId) return "by an unknown session"
  if (record.sessionId === currentSessionId) return "by this session"
  return `by another session (\`${record.sessionId}\`)`
}

export const DEFAULT_COOLDOWN_MS = 60_000

export function pushCooldownMs(minutes = 0): number {
  return minutes > 0 ? minutes * 60_000 : DEFAULT_COOLDOWN_MS
}

export function remainingCooldownMs(
  record: PushCooldownRecord | null,
  duration: number,
  now = Date.now()
): number {
  return record ? Math.max(0, duration - (now - record.at)) : 0
}

export async function recordSuccessfulPush(path: string, sessionId?: string): Promise<void> {
  try {
    await Bun.write(path, serializePushCooldownRecord(Date.now(), sessionId))
  } catch {
    // Local bookkeeping must never cause a delivered push to be retried.
  }
}

export async function checkCooldown(
  sentinelPath: string,
  cooldownMs: number,
  sessionId?: string
): Promise<{ blocked: boolean; message?: string }> {
  const record = await readPushCooldownRecord(sentinelPath)
  if (!record) return { blocked: false }

  const now = Date.now()
  const elapsed = now - record.at
  const remaining = Math.ceil(remainingCooldownMs(record, cooldownMs, now) / 1000)
  if (!remaining) return { blocked: false }
  return {
    blocked: true,
    message:
      `BLOCKED: git push cooldown active — ${remaining}s remaining.\n\n` +
      `A push was made ${Math.floor(elapsed / 1000)}s ago ${describePushCooldownArmer(record, sessionId)}; ` +
      `the cooldown is shared by every session in this repository. ` +
      `Wait ${remaining}s before pushing again.\n\n` +
      `Use \`swiz push-wait origin <branch>\` to automatically wait and push when the cooldown clears.`,
  }
}
