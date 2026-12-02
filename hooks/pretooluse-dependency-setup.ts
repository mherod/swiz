#!/usr/bin/env bun
/** Check dependency-copy inputs before they can overwrite a worktree's setup. */
import {
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  COPY_RECOVERY,
  type DependencyCopy,
  dependencyCopies,
  dependencyCopyMismatches,
  dependencyInstallPreflightAdvice,
} from "../src/utils/dependency-setup.ts"
import { gitLfsPreflightAdvice } from "../src/utils/git-lfs-setup.ts"

async function copyDenial(copies: DependencyCopy[]) {
  for (const copy of copies) {
    const mismatches = await dependencyCopyMismatches(copy)
    if (mismatches.length)
      return preToolUseDeny(
        `Dependency copy blocked: ${mismatches.join("; ")}.\n\nSource: ${copy.source}\nDestination: ${copy.destination}\n\n${COPY_RECOVERY}\n\nSelect a compatible source or reconcile the intended checkout inputs first; do not overwrite its lockfile just to clear this check.`
      )
  }
  return null
}

function preflightReason(hasCopies: boolean, hasInstall: boolean): string {
  if (hasCopies) return "No dependency-input mismatch was detected in the readable files."
  return hasInstall
    ? "Prefer offline dependency setup before registry access."
    : "Git LFS setup preflight."
}

const hook: SwizShellHook = {
  name: "pretooluse-dependency-setup",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,
  async run(input) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    const command = input.tool_input?.command ?? ""
    const cwd = input.cwd ?? process.cwd()
    const copies = dependencyCopies(command, cwd)
    const denied = await copyDenial(copies)
    if (denied) return denied
    const installAdvice = dependencyInstallPreflightAdvice(command)
    const advice = [...installAdvice, ...(await gitLfsPreflightAdvice(command, cwd))]
    if (copies.length) advice.unshift(COPY_RECOVERY)
    if (!advice.length) return {}
    return preToolUseAllowWithContext(
      preflightReason(copies.length > 0, installAdvice.length > 0),
      advice.join("\n\n"),
      { rephrase: false }
    )
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
