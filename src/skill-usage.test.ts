import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import {
  compactSkillLabels,
  extractSkillInvocationPreamble,
  extractSkillNameFromCapturedSkillDetail,
  extractSkillNameFromSkillMdPathText,
  extractSkillNameFromSlashPrompt,
  extractSkillNamesFromCodexExecCode,
  extractSkillNamesFromShellSkillReadCommand,
  extractSkillNamesFromShellSkillUsageCommand,
  extractSkillNamesFromUserText,
  formatSkillToolInputDetail,
  pluginNamesFromSkills,
} from "./skill-usage.ts"
import { useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-skill-usage-")

describe("skill usage detection", () => {
  it("extracts skill names from SKILL.md paths", () => {
    expect(extractSkillNameFromSkillMdPathText("/Users/me/.codex/skills/commit/SKILL.md")).toBe(
      "commit"
    )
    expect(extractSkillNameFromSkillMdPathText("~/.../push/SKILL.md")).toBeNull()
  })

  it("treats read-only shell SKILL.md access as a skill invocation", () => {
    expect(
      extractSkillNamesFromShellSkillReadCommand("sed -n '1,200p' ~/.agents/skills/push/SKILL.md")
    ).toEqual(["push"])
    expect(extractSkillNamesFromShellSkillReadCommand("cat ~/.../commit/SKILL.md")).toEqual([
      "commit",
    ])
    expect(
      extractSkillNamesFromShellSkillReadCommand(
        "wc -l ~/.codex/skills/push/SKILL.md; sed -n '1,200p' ~/.codex/skills/push/SKILL.md"
      )
    ).toEqual(["push"])
  })

  it("treats swiz skill output as a skill invocation", () => {
    expect(
      extractSkillNamesFromShellSkillUsageCommand("swiz skill commit --no-front-matter")
    ).toEqual(["commit"])
    expect(
      extractSkillNamesFromShellSkillUsageCommand("bun run index.ts skill --raw push")
    ).toEqual(["push"])
    expect(
      extractSkillNamesFromShellSkillUsageCommand(
        "swiz skill --sync --from claude --to codex --overwrite"
      )
    ).toEqual([])
  })

  it("extracts skill reads only from executed Codex wrapper commands", () => {
    expect(
      extractSkillNamesFromCodexExecCode(
        'const r = await tools.exec_command({cmd:"cat ~/.codex/skills/commit/SKILL.md"}); text(r.output);'
      )
    ).toEqual(["commit"])
    expect(
      extractSkillNamesFromCodexExecCode(
        'const note = "cat ~/.codex/skills/commit/SKILL.md"; text(note);'
      )
    ).toEqual([])
  })

  it("does not treat shell writes to SKILL.md files as skill invocations", () => {
    expect(
      extractSkillNamesFromShellSkillReadCommand(
        "echo '# Modified' > /Users/me/.codex/skills/commit/SKILL.md"
      )
    ).toEqual([])
  })

  it("extracts skills from user transcript skill markers", () => {
    expect(
      extractSkillNamesFromUserText(
        "<command-name>commit</command-name>\nBase directory for this skill: /Users/me/.claude/skills/push"
      )
    ).toEqual(["push", "commit"])
    expect(extractSkillNameFromSlashPrompt("$refine-issue 123")).toBe("refine-issue")
  })

  it("recognizes Claude command tags only at the start of a command", () => {
    const tag = "<command-name>/update-memory</command-name>"
    expect(extractSkillNamesFromUserText(tag)).toEqual(["update-memory"])
    expect(extractSkillNamesFromUserText(`${tag}\n<command-args>rule</command-args>`)).toEqual([
      "update-memory",
    ])
    expect(extractSkillNamesFromUserText(`For example:\n${tag}`)).toEqual([])
    expect(extractSkillNamesFromUserText(["```", tag, "```"].join("\n"))).toEqual([])
    expect(
      extractSkillNamesFromUserText(
        `<command-name>/commit</command-name><command-args>${tag}</command-args>`
      )
    ).toEqual(["commit"])
  })

  it.each(["clear", "compact", "model", "effort"])("excludes the /%s built-in", (name) => {
    expect(extractSkillNamesFromUserText(`<command-name>/${name}</command-name>`)).toEqual([])
    expect(extractSkillNameFromSlashPrompt(`/${name}`)).toBeNull()
  })

  it("resolves the owning plugin from the activation banner path", () => {
    const banner = (path: string) =>
      extractSkillNamesFromUserText(`Base directory for this skill: ${path}`)
    expect(
      banner("/Users/me/.claude/plugins/synced/a1_b2/plugg-core~g2/skills/plugg-platform")
    ).toEqual(["plugg-core:plugg-platform", "plugg-platform"])
    expect(banner("/Users/me/.claude/plugins/cache/openai-codex/codex/1.0.6/skills/setup")).toEqual(
      ["codex:setup", "setup"]
    )
    expect(banner("/Users/me/.claude/skills/commit")).toEqual(["commit"])
  })

  describe("plugins synced into a folder named by catalog id", () => {
    const pluginId = "833bb33c-76b0-42dd-ac4a-913788404db2"
    const banner = (root: string) =>
      extractSkillNamesFromUserText(
        `Base directory for this skill: ${root}/skills/vercel-firewall\n\n# Firewall`
      )

    it("names the plugin from its manifest", async () => {
      const root = join(await tmp.create(), "plugins", "synced", "a1_b2", `${pluginId}~g2`)
      await Bun.write(join(root, ".claude-plugin", "plugin.json"), '{"name":"vercel"}')
      // Manifests for other agents can use a different name.
      await Bun.write(join(root, ".plugin", "plugin.json"), '{"name":"vercel-plugin"}')

      const skills = ["vercel:vercel-firewall", ...banner(root)]
      expect(banner(root)).toEqual(["vercel:vercel-firewall", "vercel-firewall"])
      expect(pluginNamesFromSkills(skills)).toEqual(["vercel"])
      expect(compactSkillLabels(skills)).toEqual(["vercel-firewall"])
    })

    it("reports only the skill when the manifest cannot name the plugin", async () => {
      const synced = join(await tmp.create(), "plugins", "synced", "a1_b2")
      const invalid = join(synced, `${pluginId}~g3`)
      await Bun.write(join(invalid, ".claude-plugin", "plugin.json"), "{")
      expect(banner(join(synced, pluginId))).toEqual(["vercel-firewall"])
      expect(banner(invalid)).toEqual(["vercel-firewall"])
    })
  })

  it("keeps the plugin prefix of a typed slash command", () => {
    expect(extractSkillNameFromSlashPrompt("/plugg-core:plugg-platform check")).toBe(
      "plugg-core:plugg-platform"
    )
    expect(extractSkillNameFromSlashPrompt("/commit: now")).toBe("commit")
  })

  it("extracts explicitly attached Codex skills from user text", () => {
    expect(
      extractSkillNamesFromUserText(
        "Use [$debug-iteratively](/Users/me/.codex/skills/debug-iteratively/SKILL.md)"
      )
    ).toEqual(["debug-iteratively"])
    expect(
      extractSkillNamesFromUserText(
        "<skill>\n<name>forensic-code-analysis</name>\n<path>/Users/me/.codex/skills/forensic-code-analysis/SKILL.md</path>\n</skill>"
      )
    ).toEqual(["forensic-code-analysis"])
  })

  it("does not treat an ordinary SKILL.md link as an explicit invocation", () => {
    expect(
      extractSkillNamesFromUserText(
        "See [the debugging skill](/Users/me/.codex/skills/debug-iteratively/SKILL.md)"
      )
    ).toEqual([])
    expect(
      extractSkillNamesFromUserText(
        "[$debug-iteratively](/Users/me/.codex/skills/forensic-code-analysis/SKILL.md)"
      )
    ).toEqual([])
  })

  it("extracts skill preambles for display stripping", () => {
    expect(
      extractSkillInvocationPreamble("Base directory for this skill: C:\\Users\\me\\skills\\commit")
    ).toEqual({ name: "commit", rest: "" })
    expect(extractSkillInvocationPreamble("note\nSKILL CONTENT push\nbody")).toEqual({
      name: "push",
      rest: "note",
    })
  })

  it("formats and recovers daemon skill call details", () => {
    expect(formatSkillToolInputDetail({ skill: "commit", args: "--amend" })).toBe("commit --amend")
    expect(extractSkillNameFromCapturedSkillDetail("commit --amend")).toBe("commit")
  })
})
