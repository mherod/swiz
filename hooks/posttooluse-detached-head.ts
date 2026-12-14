#!/usr/bin/env bun

import { buildContextHookOutput, runSwizHookAsMain, type SwizToolHook } from "../src/SwizHook.ts"
import { detachedHeadToolContext } from "../src/utils/detached-head-context.ts"

const hook: SwizToolHook = {
  name: "posttooluse-detached-head",
  event: "postToolUse",
  timeout: 5,
  runDuringSkills: true,
  async run(input) {
    const context = await detachedHeadToolContext(input, false)
    return context ? buildContextHookOutput("PostToolUse", context, { rephrase: false }) : {}
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
