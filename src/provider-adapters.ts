import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import type { AgentSettingsId } from "./agent-paths.ts"
import type { AgentDef } from "./agents.ts"
import { getHomeDir } from "./home.ts"
import { projectKeyFromCwd } from "./project-key.ts"
import {
  canonicalMemoryPath,
  isProjectGuide,
  projectMemorySources,
  resolveProjectMemory,
} from "./project-memory.ts"

type ProviderAgentId = AgentSettingsId
export type TranscriptProviderId = ProviderAgentId | "antigravity"

export interface ProviderConfig {
  agentId: ProviderAgentId
  configDir: string
  projectFiles: string[]
  ruleExtensions: string[]
  skillDir?: string
}

interface ProviderRuleDirs {
  project: string | null
  global: string | null
}

interface ProviderMemorySource {
  label: string
  path: string
}

export interface ProviderTaskRoots {
  tasksDir: string
  projectsDir: string
}

interface ProviderAdapter {
  id: ProviderAgentId
  config: ProviderConfig
  getHomeDir(): string
  getProjectStateDir(projectDir: string): string
  getProjectFiles(projectDir: string): string[]
  getRuleDirs(projectDir: string): ProviderRuleDirs
  getMemorySources(projectDir: string): ProviderMemorySource[] | Promise<ProviderMemorySource[]>
  getTranscriptProviders(): Set<TranscriptProviderId>
  getSessionDir(): string
  getSkillDirs(): string[]
  getTaskRoots(): ProviderTaskRoots | null
}

function projectPath(projectDir: string, ...parts: string[]): string {
  return join(projectDir, ...parts)
}

async function scanRuleDir(dirPath: string, extensions: string[]): Promise<string[]> {
  if (!existsSync(dirPath)) return []

  const files: string[] = []
  try {
    for (const entry of await readdir(dirPath)) {
      if (extensions.some((ext) => entry.endsWith(ext))) {
        files.push(join(dirPath, entry))
      }
    }
  } catch {
    // Ignore read errors for optional provider directories.
  }

  return files
}

async function appendRuleDirEntries(
  sources: ProviderMemorySource[],
  dirPath: string,
  extensions: string[],
  missingDirLabel: string,
  labelForEntry: (entryName: string) => string
): Promise<void> {
  if (!existsSync(dirPath)) {
    sources.push({ label: missingDirLabel, path: dirPath })
    return
  }

  for (const file of await scanRuleDir(dirPath, extensions)) {
    sources.push({ label: labelForEntry(basename(file)), path: file })
  }
}

const CLAUDE_CONFIG: ProviderConfig = {
  agentId: "claude",
  configDir: ".claude",
  projectFiles: ["CLAUDE.md"],
  ruleExtensions: [".md"],
  skillDir: "skills",
}

const CURSOR_CONFIG: ProviderConfig = {
  agentId: "cursor",
  configDir: ".cursor",
  projectFiles: [".cursorrules"],
  ruleExtensions: [".md", ".mdc"],
  skillDir: "skills",
}

const GEMINI_CONFIG: ProviderConfig = {
  agentId: "gemini",
  configDir: ".gemini",
  projectFiles: ["GEMINI.md", ".gemini/GEMINI.md"],
  ruleExtensions: [".md"],
  skillDir: "skills",
}

const CODEX_CONFIG: ProviderConfig = {
  agentId: "codex",
  configDir: ".codex",
  projectFiles: ["AGENTS.md"],
  ruleExtensions: [".md"],
  skillDir: "skills",
}

// Antigravity (`agy`) is Gemini-based: it shares ~/.gemini for global rules and
// skills, but keeps its own session state under ~/.gemini/antigravity-cli
// (brain/<uuid>/task.md task artifacts and conversations/<uuid>.pb transcripts).
const ANTIGRAVITY_CONFIG: ProviderConfig = {
  agentId: "antigravity",
  configDir: join(".gemini", "antigravity-cli"),
  projectFiles: ["GEMINI.md", ".gemini/GEMINI.md"],
  ruleExtensions: [".md"],
  skillDir: "skills",
}

const PROVIDER_ADAPTERS: Record<ProviderAgentId, ProviderAdapter> = {
  claude: {
    id: "claude",
    config: CLAUDE_CONFIG,
    getHomeDir() {
      return join(getHomeDir(), CLAUDE_CONFIG.configDir)
    },
    getProjectStateDir(projectDir: string) {
      return join(getHomeDir(), ".claude", "projects", projectKeyFromCwd(projectDir), "memory")
    },
    getProjectFiles(projectDir: string) {
      return CLAUDE_CONFIG.projectFiles.map((file) => projectPath(projectDir, file))
    },
    getRuleDirs() {
      return { project: null, global: null }
    },
    async getMemorySources(projectDir: string) {
      const memoryDir = this.getProjectStateDir(projectDir)
      const projectMemoryPath = join(memoryDir, "MEMORY.md")

      const sources: ProviderMemorySource[] = [
        { label: "Project rules", path: projectPath(projectDir, "CLAUDE.md") },
        { label: "Project memory", path: projectMemoryPath },
      ]

      for (const file of await scanRuleDir(memoryDir, this.config.ruleExtensions)) {
        if (file === projectMemoryPath) continue
        sources.push({ label: `Project memory (${basename(file)})`, path: file })
      }

      sources.push({ label: "Global rules", path: join(this.getHomeDir(), "CLAUDE.md") })
      return sources
    },
    getTranscriptProviders() {
      return new Set<TranscriptProviderId>(["claude"])
    },
    getSessionDir() {
      return join(getHomeDir(), ".claude", "projects")
    },
    getSkillDirs() {
      return [join(this.getHomeDir(), "skills")]
    },
    getTaskRoots() {
      return {
        tasksDir: join(this.getHomeDir(), "tasks"),
        projectsDir: join(this.getHomeDir(), "projects"),
      }
    },
  },

  cursor: {
    id: "cursor",
    config: CURSOR_CONFIG,
    getHomeDir() {
      return join(getHomeDir(), CURSOR_CONFIG.configDir)
    },
    getProjectStateDir(projectDir: string) {
      return projectDir
    },
    getProjectFiles(projectDir: string) {
      return CURSOR_CONFIG.projectFiles.map((file) => projectPath(projectDir, file))
    },
    getRuleDirs(projectDir: string) {
      return {
        project: join(projectDir, ".cursor", "rules"),
        global: join(this.getHomeDir(), "rules"),
      }
    },
    async getMemorySources(projectDir: string) {
      const sources: ProviderMemorySource[] = []

      for (const file of this.getProjectFiles(projectDir)) {
        sources.push({ label: "Project rules (.cursorrules)", path: file })
      }

      const ruleDirs = this.getRuleDirs(projectDir)
      if (ruleDirs.project) {
        await appendRuleDirEntries(
          sources,
          ruleDirs.project,
          this.config.ruleExtensions,
          "Project rules dir",
          (entryName) => `Project rule (${entryName})`
        )
      }

      if (ruleDirs.global) {
        await appendRuleDirEntries(
          sources,
          ruleDirs.global,
          this.config.ruleExtensions,
          "Global rules dir",
          (entryName) => `Global rule (${entryName})`
        )
      }

      return sources
    },
    getTranscriptProviders() {
      return new Set<TranscriptProviderId>(["cursor"])
    },
    getSessionDir() {
      return join(getHomeDir(), ".cursor", "chats")
    },
    getSkillDirs() {
      return [join(this.getHomeDir(), "skills")]
    },
    getTaskRoots() {
      return {
        tasksDir: join(this.getHomeDir(), "tasks"),
        projectsDir: this.getSessionDir(),
      }
    },
  },

  gemini: {
    id: "gemini",
    config: GEMINI_CONFIG,
    getHomeDir() {
      return join(getHomeDir(), GEMINI_CONFIG.configDir)
    },
    getProjectStateDir(projectDir: string) {
      return projectDir
    },
    getProjectFiles(projectDir: string) {
      return GEMINI_CONFIG.projectFiles.map((file) => projectPath(projectDir, file))
    },
    getRuleDirs(projectDir: string) {
      return {
        project: join(projectDir, ".gemini", "rules"),
        global: join(this.getHomeDir(), "rules"),
      }
    },
    getMemorySources(projectDir: string) {
      const sources: ProviderMemorySource[] = []

      for (const file of this.getProjectFiles(projectDir)) {
        if (!file.endsWith("GEMINI.md")) continue
        const label = file.includes(".gemini") ? "Project rules (.gemini/)" : "Project rules"
        sources.push({ label, path: file })
      }

      sources.push({ label: "Global rules", path: join(this.getHomeDir(), "GEMINI.md") })
      return sources
    },
    getTranscriptProviders() {
      return new Set<TranscriptProviderId>(["gemini", "antigravity"])
    },
    getSessionDir() {
      return this.getHomeDir()
    },
    getSkillDirs() {
      const antigravityRoot = join(this.getHomeDir(), "antigravity")
      return [
        join(this.getHomeDir(), "skills"),
        join(antigravityRoot, "skills"),
        join(antigravityRoot, "global_skills"),
      ]
    },
    getTaskRoots() {
      return {
        tasksDir: join(this.getHomeDir(), "tasks"),
        projectsDir: join(this.getHomeDir(), "projects"),
      }
    },
  },

  codex: {
    id: "codex",
    config: CODEX_CONFIG,
    getHomeDir() {
      return join(getHomeDir(), CODEX_CONFIG.configDir)
    },
    getProjectStateDir(projectDir: string) {
      return projectDir
    },
    getProjectFiles(projectDir: string) {
      return CODEX_CONFIG.projectFiles.map((file) => projectPath(projectDir, file))
    },
    getRuleDirs() {
      return { project: null, global: null }
    },
    getMemorySources(projectDir: string) {
      return [
        { label: "Project rules", path: projectPath(projectDir, "AGENTS.md") },
        { label: "Global rules", path: join(this.getHomeDir(), "AGENTS.md") },
        { label: "Global instructions", path: join(this.getHomeDir(), "instructions.md") },
      ]
    },
    getTranscriptProviders() {
      return new Set<TranscriptProviderId>(["codex"])
    },
    getSessionDir() {
      return this.getHomeDir()
    },
    getSkillDirs() {
      return [join(this.getHomeDir(), "skills")]
    },
    getTaskRoots() {
      return {
        tasksDir: join(this.getHomeDir(), "tasks"),
        projectsDir: join(this.getHomeDir(), "projects"),
      }
    },
  },

  antigravity: {
    id: "antigravity",
    config: ANTIGRAVITY_CONFIG,
    getHomeDir() {
      return join(getHomeDir(), ".gemini", "antigravity-cli")
    },
    getProjectStateDir(projectDir: string) {
      return projectDir
    },
    getProjectFiles(projectDir: string) {
      return ANTIGRAVITY_CONFIG.projectFiles.map((file) => projectPath(projectDir, file))
    },
    getRuleDirs(projectDir: string) {
      return {
        project: join(projectDir, ".gemini", "rules"),
        global: join(getHomeDir(), ".gemini", "rules"),
      }
    },
    getMemorySources(projectDir: string) {
      const sources: ProviderMemorySource[] = []
      for (const file of this.getProjectFiles(projectDir)) {
        if (!file.endsWith("GEMINI.md")) continue
        const label = file.includes(".gemini") ? "Project rules (.gemini/)" : "Project rules"
        sources.push({ label, path: file })
      }
      sources.push({ label: "Global rules", path: join(getHomeDir(), ".gemini", "GEMINI.md") })
      return sources
    },
    getTranscriptProviders() {
      return new Set<TranscriptProviderId>(["antigravity"])
    },
    getSessionDir() {
      // Conversation transcripts are protobuf (<uuid>.pb), keyed by the same
      // UUID as the brain/<uuid> task-artifact directories.
      return join(this.getHomeDir(), "conversations")
    },
    getSkillDirs() {
      // Antigravity shares the Gemini skill roots; it has no skills dir of its own.
      return [join(getHomeDir(), ".gemini", "skills")]
    },
    getTaskRoots() {
      // Tasks live as brain/<uuid>/task.md markdown checklists, not a JSON store.
      return {
        tasksDir: join(this.getHomeDir(), "brain"),
        projectsDir: join(this.getHomeDir(), "conversations"),
      }
    },
  },
}

function resolveProviderId(agent: AgentDef | string): ProviderAgentId | null {
  const agentId = typeof agent === "string" ? agent : agent.id
  return agentId in PROVIDER_ADAPTERS ? (agentId as ProviderAgentId) : null
}

export function getProviderAdapter(agent: AgentDef | string): ProviderAdapter | null {
  const id = resolveProviderId(agent)
  if (!id) return null
  const adapter = PROVIDER_ADAPTERS[id]
  return {
    ...adapter,
    async getMemorySources(projectDir: string) {
      const location = await resolveProjectMemory(projectDir)
      const existing = await adapter.getMemorySources(projectDir)
      if (!location) return existing
      const sources = await projectMemorySources(location)
      // The selected project guide replaces either provider's filename. Keep
      // provider-specific rules (e.g. GEMINI.md) unless they alias that guide.
      const paths = new Set(sources.map((source) => canonicalMemoryPath(source.path)))
      for (const source of existing) {
        if (source.label.startsWith("Project memory")) continue
        const physical = canonicalMemoryPath(source.path)
        if (source.label.startsWith("Project rules") && isProjectGuide(physical)) continue
        if (paths.has(physical)) continue
        paths.add(physical)
        sources.push(source)
      }
      return sources
    },
  }
}

export function listProviderAdapters(): ProviderAdapter[] {
  return Object.keys(PROVIDER_ADAPTERS).map((id) => getProviderAdapter(id)!)
}

export function getTranscriptProvidersForAgent(
  agent: AgentDef | string
): Set<TranscriptProviderId> {
  const adapter = getProviderAdapter(agent)
  return adapter ? adapter.getTranscriptProviders() : new Set<TranscriptProviderId>()
}

export function getProviderTaskRoots(agent: AgentDef | string): ProviderTaskRoots | null {
  const adapter = getProviderAdapter(agent)
  return adapter?.getTaskRoots() ?? null
}
