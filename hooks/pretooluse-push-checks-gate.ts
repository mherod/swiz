#!/usr/bin/env bun

// PreToolUse hook: Advise on branch/PR/collaboration checks before `git push`.
//
// The shared policy checks the destination, subjects, credentials and committed blob sizes.
// Session history is needed only for workflow advice.
//
// Advisory (surfaced as context if missing):
//   1. Branch check  — `git branch` (confirms current branch)
//   2. PR check      — `gh pr list ... --head` (checks for open PR on branch)
//
// Rationale: pushing without these checks risks pushing large work directly
// to main in a collaborative repo, or creating duplicate PRs.
//
// Dual-mode: SwizToolHook + runSwizHookAsMain.

import { formatActionPlan } from "../src/action-plan.ts"
import { getCollaborationModePolicy } from "../src/collaboration-policy.ts"
import { detectForkTopology } from "../src/git-helpers.ts"
import { deferredGithubCheck, optionalGithubCheck } from "../src/github-advisories.ts"
import { usesGithubSsh } from "../src/github-git-transport.ts"
import { githubInvocations } from "../src/github-hook-identity.ts"
import { resolveProjectRoot } from "../src/project-identity.ts"
import {
  preToolUseAllow,
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import type { EffectiveSwizSettings } from "../src/settings/types.ts"
import { getEffectiveSwizSettings, readProjectSettings, readSwizSettings } from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  formatCurrentSessionUsageWindow,
  getRecentBashCommandsUsedForCurrentSession,
} from "../src/transcript-summary.ts"
import { inspectOutgoingPush } from "../src/utils/git-push-policy.ts"
import { gitPushInvocations, pushArguments } from "../src/utils/git-push-target.ts"
import { BRANCH_CHECK_RE, PR_CHECK_RE } from "../src/utils/git-utils.ts"
import { spawnWithTimeout } from "../src/utils/process-utils.ts"

export interface PushChecksGateDependencies {
  spawn: typeof spawnWithTimeout
  detectForkTopology: typeof detectForkTopology
  readGlobalSettings: typeof readSwizSettings
  readProjectSettings: typeof readProjectSettings
}

const DEFAULT_DEPENDENCIES: PushChecksGateDependencies = {
  spawn: spawnWithTimeout,
  detectForkTopology,
  readGlobalSettings: readSwizSettings,
  readProjectSettings,
}

async function usesSshPush(command: string, cwd: string): Promise<boolean> {
  const pushes = githubInvocations(command, cwd).filter(
    (target) => target.transport?.command === "push"
  )
  if (!pushes.length) return false
  for (const target of pushes) {
    const transport = target.transport!
    if (!transport.offline && !(await usesGithubSsh(transport, target.options))) return false
  }
  return true
}

// eslint-disable-next-line complexity
export async function evaluatePretoolusePushChecksGate(
  input: unknown,
  dependencies: PushChecksGateDependencies = DEFAULT_DEPENDENCIES
): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  if (!isShellTool(hookInput.tool_name ?? "")) return {}

  const command: string = (hookInput.tool_input?.command as string) ?? ""
  if (!command.includes("push")) return {}
  const start = (hookInput.tool_input?.cwd as string) ?? hookInput.cwd ?? process.cwd()
  const pushes = (await gitPushInvocations(command, start)).filter(({ args }) => {
    const { deletion, refs } = pushArguments(args)
    return !deletion && (!refs.length || refs.some((ref) => !ref.startsWith(":") || ref === ":"))
  })
  if (!pushes.length) return {}
  const globalSettings = await dependencies.readGlobalSettings()
  const warnings: string[] = []
  let eff: EffectiveSwizSettings | undefined
  for (const push of pushes) {
    const project = await dependencies.readProjectSettings(await resolveProjectRoot(push.cwd))
    const supplied =
      push.cwd === start
        ? ((hookInput as Record<string, unknown>)._effectiveSettings as
            | EffectiveSwizSettings
            | undefined)
        : undefined
    const settings = supplied ?? getEffectiveSwizSettings(globalSettings, null, project)
    eff ??= settings
    const result = await inspectOutgoingPush(push.cwd, push.args, {
      spawn: dependencies.spawn,
      settings,
      allowedPaths: project?.largeFileAllowPatterns ?? [],
    })
    if (result.denial) return preToolUseDeny(result.denial)
    warnings.push(...result.warnings)
  }
  if (!hookInput.transcript_path || !eff)
    return warnings.length ? preToolUseAllow(warnings.join("\n")) : {}
  const cwd = pushes[0]!.cwd
  const priorCommandsResult = await getRecentBashCommandsUsedForCurrentSession(
    hookInput as Record<string, any>
  )
  const sshOnly = await usesSshPush(command, start)
  const forkInfo = sshOnly
    ? deferredGithubCheck
    : await optionalGithubCheck(() => dependencies.detectForkTopology(cwd))
  if (forkInfo === deferredGithubCheck) {
    const messages = [
      `Local push checks completed. GitHub PR and CI status are unverified ${sshOnly ? "in SSH-only mode" : "during the GitHub cooldown"}.`,
      ...warnings,
    ]
    if (!priorCommandsResult.some((entry) => BRANCH_CHECK_RE.test(entry)))
      messages.push("Confirm the current branch with git branch --show-current.")
    return preToolUseAllow(messages.join("\n"))
  }

  if (forkInfo && !forkInfo.hasUpstreamRemote && !eff.trunkMode) {
    return preToolUseAllow(
      `Fork detected — \`origin\` is a fork of \`${forkInfo.upstreamSlug}\`.\n\n` +
        `Set up the upstream remote for sync:\n` +
        `  git remote add upstream https://github.com/${forkInfo.upstreamSlug}.git\n` +
        `  git fetch upstream\n\n` +
        `After pushing, check for an existing PR. If a new one is needed, use /pr-open before running:\n` +
        `  gh pr create --repo ${forkInfo.upstreamSlug}`
    )
  }
  return checkMissingPriorChecks(priorCommandsResult, eff, warnings)
}

interface PushCheckSettings {
  collaborationMode: string
  ci?: boolean
  strictNoDirectMain?: boolean
  trunkMode?: boolean
}

interface PriorCheckStatus {
  hasBranchCheck: boolean
  afterPush: string
  hasPRCheck: boolean
  isAuthoritativeTrunkMode: boolean
}

const TRUNK_BRANCH_POLICY_GUIDANCE =
  "Project trunk mode is authoritative: push directly to the configured default branch when ready.\n" +
  "Do not create a feature branch or PR because of repository ownership or collaboration heuristics."

function resolvePriorCheckStatus(
  priorCommands: string[],
  eff: PushCheckSettings
): PriorCheckStatus {
  const modePolicy = getCollaborationModePolicy(
    eff.collaborationMode as "solo" | "team" | "auto" | "relaxed-collab"
  )
  const isAuthoritativeTrunkMode = eff.trunkMode === true && eff.strictNoDirectMain !== true
  return {
    hasBranchCheck: priorCommands.some((command) => BRANCH_CHECK_RE.test(command)),
    afterPush:
      eff.ci && modePolicy.prHooksActive
        ? `\n\nAfter a successful push in ${eff.collaborationMode} mode, verify the pushed SHA with \`swiz ci-wait <pushed-sha> --timeout 300\`.`
        : "",
    hasPRCheck:
      isAuthoritativeTrunkMode || priorCommands.some((command) => PR_CHECK_RE.test(command)),
    isAuthoritativeTrunkMode,
  }
}

function collectMissingChecks(status: PriorCheckStatus, largeFileWarnItems: string[]): string[] {
  const missing: string[] = [...largeFileWarnItems]
  if (!status.hasBranchCheck) {
    missing.push("Branch check (not run yet): `git branch --show-current`")
  }
  if (!status.hasPRCheck) {
    missing.push(
      "Open-PR check (not run yet): " +
        "Use the confirmed branch name in `gh pr list --state open --head <branch>`."
    )
  }
  return missing
}

function buildVerifiedChecksOutput({
  isAuthoritativeTrunkMode,
  afterPush,
}: PriorCheckStatus): SwizHookOutput {
  if (isAuthoritativeTrunkMode) {
    const reason =
      `Continue in pre-push verified mode: All applicable pre-push checks found (branch).\n\n` +
      TRUNK_BRANCH_POLICY_GUIDANCE +
      afterPush
    return preToolUseAllowWithContext(reason, TRUNK_BRANCH_POLICY_GUIDANCE, {
      rephrase: false,
    })
  }
  return preToolUseAllow(
    `Continue in pre-push verified mode: All pre-push checks found in transcript (branch, PR).${afterPush}`
  )
}

function buildMissingChecksOutput(
  missing: string[],
  { isAuthoritativeTrunkMode, afterPush }: PriorCheckStatus
): SwizHookOutput {
  const verificationScope = isAuthoritativeTrunkMode ? "branch" : "branch/PR"
  const advisoryFooter = isAuthoritativeTrunkMode
    ? TRUNK_BRANCH_POLICY_GUIDANCE
    : `Consider running these checks to avoid pushing large work directly\n` +
      `to main in a collaborative repo, or creating duplicate PRs.`

  const advisoryReason =
    `Pre-push advisory mode: ${verificationScope} verification is incomplete.\n\n` +
    formatActionPlan(missing, {
      header: `The following checks have not been run recently (${formatCurrentSessionUsageWindow()}):`,
    }) +
    `\n\n${advisoryFooter}${afterPush}`

  if (isAuthoritativeTrunkMode) {
    return preToolUseAllowWithContext(advisoryReason, TRUNK_BRANCH_POLICY_GUIDANCE, {
      rephrase: false,
    })
  }

  return preToolUseAllow(advisoryReason)
}

function checkMissingPriorChecks(
  priorCommands: string[],
  eff: PushCheckSettings,
  largeFileWarnItems: string[]
): SwizHookOutput {
  const status = resolvePriorCheckStatus(priorCommands, eff)
  const allChecksFound =
    status.hasBranchCheck && status.hasPRCheck && largeFileWarnItems.length === 0

  if (allChecksFound) {
    return buildVerifiedChecksOutput(status)
  }

  const missing = collectMissingChecks(status, largeFileWarnItems)
  return buildMissingChecksOutput(missing, status)
}

const pretoolusePushChecksGate: SwizToolHook = {
  name: "pretooluse-push-checks-gate",
  event: "preToolUse",
  timeout: 5,
  run(input) {
    return evaluatePretoolusePushChecksGate(input)
  },
}

export default pretoolusePushChecksGate

if (import.meta.main) {
  await runSwizHookAsMain(pretoolusePushChecksGate)
}
