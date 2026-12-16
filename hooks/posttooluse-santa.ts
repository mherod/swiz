#!/usr/bin/env bun
import { buildContextHookOutput, runSwizHookAsMain, type SwizHook } from "../src/SwizHook.ts"
import type { PostToolHookInput } from "../src/schemas.ts"
import { santaShellAdvice } from "../src/utils/santa-guidance.ts"

const hook: SwizHook<PostToolHookInput> = {
  name: "posttooluse-santa",
  event: "postToolUse",
  matcher: "Bash",
  timeout: 5,
  runDuringSkills: true,
  run(input) {
    const advice = santaShellAdvice(input)
    if (!advice) return {}
    const event =
      input.hook_event_name?.toLowerCase() === "posttoolusefailure"
        ? "PostToolUseFailure"
        : "PostToolUse"
    return buildContextHookOutput(event, advice, { rephrase: false })
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
