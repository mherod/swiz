#!/usr/bin/env bun
import { buildContextHookOutput, runSwizHookAsMain, type SwizSessionHook } from "../src/SwizHook.ts"
import { hasSanta, SANTA_VERSION_POLICY } from "../src/utils/santa-guidance.ts"

/** Some hosts omit the shell exit status and report an empty result after a kill. */
const hook: SwizSessionHook = {
  name: "sessionstart-santa",
  event: "sessionStart",
  matcher: "startup",
  timeout: 5,
  run() {
    if (!hasSanta()) return {}
    return buildContextHookOutput(
      "SessionStart",
      `Santa tools detected. ${SANTA_VERSION_POLICY} For a killed process, use /fix-santa if available. Check santactl fileinfo --key Rule "<path>" and match a denial before attributing it to Santa. Exit 137 alone is inconclusive. Never retry, download or rebuild to bypass a suspected block.`,
      { rephrase: false }
    )
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
