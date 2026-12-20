import { stderrLog } from "../debug.ts"
import {
  checkLaunchResources,
  RESOURCE_CHECK_FAILED,
  type ResourceReadings,
} from "../utils/launch-resources.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"
import { unwrapCodexSnapshot } from "./codex-shell-snapshot.ts"
import { recordDiskDecision } from "./disk-decision.ts"

// A running Codex thread may have loaded its hook list before approval. The
// user's existing Swiz shell shim can still inspect the actual shell launch.
// Keep the common healthy path free of the manifest and agent schema graph.
async function checkLaunch(): Promise<void> {
  const args = Bun.argv.slice(2)
  const step = args.length > 0
  const command = step
    ? args.map(quotePosixShellArg).join(" ")
    : unwrapCodexSnapshot(await Bun.stdin.text())
  const cwd = process.cwd()
  const payload = {
    cwd,
    _agent: "codex",
    tool_name: "Bash",
    tool_input: { command },
    session_id: process.env.CODEX_THREAD_ID,
    tool_use_id: process.env.CODEX_TOOL_CALL_ID,
  }
  const source = step ? "codexShellStep" : "codexShell"
  const readings: ResourceReadings = { disk: [], memory: [] }
  const shortage = await checkLaunchResources([{ command }], cwd, { readings })
  if (!shortage) {
    await recordDiskDecision(source, "pass", payload, readings)
    return
  }
  // Apply the user's settings to the measured shortage without a second preflight.
  const { tryLowDiskSpaceFastPath } = await import("./low-disk-space-fast-path.ts")
  const denial = await tryLowDiskSpaceFastPath("preToolUse", "PreToolUse", payload, source, {
    shortage,
    readings,
  })
  if (!denial) return
  stderrLog("Codex shell launch denied by the resource guard", denial.reason)
  process.exitCode = 1
}

if (import.meta.main) {
  void checkLaunch().catch(() => {
    stderrLog("Codex shell resource check failed", RESOURCE_CHECK_FAILED)
    process.exitCode = 1
  })
}
