#!/usr/bin/env bun

// SessionStart hook: Inject project health snapshot as additionalContext

import { join } from "node:path"
import {
  getUnpushedCommitCount,
  ghJsonViaDaemon as ghJson,
  git,
  hasGhCli,
  isGitHubRemote,
} from "../src/git-helpers.ts"
import { deferredGithubCheck, optionalGithubCheck } from "../src/github-advisories.ts"
import { getHomeDir } from "../src/home.ts"
import { type GitRepoResolver, isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHook, SwizHookOutput } from "../src/SwizHook.ts"
import { buildContextHookOutput, runSwizHookAsMain } from "../src/SwizHook.ts"
import { sessionStartHookInputSchema } from "../src/schemas.ts"
import { readSessionStartStateInfo } from "./sessionstart-state-utils.ts"

interface PluginEnvRequirement {
  plugin: string
  envVar: string
}

const KNOWN_PLUGIN_ENV: PluginEnvRequirement[] = [
  {
    plugin: "github@claude-plugins-official",
    envVar: "GITHUB_PERSONAL_ACCESS_TOKEN",
  },
  {
    plugin: "greptile@claude-plugins-official",
    envVar: "GREPTILE_API_KEY",
  },
]

async function checkPluginEnv(): Promise<string[]> {
  const warnings: string[] = []
  const settingsPath = join(getHomeDir(), ".claude", "settings.json")

  let enabledPlugins: Record<string, boolean> = {}
  try {
    const settings = (await Bun.file(settingsPath).json()) as {
      enabledPlugins?: Record<string, boolean>
    }
    enabledPlugins = settings.enabledPlugins ?? {}
  } catch {
    return warnings
  }

  for (const req of KNOWN_PLUGIN_ENV) {
    if (!enabledPlugins[req.plugin]) continue
    if (process.env[req.envVar]) continue
    warnings.push(`${req.plugin}: missing ${req.envVar}`)
  }

  return warnings
}

async function collectGitStatus(cwd: string): Promise<string> {
  const branch = await git(["branch", "--show-current"], cwd)
  const porcelain = await git(["status", "--porcelain"], cwd)
  const uncommitted = porcelain ? porcelain.split("\n").length : 0
  const ahead = await getUnpushedCommitCount(cwd)
  return `Git: branch=${branch}, uncommitted=${uncommitted}, unpushed=${ahead}.`
}

async function collectPrInfo(cwd: string): Promise<string | null> {
  const prs = await ghJson<Array<{ reviewDecision?: string }>>(
    ["pr", "list", "--state", "open", "--limit", "5", "--json", "number,title,reviewDecision"],
    cwd
  )
  if (!prs?.length) return null
  const changesReq = prs.filter((p) => p.reviewDecision === "CHANGES_REQUESTED").length
  let info = `PRs: ${prs.length} open`
  if (changesReq > 0) info += `, ${changesReq} need changes`
  return `${info}.`
}

async function collectCiInfo(branch: string, cwd: string): Promise<string | null> {
  const runs = await ghJson<Array<{ status: string; conclusion: string; workflowName: string }>>(
    ["run", "list", "--branch", branch, "--limit", "1", "--json", "status,conclusion,workflowName"],
    cwd
  )
  const run = runs?.[0]
  if (!run) return null
  const detail = run.status === "completed" ? run.conclusion : run.status
  return `CI (${run.workflowName}): ${detail}.`
}

async function collectGitHubParts(cwd: string, branch: string): Promise<string[]> {
  if (!hasGhCli()) return []
  const parts: string[] = []
  const prInfo = await collectPrInfo(cwd)
  if (prInfo) parts.push(prInfo)
  if (branch) {
    const ciInfo = await collectCiInfo(branch, cwd)
    if (ciInfo) parts.push(ciInfo)
  }
  return parts
}

export async function evaluateSessionstartHealthSnapshot(
  input: unknown,
  resolveGitRepo?: GitRepoResolver
): Promise<SwizHookOutput> {
  const hookInput = sessionStartHookInputSchema.parse(input)
  const cwd = hookInput.cwd
  if (!cwd) return {}

  const parts: string[] = []

  const pluginWarnings = await checkPluginEnv()
  if (pluginWarnings.length > 0) {
    parts.push(`[ENV] ${pluginWarnings.join(" | ")}`)
  }

  const stateInfo = await readSessionStartStateInfo(cwd)
  if (stateInfo) {
    parts.push(`State: ${stateInfo.state} → [${stateInfo.transitions.join(", ")}]`)
  }

  if (
    !(await isGitRepoForHookPayload(hookInput, cwd, resolveGitRepo)) ||
    !(await isGitHubRemote(cwd))
  ) {
    if (parts.length > 0) return buildContextHookOutput("SessionStart", parts.join(" "))
    return {}
  }

  parts.push(await collectGitStatus(cwd))

  const branch = await git(["branch", "--show-current"], cwd)
  const githubParts = await optionalGithubCheck(() => collectGitHubParts(cwd, branch))
  if (githubParts !== deferredGithubCheck) parts.push(...githubParts)

  if (parts.length > 0) return buildContextHookOutput("SessionStart", parts.join(" "))
  return {}
}

const sessionstartHealthSnapshot: SwizHook<Record<string, any>> = {
  name: "sessionstart-health-snapshot",
  event: "sessionStart",
  matcher: "startup",
  timeout: 10,
  run(input) {
    return evaluateSessionstartHealthSnapshot(input)
  },
}

export default sessionstartHealthSnapshot

if (import.meta.main) {
  await runSwizHookAsMain(sessionstartHealthSnapshot)
}
