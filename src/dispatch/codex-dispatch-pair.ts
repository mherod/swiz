import { createHash } from "node:crypto"
import { lstat, mkdir, rmdir } from "node:fs/promises"
import { join } from "node:path"
import { getHomeDirOrNull } from "../home.ts"
import { codexDispatchPairDir } from "../temp-paths.ts"
import { dispatchToolUseId } from "./dispatch-id.ts"

export type PluginConfirmation = () => Promise<void>

function hasRequestIdentity(event: string, payload: Record<string, unknown>): boolean {
  const valid = (id: unknown) => typeof id === "string" && id.trim().length > 0
  if (!valid(payload.session_id) || !valid(payload.turn_id)) return false
  return !["preToolUse", "postToolUse"].includes(event) || !!dispatchToolUseId(payload)
}

/** Only a stale host can still invoke a standalone entry after its removal. */
async function isCachedStandalone(event: string): Promise<boolean> {
  const home = getHomeDirOrNull()
  if (!home) return false
  const directory = join(home, ".codex")
  const settings = await Bun.file(join(directory, "hooks.json")).json()
  const { extractDispatchEvents } = await import("../utils/config-commands.ts")
  if (extractDispatchEvents(settings).has(event)) return false
  const { codexPluginEnabled } = await import("../commands/install/codex-plugin.ts")
  return await codexPluginEnabled(directory)
}

async function confirmDelivery(dir: string): Promise<void> {
  try {
    const info = await lstat(dir)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return
    await mkdir(join(dir, "delivered"), { mode: 0o700 })
  } catch {
    // The normal plugin-only path has no waiter.
  }
}

async function waitForDelivery(dir: string): Promise<boolean> {
  // Exclusive creation prevents accepting stale markers or sharing a decision
  // with another standalone invocation, even if its payload is identical.
  await mkdir(dir, { mode: 0o700 })
  const delivered = join(dir, "delivered")
  const deadline = performance.now() + 2_000
  try {
    while (performance.now() < deadline) {
      await Bun.sleep(25)
      if (await lstat(delivered).catch(() => null)) {
        await rmdir(delivered)
        return true
      }
    }
    return false
  } finally {
    await rmdir(dir).catch(async (error: NodeJS.ErrnoException) => {
      // A late confirmation may have arrived between the last poll and cleanup.
      if (error.code !== "ENOTEMPTY") return
      await rmdir(delivered).catch(() => {})
      await rmdir(dir).catch(() => {})
    })
  }
}

/** A session started before migration may still call both hooks. Only the
 * plugin can acknowledge a response, after writing it to the host. No
 * commands or decisions are saved or replayed. Uncertainty runs both checks. */
export async function pairCodexDispatch(
  agentId: string | undefined,
  event: string,
  raw: string,
  payload: Record<string, unknown>
): Promise<PluginConfirmation | "delivered" | undefined> {
  if (agentId !== "codex" || !hasRequestIdentity(event, payload)) return
  const digest = createHash("sha256")
    .update(`${process.ppid}:${event}:`)
    .update(raw)
    .digest("hex")
  const dir = codexDispatchPairDir(digest)
  if (process.env.SWIZ_PLUGIN === "1") return () => confirmDelivery(dir)
  try {
    if ((await isCachedStandalone(event)) && (await waitForDelivery(dir))) return "delivered"
  } catch {
    // Missing settings, inaccessible directories and collisions require a fresh check.
  }
  return undefined
}
