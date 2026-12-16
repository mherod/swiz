#!/usr/bin/env bun
import { buildContextHookOutput, runSwizHookAsMain, type SwizHook } from "../src/SwizHook.ts"
import type { UserPromptSubmitHookInput } from "../src/schemas.ts"
import { santaPromptAdvice } from "../src/utils/santa-guidance.ts"

const hook: SwizHook<UserPromptSubmitHookInput> = {
  name: "userpromptsubmit-santa",
  event: "userPromptSubmit",
  timeout: 5,
  run(input) {
    const advice = santaPromptAdvice(input.prompt)
    return advice ? buildContextHookOutput("UserPromptSubmit", advice, { rephrase: false }) : {}
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
