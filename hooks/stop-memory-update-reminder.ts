#!/usr/bin/env bun
// Stop hook: Remind when the applicable guide and repository notes are stale.
//
// Dual-mode: SwizStopHook for inline dispatch + subprocess via runSwizHookAsMain.

import {
  type ProjectMemoryLocation,
  projectMemoryRecentlyUpdated,
  resolveProjectMemory,
} from "../src/project-memory.ts"
import { type GitRepoResolver, isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizStopHook } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { type StopHookInput, stopHookInputSchema } from "../src/schemas.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"

export async function evaluateStopMemoryUpdateReminder(
  input: StopHookInput,
  resolveGitRepo?: GitRepoResolver
): Promise<SwizHookOutput> {
  const parsed = stopHookInputSchema.parse(input)
  const cwd = parsed.cwd ?? process.cwd()
  if (!(await isGitRepoForHookPayload(parsed, cwd, resolveGitRepo))) return {}

  let location: ProjectMemoryLocation | null
  try {
    location = await resolveProjectMemory(cwd)
    if (!location || (await projectMemoryRecentlyUpdated(location))) return {}
  } catch (error) {
    return { systemMessage: `Cannot verify the memory update target. ${error}` }
  }

  const reflectAdvice = skillAdvice(
    "reflect-on-session-mistakes",
    "run /reflect-on-session-mistakes to identify patterns to avoid",
    "review the session transcript for patterns to avoid"
  )

  return blockStopObj(
    `Next step: Reflect on this session's work: ${reflectAdvice}\n\n` +
      `Use /update-memory to record confirmed directives in ${location.rules}. ` +
      "Keep contextual notes in repository memory."
  )
}

const stopMemoryUpdateReminder: SwizStopHook = {
  name: "stop-memory-update-reminder",
  event: "stop",
  timeout: 10,
  cooldownSeconds: 600,
  requiredSettings: ["memoryUpdateReminder"],

  run(input) {
    return evaluateStopMemoryUpdateReminder(input)
  },
}

export default stopMemoryUpdateReminder

if (import.meta.main) {
  await runSwizHookAsMain(stopMemoryUpdateReminder)
}
