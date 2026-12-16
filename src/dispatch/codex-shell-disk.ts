import { stderrLog } from "../debug.ts"
import { firstLowDiskTarget } from "../utils/disk-recovery.ts"
import { MIN_FREE_DISK_SPACE } from "../utils/disk-space.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"
import { recordDiskDecision } from "./disk-decision.ts"

// A running Codex thread may have loaded its hook list before approval. The
// user's existing Swiz shell shim can still inspect the actual shell launch.
// Keep the common healthy path free of the manifest and agent schema graph.
async function checkLaunch(): Promise<void> {
  const args = Bun.argv.slice(2)
  const step = args.length > 0
  const command = step ? args.map(quotePosixShellArg).join(" ") : await Bun.stdin.text()
  const cwd = process.cwd()
  const payload = {
    cwd,
    _agent: "codex",
    tool_name: "Bash",
    tool_input: { command },
    session_id: process.env.CODEX_THREAD_ID,
    tool_use_id: process.env.CODEX_TOOL_CALL_ID,
  }
  if (!(await firstLowDiskTarget(command, cwd))) {
    if (!step) await recordDiskDecision("codexShell", "pass", payload)
    return
  }
  // Recheck the live volume and the user's hook settings before denying.
  const { tryLowDiskSpaceFastPath } = await import("./low-disk-space-fast-path.ts")
  const denial = await tryLowDiskSpaceFastPath(
    "preToolUse",
    "PreToolUse",
    payload,
    step ? "codexShellStep" : "codexShell"
  )
  if (!denial) return
  stderrLog("Codex shell launch denied by the disk guard", denial.reason)
  process.exitCode = 1
}

if (import.meta.main) {
  void checkLaunch().catch(() => {
    stderrLog(
      "Codex shell disk preflight failed",
      `Swiz could not verify the ${MIN_FREE_DISK_SPACE} free disk minimum. Check the volume with df -h.`
    )
    process.exitCode = 1
  })
}
