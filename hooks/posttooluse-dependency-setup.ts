#!/usr/bin/env bun
/** Turn actual dependency setup diagnostics into a bounded, permission-preserving recovery. */
import { buildContextHookOutput, runSwizHookAsMain, type SwizHook } from "../src/SwizHook.ts"
import type { PostToolHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { dependencyOutputText, dependencyRecoveryAdvice } from "../src/utils/dependency-setup.ts"
import { gitLfsRecoveryAdvice } from "../src/utils/git-lfs-setup.ts"
import { santaShellAdvice } from "../src/utils/santa-guidance.ts"

const hook: SwizHook<PostToolHookInput> = {
  name: "posttooluse-dependency-setup",
  event: "postToolUse",
  matcher: "Bash",
  timeout: 5,
  runDuringSkills: true,
  run(input) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    const command = input.tool_input?.command
    if (typeof command !== "string") return {}
    const response = [input.tool_response, input.error]
    const advice = [
      ...dependencyRecoveryAdvice(command, response),
      ...gitLfsRecoveryAdvice(command, dependencyOutputText(response)),
    ]
    // A setup retry could relaunch a suspect helper. Resolve its execution policy first.
    if (!advice.length || santaShellAdvice(input)) return {}
    const event =
      input.hook_event_name === "PostToolUseFailure" ? "PostToolUseFailure" : "PostToolUse"
    return buildContextHookOutput(
      event,
      `Dependency or Git LFS setup needs recovery:\n\n${advice.join("\n\n")}\n\nUse the observed failure to choose the repair, then rerun the normal command and verify its result.`,
      { rephrase: false }
    )
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
