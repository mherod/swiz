/**
 * Shared skill usage detection helpers.
 *
 * These helpers intentionally cover both native Skill-tool invocations and
 * direct SKILL.md reads, because agents without a Skill tool load skills by
 * opening the skill file directly.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { extractSkillNamesFromCodexSkillQueryCode } from "./skill-query-usage.ts"
import {
  extractCodexExecCommands,
  isShellFileReadSegment,
  splitShellSegments,
} from "./utils/shell-patterns.ts"

interface SkillUsageToolInput {
  args?: string
  command?: string
  cmd?: string
  file_path?: string
  path?: string
  paths?: string[]
  skill?: string
}

interface SkillInvocationPreamble {
  /** Inferred skill name without a leading slash, when the preamble exposes it. */
  name: string | null
  /** Text before the skill body preamble, trimmed for display. */
  rest: string
}

const SKILL_MD_DIRECTORY_PATH_RE =
  /(?:^|[\\/])\.?skills[\\/](?:[^\\/\s"'`]+[\\/])*([a-z][a-z0-9-]*)[\\/]SKILL\.md\b/gi
const SKILL_MD_BASENAME_PATH_RE = /(?:^|[\\/])([a-z][a-z0-9-]*)[\\/]SKILL\.md\b/gi
const SWIZ_SKILL_COMMAND_RE = /^(?:swiz\s+skill|bun\s+run\s+(?:\.\/)?index\.ts\s+skill)\b(.*)$/i
const SWIZ_SKILL_MANAGEMENT_FLAG_RE =
  /(?:^|\s)--(?:sync|sync-gemini|convert|to-command)(?:[=\s]|$)/i
const SKILL_NAME_RE = /^[a-z][a-z0-9-]*$/

// Claude may put the command message before the name. Never scan examples or arguments for tags.
const COMMAND_NAME_RE =
  /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/?([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?)<\/command-name>(?=\s*(?:$|<command-(?:message|args)>|Base directory\b))/
// Local controls use the same tags and queue entries but must not evict recent skills.
const BUILTIN_SLASH_COMMANDS = new Set([
  "clear",
  "compact",
  "config",
  "context",
  "cost",
  "effort",
  "exit",
  "help",
  "hooks",
  "login",
  "logout",
  "mcp",
  "model",
  "permissions",
  "resume",
  "stats",
  "status",
  "theme",
])
const QUEUED_SKILL_PROMPT_RE = /^\s*[/$]([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?)\b/
const CODEX_ATTACHED_SKILL_LINK_RE = /\[\$([a-z][a-z0-9-]*)\]\(\s*<?([^\n)>]+SKILL\.md)>?\s*\)/gi
const CODEX_INJECTED_SKILL_RE =
  /<skill>\s*<name>\s*([a-z][a-z0-9-]*)\s*<\/name>\s*<path>\s*([^<]+SKILL\.md)\s*<\/path>/gi
const SKILL_DIR_BANNER_RE =
  /Base directory for this skill:\s*(\S*?)[\\/]skills[\\/]([a-z][a-z0-9-]*)\b/g
/** Owning plugin of a skills root: cache/<marketplace>/<plugin>/<version> or synced/<id>/<plugin>~g<N>. */
const PLUGIN_ROOT_RE =
  /[\\/]plugins[\\/](?:cache[\\/][^\\/]+[\\/]([^\\/]+)[\\/][^\\/]+|synced[\\/][^\\/]+[\\/]([^\\/]+?)(?:~g\d+)?)$/
/** Some marketplaces sync a plugin into a folder named by its catalog id instead of its name. */
const PLUGIN_ID_DIRECTORY_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const SKILL_BASE_DIR_RE = /^Base directory for this skill:\s*(.+)$/im
const SKILL_BASE_DIR_START_RE = /^\s*Base directory for this skill:/i
const SKILL_CONTENT_HEAD_RE = /^SKILL CONTENT\s+(\S+)/im
const SKILL_CONTENT_START_RE = /^\s*SKILL CONTENT\s+\S+/i

function pushUniqueSkill(skills: string[], skill: string | undefined): void {
  if (skill && !skills.includes(skill)) skills.push(skill)
}

function bareSkillName(skill: string): string {
  return skill.slice(skill.lastIndexOf(":") + 1)
}

/**
 * Drop repeats, including the bare name of a plugin skill already listed as `plugin:skill`.
 * One plugin invocation is detected under both names: the Skill tool input carries the
 * prefix and the activation banner's skill directory does not. For presentation only —
 * gates match on bare names, so detection must keep reporting both.
 */
export function collapseSkillAliases(skills: readonly string[]): string[] {
  const unique = [...new Set(skills)]
  const pluginSkills = new Set(unique.filter((s) => s.includes(":")).map(bareSkillName))
  return unique.filter((s) => s.includes(":") || !pluginSkills.has(s))
}

/** Shortest unambiguous labels: the plugin prefix stays only when two plugins share a skill name. */
export function compactSkillLabels(skills: readonly string[]): string[] {
  const collapsed = collapseSkillAliases(skills)
  const bareNames = collapsed.map(bareSkillName)
  return collapsed.map((skill, i) => {
    const bare = bareNames[i]!
    return bareNames.indexOf(bare) === bareNames.lastIndexOf(bare) ? bare : skill
  })
}

/** Plugins that own the given skills, in first-use order. */
export function pluginNamesFromSkills(skills: readonly string[]): string[] {
  const owned = skills.filter((s) => s.includes(":"))
  return [...new Set(owned.map((s) => s.slice(0, s.indexOf(":"))))]
}

function extractSkillNamesFromSkillMdPathText(
  text: string,
  options: { allowBasenamePath?: boolean } = {}
): string[] {
  const skills: string[] = []
  for (const match of text.matchAll(SKILL_MD_DIRECTORY_PATH_RE)) {
    pushUniqueSkill(skills, match[1])
  }
  if (!options.allowBasenamePath) return skills
  for (const match of text.matchAll(SKILL_MD_BASENAME_PATH_RE)) {
    pushUniqueSkill(skills, match[1])
  }
  return skills
}

export function extractSkillNameFromSkillMdPathText(
  text: string,
  options: { allowBasenamePath?: boolean } = {}
): string | null {
  return extractSkillNamesFromSkillMdPathText(text, options)[0] ?? null
}

export function extractSkillNamesFromShellSkillReadCommand(command: string): string[] {
  const skills: string[] = []
  for (const segment of splitShellSegments(command)) {
    if (!isShellFileReadSegment(segment)) continue
    for (const skill of extractSkillNamesFromSkillMdPathText(segment, {
      allowBasenamePath: true,
    })) {
      pushUniqueSkill(skills, skill)
    }
  }
  return skills
}

function extractSkillNameFromSwizSkillSegment(segment: string): string | null {
  const match = segment.trim().match(SWIZ_SKILL_COMMAND_RE)
  const args = match?.[1]?.trim() ?? ""
  if (!args || SWIZ_SKILL_MANAGEMENT_FLAG_RE.test(args)) return null
  const skill = args.match(/(?:^|\s)([a-z][a-z0-9-]*)(?=\s|$)/i)?.[1]?.toLowerCase()
  return skill && SKILL_NAME_RE.test(skill) ? skill : null
}

function extractSkillNamesFromSwizSkillCommand(command: string): string[] {
  const skills: string[] = []
  for (const segment of splitShellSegments(command)) {
    pushUniqueSkill(skills, extractSkillNameFromSwizSkillSegment(segment) ?? undefined)
  }
  return skills
}

export function extractSkillNamesFromShellSkillUsageCommand(command: string): string[] {
  const skills = extractSkillNamesFromShellSkillReadCommand(command)
  for (const skill of extractSkillNamesFromSwizSkillCommand(command)) {
    pushUniqueSkill(skills, skill)
  }
  return skills
}

/** Extract skill usage from the JavaScript body of Codex's `exec` custom tool wrapper. */
export function extractSkillNamesFromCodexExecCode(code: string): string[] {
  const skills = extractSkillNamesFromCodexSkillQueryCode(code)
  for (const command of extractCodexExecCommands(code)) {
    for (const skill of extractSkillNamesFromShellSkillUsageCommand(command)) {
      pushUniqueSkill(skills, skill)
    }
  }
  return skills
}

export function extractSkillNameFromToolInput(
  input: SkillUsageToolInput | undefined
): string | null {
  const skill = input?.skill
  if (typeof skill !== "string") return null
  const trimmed = skill.trim()
  return trimmed || null
}

export function formatSkillToolInputDetail(input: SkillUsageToolInput | undefined): string | null {
  const skill = extractSkillNameFromToolInput(input)
  if (!skill) return null
  return typeof input?.args === "string" && input.args ? `${skill} ${input.args}` : skill
}

export function extractPathValuesFromToolInput(input: SkillUsageToolInput | undefined): string[] {
  if (!input) return []
  const paths = [input.file_path, input.path].filter((value): value is string => Boolean(value))
  if (Array.isArray(input.paths)) paths.push(...input.paths.filter(Boolean))
  return paths
}

export function extractSkillNamesFromPathValues(paths: string[]): string[] {
  const skills: string[] = []
  for (const path of paths) {
    for (const skill of extractSkillNamesFromSkillMdPathText(path)) {
      pushUniqueSkill(skills, skill)
    }
  }
  return skills
}

export function extractSkillNameFromCapturedSkillDetail(detail: string): string | null {
  const trimmed = detail.trim()
  if (!trimmed) return null
  const [skill] = trimmed.split(/\s+/, 1)
  return skill || null
}

export function extractSkillNameFromCommandTag(text: string): string | null {
  const name = COMMAND_NAME_RE.exec(text)?.[1]
  return name && !BUILTIN_SLASH_COMMANDS.has(name) ? name : null
}

const pluginManifestSchema = z.object({ name: z.string().min(1) })

/** Successful lookups only: transcript scans repeat them, and a missing folder may be synced again. */
const manifestPluginNames = new Map<string, string>()

function pluginNameFromManifest(pluginRoot: string): string | null {
  const known = manifestPluginNames.get(pluginRoot)
  if (known) return known
  try {
    const manifestPath = join(pluginRoot, ".claude-plugin", "plugin.json")
    const { name } = pluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")))
    manifestPluginNames.set(pluginRoot, name)
    return name
  } catch {
    return null
  }
}

/** Plugin that owns a skills root, or null when there is none or only its catalog id is known. */
function owningPluginName(skillsRoot: string): string | null {
  const match = PLUGIN_ROOT_RE.exec(skillsRoot)
  const directory = match?.[1] ?? match?.[2]
  if (!directory) return null
  return PLUGIN_ID_DIRECTORY_RE.test(directory) ? pluginNameFromManifest(skillsRoot) : directory
}

function extractSkillNamesFromActivationBanner(text: string): string[] {
  if (!text) return []
  const skills: string[] = []
  for (const match of text.matchAll(SKILL_DIR_BANNER_RE)) {
    const skill = match[2]
    if (!skill) continue
    const plugin = owningPluginName(match[1] ?? "")
    if (plugin) skills.push(`${plugin}:${skill}`)
    skills.push(skill)
  }
  return skills
}

/** Accept app-attached skills only when the declared name matches the SKILL.md target path. */
function extractSkillNamesFromCodexAttachments(text: string): string[] {
  const skills: string[] = []
  for (const pattern of [CODEX_ATTACHED_SKILL_LINK_RE, CODEX_INJECTED_SKILL_RE]) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]?.toLowerCase()
      const path = match[2] ?? ""
      if (!name || !extractSkillNamesFromSkillMdPathText(path).includes(name)) continue
      pushUniqueSkill(skills, name)
    }
  }
  return skills
}

export function extractSkillNameFromSlashPrompt(text: string | undefined | null): string | null {
  if (!text) return null
  const name = QUEUED_SKILL_PROMPT_RE.exec(text)?.[1]
  if (name && text.trimStart().startsWith("/") && BUILTIN_SLASH_COMMANDS.has(name)) return null
  return name ?? null
}

export function stripUserQueryWrapper(text: string): string {
  const match = text.match(/^\s*<user_query>\s*([\s\S]*?)\s*<\/user_query>\s*$/)
  return match?.[1]?.trim() ?? text
}

export function startsWithSkillInvocationPreamble(text: string): boolean {
  return SKILL_BASE_DIR_START_RE.test(text) || SKILL_CONTENT_START_RE.test(text)
}

function lastPathSegment(path: string): string | null {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? null
}

export function extractSkillInvocationPreamble(text: string): SkillInvocationPreamble | null {
  const baseMatch = SKILL_BASE_DIR_RE.exec(text)
  if (baseMatch) {
    const path = baseMatch[1]!.trim()
    return { name: lastPathSegment(path), rest: text.slice(0, baseMatch.index).trim() }
  }

  const headMatch = SKILL_CONTENT_HEAD_RE.exec(text)
  if (headMatch) {
    return { name: headMatch[1]!.trim() || null, rest: text.slice(0, headMatch.index).trim() }
  }

  return null
}

export function extractSkillNamesFromUserText(text: string): string[] {
  const skills: string[] = []
  for (const skill of extractSkillNamesFromCodexAttachments(text)) pushUniqueSkill(skills, skill)
  for (const skill of extractSkillNamesFromActivationBanner(text)) pushUniqueSkill(skills, skill)
  pushUniqueSkill(skills, extractSkillNameFromCommandTag(text) ?? undefined)
  const promptedSkill = extractSkillNameFromSlashPrompt(text)
  pushUniqueSkill(skills, promptedSkill ?? undefined)
  return skills
}
