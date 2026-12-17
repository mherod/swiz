import { gte, valid } from "semver"
import type { AgentDef } from "../../agents.ts"
import { PRE_SKILL_MINIMUM_CLAUDE_VERSION } from "../../dispatch/pre-skill-shell-command.ts"
import { type SpawnWithTimeoutResult, spawnWithTimeout } from "../../utils/process-utils.ts"

export interface AgentInstallCapabilities {
  /** Canonical events already handled by the trusted Codex plugin. */
  codexPluginEvents?: ReadonlySet<string>
  /** Undefined is a static build target; installation always resolves Claude's capability. */
  preSkillShellCommand?: "supported" | "unsupported" | "unknown"
  claudeVersion?: string
}

function capabilitiesFromVersionOutput(result: SpawnWithTimeoutResult): AgentInstallCapabilities {
  if (result.exitCode !== 0 || result.timedOut || result.aborted) {
    return { preSkillShellCommand: "unknown" }
  }
  const version = valid((result.stdout.trim() || result.stderr.trim()).split(/\s+/)[0] ?? "")
  if (!version) return { preSkillShellCommand: "unknown" }
  return {
    claudeVersion: version,
    preSkillShellCommand: gte(version, PRE_SKILL_MINIMUM_CLAUDE_VERSION)
      ? "supported"
      : "unsupported",
  }
}

/** A version-only probe; this never starts an agent session or executes a skill. */
export async function resolveAgentInstallCapabilities(
  agent: AgentDef,
  run: typeof spawnWithTimeout = spawnWithTimeout
): Promise<AgentInstallCapabilities> {
  if (agent.id !== "claude") return {}
  try {
    const result = await run([agent.binary, "--version"], {
      timeoutMs: 2_000,
      sigkillGraceMs: 100,
      killProcessGroup: true,
    })
    return capabilitiesFromVersionOutput(result)
  } catch {
    return { preSkillShellCommand: "unknown" }
  }
}

export function agentInstallCompatibilityWarning(
  capabilities: AgentInstallCapabilities
): string | undefined {
  const status = capabilities.preSkillShellCommand
  if (status === undefined || status === "supported") return
  const requirement = `PreSkillShellCommand requires Claude Code ${PRE_SKILL_MINIMUM_CLAUDE_VERSION} or newer.`
  return status === "unknown"
    ? `${requirement} Could not verify the CLI version, so no new entry was added; existing entries are preserved. Verify the runtime used by your client, then re-run swiz install.`
    : `${requirement} Found ${capabilities.claudeVersion}; update Claude Code and re-run swiz install to protect injected skill commands.`
}
