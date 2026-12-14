#!/usr/bin/env bun

import { buildContextHookOutput, runSwizHookAsMain, type SwizToolHook } from "../src/SwizHook.ts"
import { detachedHeadToolContext } from "../src/utils/detached-head-context.ts"

const hook: SwizToolHook = {
  name: "pretooluse-detached-head",
  event: "preToolUse",
  timeout: 5,
  async run(input) {
    const context = await detachedHeadToolContext(input, true)
    return context ? buildContextHookOutput("PreToolUse", context, { rephrase: false }) : {}
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
