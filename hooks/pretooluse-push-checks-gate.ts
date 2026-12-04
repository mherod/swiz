#!/usr/bin/env bun

// PreToolUse hook: Advise on branch/PR/collaboration checks before `git push`.
//
// Hard blocks:
//   0. Behind-remote check — blocks if remote has commits local doesn't have;
//      advises `git pull --rebase --autostash` and /resolve-conflicts skill.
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
import { GhCallLimitReached, withGhCallLimit } from "../src/gh-call-window.ts"
import { detectForkTopology, git } from "../src/git-helpers.ts"
import { usesGithubSsh } from "../src/github-git-transport.ts"
import { githubInvocations } from "../src/github-hook-identity.ts"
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
import { skillAdvice } from "../src/skill-utils.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  formatCurrentSessionUsageWindow,
  getRecentBashCommandsUsedForCurrentSession,
} from "../src/transcript-summary.ts"
import {
  BRANCH_CHECK_RE,
  CI_WAIT_RE,
  hasGitPushForceFlag,
  isGitPushCommand,
  isGitPushDeletion,
  PR_CHECK_RE,
} from "../src/utils/git-utils.ts"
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

async function advisoryFork(cwd: string, lookup: typeof detectForkTopology) {
  try {
    return await withGhCallLimit(() => lookup(cwd))
  } catch (error) {
    if (error instanceof GhCallLimitReached) return undefined
    throw error
  }
}

// eslint-disable-next-line complexity
export async function evaluatePretoolusePushChecksGate(
  input: unknown,
  dependencies: PushChecksGateDependencies = DEFAULT_DEPENDENCIES
): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  if (!isShellTool(hookInput.tool_name ?? "")) return {}

  const command: string = (hookInput.tool_input?.command as string) ?? ""
  if (!isGitPushCommand(command) || isGitPushDeletion(command)) return {}

  const transcriptPath: string = hookInput.transcript_path ?? ""
  if (!transcriptPath) return {}

  const cwd: string = (hookInput.tool_input?.cwd as string) ?? hookInput.cwd ?? process.cwd()

  const behindBlock = await checkLocalBehind(cwd, hasGitPushForceFlag(command), dependencies.spawn)
  if (behindBlock) return behindBlock

  const wipBlock = await checkWipCommits(cwd, dependencies.spawn)
  if (wipBlock) return wipBlock

  const [diffResult, fileNamesResult, priorCommandsResult, globalSettings, projectSettings] =
    await Promise.all([
      dependencies.spawn(["git", "diff", "@{upstream}..HEAD"], { cwd, timeoutMs: 10000 }),
      dependencies.spawn(["git", "diff", "--name-only", "@{upstream}..HEAD"], {
        cwd,
        timeoutMs: 5000,
      }),
      getRecentBashCommandsUsedForCurrentSession(hookInput as Record<string, any>),
      dependencies.readGlobalSettings(),
      dependencies.readProjectSettings(cwd),
    ])

  const eff =
    ((hookInput as Record<string, unknown>)._effectiveSettings as
      | EffectiveSwizSettings
      | undefined) ?? getEffectiveSwizSettings(globalSettings, null, projectSettings)

  const secretBlock = checkSecretsInDiff(diffResult, eff.skipSecretScan)
  if (secretBlock) return secretBlock

  const largeFileResult = await checkLargeFiles(
    fileNamesResult,
    eff.largeFileSizeKb,
    eff.largeFileSizeBlockKb,
    projectSettings?.largeFileAllowPatterns ?? [],
    cwd
  )
  if (largeFileResult.block) return largeFileResult.block

  const sshOnly = await usesSshPush(command, cwd)
  const forkInfo = sshOnly ? undefined : await advisoryFork(cwd, dependencies.detectForkTopology)
  if (forkInfo === undefined) {
    const messages = [
      `Local push checks completed. GitHub PR and CI status are unverified ${sshOnly ? "in SSH-only mode" : "during the GitHub cooldown"}.`,
      ...largeFileResult.warn,
    ]
    if (!priorCommandsResult.some((entry) => BRANCH_CHECK_RE.test(entry)))
      messages.push("Confirm the current branch with git branch --show-current.")
    return preToolUseAllow(messages.join("\n"))
  }

  if (forkInfo && !forkInfo.hasUpstreamRemote) {
    return preToolUseAllow(
      `Fork detected — \`origin\` is a fork of \`${forkInfo.upstreamSlug}\`.\n\n` +
        `Set up the upstream remote for sync:\n` +
        `  git remote add upstream https://github.com/${forkInfo.upstreamSlug}.git\n` +
        `  git fetch upstream\n\n` +
        `After pushing, open a PR against upstream:\n` +
        `  gh pr create --repo ${forkInfo.upstreamSlug}`
    )
  }
  return checkMissingPriorChecks(priorCommandsResult, eff, largeFileResult.warn)
}

async function checkLocalBehind(
  cwd: string,
  isForcePush: boolean,
  spawn: typeof spawnWithTimeout
): Promise<SwizHookOutput | null> {
  if (isForcePush) return null
  const result = await spawn(["git", "rev-list", "--count", "HEAD..@{upstream}"], {
    cwd,
    timeoutMs: 5000,
  })
  const behindCount = parseInt(result.stdout.trim(), 10)
  if (!Number.isNaN(behindCount) && behindCount > 0) {
    const conflictAdvice = skillAdvice(
      "resolve-conflicts",
      "If rebase produces merge conflicts, use the /resolve-conflicts skill to resolve them before pushing.",
      "If rebase produces merge conflicts, resolve them with `git add <file>` and `git rebase --continue`, or abort with `git rebase --abort`."
    )
    return preToolUseDeny(
      `Remote is ahead by ${behindCount} commit${behindCount === 1 ? "" : "s"} — pull before pushing.\n\n` +
        `Run: \`git pull --rebase --autostash\`\n\n` +
        conflictAdvice
    )
  }
  return null
}

async function checkWipCommits(
  cwd: string,
  spawn: typeof spawnWithTimeout
): Promise<SwizHookOutput | null> {
  const WIP_SUBJECT_RE = /^(wip[:\s]|fixup!|squash!)/i
  const subjectsResult = await spawn(["git", "log", "@{upstream}..HEAD", "--format=%s"], {
    cwd,
    timeoutMs: 5000,
  })
  if (subjectsResult.exitCode === 0 && subjectsResult.stdout.trim()) {
    const offending = subjectsResult.stdout
      .trim()
      .split("\n")
      .filter((s) => WIP_SUBJECT_RE.test(s))
    if (offending.length > 0) {
      return preToolUseDeny(
        `Push blocked — outgoing commits contain temporary subjects that must be squashed first.\n\n` +
          `Offending commits:\n` +
          offending.map((s) => `  • ${s}`).join("\n") +
          `\n\nRun: \`git rebase -i --autosquash @{upstream}\` to clean up before pushing.`
      )
    }
  }
  return null
}

function checkSecretsInDiff(
  diffResult: { exitCode: number | null; stdout: string },
  skipSecretScan: boolean
): SwizHookOutput | null {
  if (skipSecretScan || diffResult.exitCode !== 0 || !diffResult.stdout) return null

  const addedLines = diffResult.stdout
    .split("\n")
    .filter((l) => !l.startsWith("-") || l.startsWith("---"))

  const PEM_HEADER = /-----BEGIN\s+(?:RSA |EC |DSA |OPENSSH |)PRIVATE KEY-----/
  const API_KEY_PREFIXES = new RegExp(
    [
      "sk-live-[A-Za-z0-9]{20,}",
      "sk-proj-[A-Za-z0-9]{20,}",
      "ghp_[A-Za-z0-9]{36,}",
      "gho_[A-Za-z0-9]{36,}",
      "ghs_[A-Za-z0-9]{36,}",
      "AKIA[0-9A-Z]{16}",
    ].join("|")
  )

  const secretMatches: string[] = []
  for (const line of addedLines) {
    if (PEM_HEADER.test(line) || API_KEY_PREFIXES.test(line)) {
      secretMatches.push(line.slice(0, 80) + (line.length > 80 ? "…" : ""))
    }
  }

  if (secretMatches.length > 0) {
    return preToolUseDeny(
      `Potential secret or credential detected in outgoing diff — push blocked.\n\n` +
        `Matching lines (truncated):\n` +
        secretMatches.map((l) => `  ${l}`).join("\n") +
        `\n\nInspect with \`git diff @{upstream}..HEAD\`, then:\n` +
        `  1. Remove the secret from the file\n` +
        `  2. Soft-reset to amend: \`git reset --soft HEAD~1\`\n` +
        `  3. Rotate the credential immediately — treat it as compromised\n\n` +
        `To disable this check: \`swiz settings enable skip-secret-scan\``
    )
  }
  return null
}

function globToRegex(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\u2B1B")
      .replace(/\*/g, "[^/]*")
      .replace(/\u2B1B/g, ".*")
      .replace(/\?/g, "[^/]")}$`
  )
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.floor(bytes / 1024)} KB`
}

async function checkLargeFiles(
  fileNamesResult: { exitCode: number | null; stdout: string },
  warnThresholdKb: number,
  blockThresholdKb: number,
  allowPatterns: string[],
  cwd: string
): Promise<{ block: SwizHookOutput | null; warn: string[] }> {
  if (fileNamesResult.exitCode !== 0 || !fileNamesResult.stdout) return { block: null, warn: [] }

  const changedFiles = fileNamesResult.stdout
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean)

  const warnItems: string[] = []
  const blockFiles: string[] = []

  await Promise.all(
    changedFiles.map(async (filePath) => {
      if (allowPatterns.some((p) => globToRegex(p).test(filePath))) return
      const treeEntry = await git(["ls-tree", "HEAD", "--", filePath], cwd)
      if (!treeEntry) return
      const blobHash = treeEntry.split(/\s+/)[2]
      if (!blobHash || blobHash === "0000000000000000000000000000000000000000") return
      const sizeStr = await git(["cat-file", "-s", blobHash], cwd)
      const sizeBytes = parseInt(sizeStr ?? "0", 10)
      if (Number.isNaN(sizeBytes) || sizeBytes === 0) return

      const sizeKb = sizeBytes / 1024
      const label = `${formatSize(sizeBytes)} — ${filePath}`
      if (sizeKb >= blockThresholdKb) {
        blockFiles.push(label)
      } else if (sizeKb >= warnThresholdKb) {
        warnItems.push(`Large file advisory (>${warnThresholdKb} KB): ${label}`)
      }
    })
  )

  if (blockFiles.length > 0) {
    return {
      block: preToolUseDeny(
        `Large file(s) in outgoing batch exceed the ${blockThresholdKb} KB block threshold — push blocked.\n\n` +
          blockFiles.map((f) => `  ${f}`).join("\n") +
          `\n\nTo resolve:\n` +
          `  1. Add the file to .gitignore\n` +
          `  2. Soft-reset to remove it from history: \`git reset --soft HEAD~1\`\n` +
          `  3. Re-commit without the large file\n\n` +
          `To change the threshold: \`swiz settings set large-file-size-block-kb <N>\``
      ),
      warn: warnItems,
    }
  }
  return { block: null, warn: warnItems }
}

interface PushCheckSettings {
  collaborationMode: string
  ci?: boolean
  strictNoDirectMain?: boolean
  trunkMode?: boolean
}

interface PriorCheckStatus {
  hasBranchCheck: boolean
  hasCICheck: boolean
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
    hasCICheck:
      !eff.ci || !modePolicy.prHooksActive
        ? true
        : priorCommands.some((command) => CI_WAIT_RE.test(command)),
    hasPRCheck:
      isAuthoritativeTrunkMode || priorCommands.some((command) => PR_CHECK_RE.test(command)),
    isAuthoritativeTrunkMode,
  }
}

function collectMissingChecks(
  status: PriorCheckStatus,
  collaborationMode: string,
  largeFileWarnItems: string[]
): string[] {
  const missing: string[] = [...largeFileWarnItems]
  if (!status.hasBranchCheck) {
    missing.push("Branch check (not run yet): `git branch --show-current`")
  }
  if (!status.hasPRCheck) {
    missing.push(
      "Open-PR check (not run yet): " +
        "`gh pr list --state open --head $(git branch --show-current)`"
    )
  }
  if (!status.hasCICheck) {
    missing.push(
      `CI check (not run yet, required for ${collaborationMode} mode): ` +
        "`swiz ci-wait $(git rev-parse HEAD) --timeout 300`"
    )
  }
  return missing
}

function buildVerifiedChecksOutput(isAuthoritativeTrunkMode: boolean): SwizHookOutput {
  if (isAuthoritativeTrunkMode) {
    const reason =
      `Continue in pre-push verified mode: All applicable pre-push checks found (branch, CI).\n\n` +
      TRUNK_BRANCH_POLICY_GUIDANCE
    return preToolUseAllowWithContext(reason, TRUNK_BRANCH_POLICY_GUIDANCE, {
      rephrase: false,
    })
  }
  return preToolUseAllow(
    "Continue in pre-push verified mode: All pre-push checks found in transcript (branch, PR, CI)."
  )
}

function buildMissingChecksOutput(
  missing: string[],
  isAuthoritativeTrunkMode: boolean
): SwizHookOutput {
  const verificationScope = isAuthoritativeTrunkMode ? "branch/CI" : "branch/PR/CI"
  const advisoryFooter = isAuthoritativeTrunkMode
    ? TRUNK_BRANCH_POLICY_GUIDANCE
    : `Consider running these checks to avoid pushing large work directly\n` +
      `to main in a collaborative repo, or creating duplicate PRs.`

  const advisoryReason =
    `Pre-push advisory mode: ${verificationScope} verification is incomplete.\n\n` +
    formatActionPlan(missing, {
      header: `The following checks have not been run recently (${formatCurrentSessionUsageWindow()}):`,
    }) +
    `\n\n${advisoryFooter}`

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
    status.hasBranchCheck &&
    status.hasPRCheck &&
    status.hasCICheck &&
    largeFileWarnItems.length === 0

  if (allChecksFound) {
    return buildVerifiedChecksOutput(status.isAuthoritativeTrunkMode)
  }

  const missing = collectMissingChecks(status, eff.collaborationMode, largeFileWarnItems)
  return buildMissingChecksOutput(missing, status.isAuthoritativeTrunkMode)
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
