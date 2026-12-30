import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { AGENTS, getAgent } from "../agents.ts"
import { convertSkillContent } from "../utils/skill-conversion.ts"
import { gitBlobId } from "../utils/skill-git-history.ts"
import { runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
import {
  parseFrontmatterField,
  type SkillCommandOptions,
  skillCommand,
  stripFrontmatter,
} from "./skill.ts"

// ─── parseFrontmatterField unit tests ────────────────────────────────────────

describe("parseFrontmatterField", () => {
  test("extracts a simple string field", () => {
    const content = "---\ndescription: A test skill\n---\n# Body\n"
    expect(parseFrontmatterField(content, "description")).toBe("A test skill")
  })

  test("trims trailing whitespace from extracted value", () => {
    const content = "---\ndescription: Padded value   \n---\n"
    expect(parseFrontmatterField(content, "description")).toBe("Padded value")
  })

  test("returns null when field is absent", () => {
    const content = "---\nauthor: Alice\n---\n# Body\n"
    expect(parseFrontmatterField(content, "description")).toBeNull()
  })

  test("returns null when content has no frontmatter", () => {
    const content = "# Just a heading\n\nNo frontmatter here.\n"
    expect(parseFrontmatterField(content, "description")).toBeNull()
  })

  test("handles field with no space after colon (key:value)", () => {
    const content = "---\ndescription:Compact value\n---\n"
    expect(parseFrontmatterField(content, "description")).toBe("Compact value")
  })

  test("extracts field with quoted value", () => {
    const content = '---\nglobs: "*.ts, *.tsx"\n---\n'
    expect(parseFrontmatterField(content, "globs")).toBe("*.ts, *.tsx")
  })

  test("extracts first matching field when multiple fields exist", () => {
    const content = '---\ndescription: First\nglobs: "*.ts"\ntags: testing\n---\n'
    expect(parseFrontmatterField(content, "description")).toBe("First")
    expect(parseFrontmatterField(content, "globs")).toBe("*.ts")
    expect(parseFrontmatterField(content, "tags")).toBe("testing")
  })

  test("returns null when frontmatter has no closing ---", () => {
    const content = "---\ndescription: No close\n# Body\n"
    expect(parseFrontmatterField(content, "description")).toBeNull()
  })
})

// ─── stripFrontmatter unit tests ─────────────────────────────────────────────

describe("stripFrontmatter", () => {
  test("returns content unchanged when no frontmatter present", () => {
    const content = "# My Skill\n\nDo something useful.\n"
    expect(stripFrontmatter(content)).toBe(content)
  })

  test("strips well-formed frontmatter block", () => {
    const content = '---\ndescription: A test skill\nglobs: "*.ts"\n---\n# Body\n\nContent here.\n'
    expect(stripFrontmatter(content)).toBe("# Body\n\nContent here.\n")
  })

  test("strips frontmatter when body starts immediately after closing ---", () => {
    const content = "---\nkey: value\n---\nBody starts here."
    expect(stripFrontmatter(content)).toBe("Body starts here.")
  })

  test("returns empty string when file is only frontmatter", () => {
    const content = "---\ndescription: Only meta\n---\n"
    expect(stripFrontmatter(content)).toBe("")
  })

  test("preserves content after frontmatter including trailing newlines", () => {
    const content = "---\nkey: val\n---\n\nLine 1.\n\nLine 2.\n"
    expect(stripFrontmatter(content)).toBe("\nLine 1.\n\nLine 2.\n")
  })

  test("does not strip when only an opening --- exists (malformed)", () => {
    // No closing ---, so the regex should not match
    const content = "---\ndescription: no close\n# Body\n"
    expect(stripFrontmatter(content)).toBe(content)
  })

  test("does not strip when only a closing --- exists (no opening)", () => {
    const content = "# Header\nsome content\n---\nafter\n"
    // --- appears in the middle but there's no opening ---
    // The regex anchors opening to line start with ^--- at start of string area
    // Since there's no opening block, content is unchanged
    expect(stripFrontmatter(content)).toBe(content)
  })

  test("does not strip --- separators that appear mid-document", () => {
    const content = "# Title\n\nParagraph one.\n\n---\n\nParagraph two.\n"
    expect(stripFrontmatter(content)).toBe(content)
  })

  test("strips only the first frontmatter block when multiple --- pairs exist", () => {
    const content = "---\nfirst: yes\n---\nBody\n---\nsecond: yes\n---\nMore\n"
    // Only the leading frontmatter block should be stripped
    expect(stripFrontmatter(content)).toBe("Body\n---\nsecond: yes\n---\nMore\n")
  })

  test("handles empty string without throwing", () => {
    expect(stripFrontmatter("")).toBe("")
  })

  test("handles frontmatter-only file with no trailing newline", () => {
    const content = "---\nkey: val\n---"
    // After stripping, remaining content is empty
    expect(stripFrontmatter(content)).toBe("")
  })
})

// ─── CLI --no-front-matter flag integration tests ────────────────────────────

const { create: createTempDir } = useTempDir("swiz-skill-test-")

async function expandInlineCommandsForTest(content: string): Promise<string> {
  return content.replace(/!`([^`]+)`/g, (_match, command: string) => {
    const echo = command.match(/^echo\s+(.+)$/)
    return echo?.[1] ?? ""
  })
}

/** Write a skill with frontmatter to a temp .skills dir and run swiz skill against it. */
async function runSkillCmd(
  skillContent: string,
  extraArgs: string[] = [],
  envOverrides: Record<string, string> = {}
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const fakeHome = await createTempDir()
  const skillName = "test-skill"
  // skill.ts looks in $HOME/.claude/skills/<name>/SKILL.md
  const skillDir = join(fakeHome, ".claude", "skills", skillName)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, "SKILL.md"), skillContent)
  return runCommandInProcess(skillCommand, [...extraArgs, skillName], {
    commandOptions: { expandInlineCommands: expandInlineCommandsForTest },
    cwd: process.cwd(),
    env: { HOME: fakeHome, ...envOverrides },
  })
}

describe("swiz skill --no-front-matter", () => {
  const SKILL_WITH_FM =
    '---\ndescription: Test skill\nglobs: "*.ts"\n---\n# Skill Body\n\nDo something.\n'

  test("omits frontmatter block from output", async () => {
    const { stdout } = await runSkillCmd(SKILL_WITH_FM, ["--no-front-matter"])
    expect(stdout).not.toContain("---")
    expect(stdout).not.toContain("description:")
    expect(stdout).toContain("# Skill Body")
    expect(stdout).toContain("Do something.")
  })

  test("without flag, frontmatter is included in output", async () => {
    const { stdout } = await runSkillCmd(SKILL_WITH_FM)
    expect(stdout).toContain("description: Test skill")
    expect(stdout).toContain("# Skill Body")
  })

  test("--no-front-matter on skill without frontmatter outputs content unchanged", async () => {
    const content = "# Plain Skill\n\nNo frontmatter here.\n"
    const { stdout } = await runSkillCmd(content, ["--no-front-matter"])
    expect(stdout).toContain("# Plain Skill")
    expect(stdout).toContain("No frontmatter here.")
  })

  test("--raw and --no-front-matter can be combined", async () => {
    // --raw skips inline command expansion; --no-front-matter still strips the header
    const content = "---\ndescription: raw test\n---\n# Body\n\nContent.\n"
    const { stdout } = await runSkillCmd(content, ["--raw", "--no-front-matter"])
    expect(stdout).not.toContain("description:")
    expect(stdout).toContain("# Body")
  })

  test("flag order does not matter: --no-front-matter before skill name", async () => {
    const { stdout } = await runSkillCmd(SKILL_WITH_FM, ["--no-front-matter"])
    expect(stdout).toContain("# Skill Body")
    expect(stdout).not.toContain("description:")
  })

  test("exits with code 0 on success", async () => {
    const { exitCode } = await runSkillCmd(SKILL_WITH_FM, ["--no-front-matter"])
    expect(exitCode).toBe(0)
  })

  test("warns before output when required tools are unavailable", async () => {
    const content = "---\nallowed-tools: Bash, ImaginaryTool\n---\n# Body\n"
    const { stdout, exitCode } = await runSkillCmd(content, [], { CLAUDECODE: "1" })
    expect(exitCode).toBe(0)
    expect(stdout).toContain("Skill tool availability warning")
    expect(stdout).toContain("ImaginaryTool")
    expect(stdout).toContain("# Body")
  })
})

// ─── listSkills (no skill name) ───────────────────────────────────────────────

/** Run `swiz skill [args...]` with full control over HOME and args. No skill name appended. */
async function runListCmd(
  args: string[],
  fakeHome: string,
  commandOptions: SkillCommandOptions = {}
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const tempCwd = await createTempDir()
  return runCommandInProcess(skillCommand, args, {
    commandOptions: { expandInlineCommands: expandInlineCommandsForTest, ...commandOptions },
    cwd: tempCwd,
    env: { HOME: fakeHome },
  })
}

async function runSkillCli(
  args: string[],
  fakeHome: string,
  commandOptions: SkillCommandOptions = {}
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return runListCmd(args, fakeHome, commandOptions)
}

describe("swiz skill (list mode)", () => {
  test("prints 'No skills found.' when global dir is empty", async () => {
    const fakeHome = await createTempDir()
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout.trim()).toBe("No skills found.")
  })

  test("prints count header when one skill is installed", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "alpha-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Alpha\n---\n")
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout).toContain("1 skills available")
  })

  test("correct count for multiple skills", async () => {
    const fakeHome = await createTempDir()
    for (const name of ["skill-a", "skill-b", "skill-c"]) {
      const dir = join(fakeHome, ".claude", "skills", name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "SKILL.md"), `---\ndescription: ${name}\n---\n`)
    }
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout).toContain("3 skills available")
  })

  test("description appears next to the skill name", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "my-featured-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Deploy to production\n---\n")
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout).toContain("my-featured-skill")
    expect(stdout).toContain("Deploy to production")
  })

  test("skill without description is listed with no description text", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "nodesc-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "# No frontmatter\n")
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout).toContain("nodesc-xyz")
  })

  test("directory without SKILL.md is excluded from list", async () => {
    const fakeHome = await createTempDir()
    const base = join(fakeHome, ".claude", "skills")
    await mkdir(join(base, "empty-dir-xyz"), { recursive: true })
    const realDir = join(base, "real-skill-xyz")
    await mkdir(realDir, { recursive: true })
    await writeFile(join(realDir, "SKILL.md"), "---\ndescription: Real\n---\n")
    const { stdout } = await runListCmd([], fakeHome)
    expect(stdout).toContain("real-skill-xyz")
    expect(stdout).not.toContain("empty-dir-xyz")
  })

  test("--raw flag with no name falls through to list mode", async () => {
    const fakeHome = await createTempDir()
    const { stdout } = await runListCmd(["--raw"], fakeHome)
    expect(stdout.trim()).toBe("No skills found.")
  })
})

describe("swiz skill Gemini discovery", () => {
  test("reads a skill that exists only in ~/.gemini/skills", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-only-read-xyz"
    const skillDir = join(fakeHome, ".gemini", "skills", skillName)
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\ndescription: Gemini only\n---\n# Gemini Body\n"
    )

    const { stdout, exitCode } = await runSkillCli(["--raw", skillName], fakeHome)
    expect(exitCode).toBe(0)
    expect(stdout).toContain("# Gemini Body")
  })
})

describe("swiz skill Agents discovery", () => {
  test("reads a skill that exists only in ~/.agents", async () => {
    const fakeHome = await createTempDir()
    const skillName = "agents-only-read-xyz"
    const skillDir = join(fakeHome, ".agents", skillName)
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\ndescription: Agents only\n---\n# Agents Body\n"
    )

    const { stdout, exitCode } = await runSkillCli(["--raw", skillName], fakeHome)
    expect(exitCode).toBe(0)
    expect(stdout).toContain("# Agents Body")
  })
})

describe("swiz skill --sync-gemini", () => {
  test("supports dry-run without writing files", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-dry-run-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Dry run source\n---\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--dry-run"], fakeHome)
    expect(exitCode).toBe(0)
    expect(stdout).toContain("Dry run: syncing Gemini CLI → Claude Code skills")
    expect(stdout).toContain(`would copy ${skillName}`)
    expect(await Bun.file(targetPath).exists()).toBe(false)
  })

  test("is non-destructive by default and skips existing targets", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-skip-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(targetDir, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Source version\n---\n")
    await mkdir(targetDir, { recursive: true })
    await writeFile(targetPath, "---\ndescription: Existing target\n---\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`skipped ${skillName}`)
    expect(await Bun.file(targetPath).text()).toContain("Existing target")
  })

  test("overwrites existing targets only when --overwrite is set", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-overwrite-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(targetDir, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Source version\n---\n")
    await mkdir(targetDir, { recursive: true })
    await writeFile(targetPath, "---\ndescription: Existing target\n---\n")
    const stalePath = join(targetDir, "scripts", "removed.sh")
    await mkdir(join(targetDir, "scripts"), { recursive: true })
    await writeFile(stalePath, "#!/bin/sh\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`overwritten ${skillName}`)
    expect(await Bun.file(targetPath).text()).toContain("Source version")
    expect(await Bun.file(stalePath).exists()).toBe(false)
  })

  test("dry-run lists nested stale removals without writing", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-dry-overwrite-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(targetDir, "SKILL.md")
    const stalePath = join(targetDir, "references", "stale.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Source version\n---\n")
    await mkdir(join(targetDir, "references"), { recursive: true })
    await writeFile(targetPath, "---\ndescription: Existing target\n---\n")
    await writeFile(stalePath, "stale\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync-gemini", "--overwrite", "--dry-run"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`would overwrite ${skillName}`)
    expect(stdout).toContain(`would remove ${skillName}/references/stale.md`)
    expect(await Bun.file(targetPath).text()).toContain("Existing target")
    expect(await Bun.file(stalePath).exists()).toBe(true)
  })

  test("copy failure preserves the previous target and does not report success", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-copy-failure-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(targetDir, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Source version\n---\n")
    await mkdir(targetDir, { recursive: true })
    await writeFile(targetPath, "---\ndescription: Recoverable target\n---\n")

    const { stdout, stderr, exitCode } = await runSkillCli(
      ["--sync-gemini", "--overwrite"],
      fakeHome,
      {
        syncFileSystem: {
          async copyDirectory() {
            throw new Error("simulated copy failure")
          },
        },
      }
    )

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain("simulated copy failure")
    expect(stdout).not.toContain(`overwritten ${skillName}`)
    expect(await Bun.file(targetPath).text()).toContain("Recoverable target")
  })

  test("replacement preserves executable modes and symbolic links", async () => {
    const fakeHome = await createTempDir()
    const skillName = "gemini-sync-metadata-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const sourceScript = join(sourceDir, "scripts", "run.sh")
    const sourceLink = join(sourceDir, "run-link")
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    await mkdir(join(sourceDir, "scripts"), { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Metadata\n---\n")
    await writeFile(sourceScript, "#!/bin/sh\n")
    await chmod(sourceScript, 0o751)
    await symlink("scripts/run.sh", sourceLink)
    await mkdir(targetDir, { recursive: true })
    await writeFile(join(targetDir, "SKILL.md"), "---\ndescription: Old\n---\n")

    const { exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)
    const targetScript = join(targetDir, "scripts", "run.sh")
    const targetLink = join(targetDir, "run-link")

    expect(exitCode).toBe(0)
    expect((await lstat(targetScript)).mode & 0o777).toBe(0o751)
    expect((await lstat(targetLink)).isSymbolicLink()).toBe(true)
    expect(await readlink(targetLink)).toBe("scripts/run.sh")
  })
})

// ─── swiz skill --sync --to agents ───────────────────────────────────────────

describe("swiz skill --sync --to agents", () => {
  test("dry-run syncs to ~/.agents/skills without writing files", async () => {
    const fakeHome = await createTempDir()
    const skillName = "agents-sync-dry-run-xyz"
    const sourceDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(fakeHome, ".agents", "skills", skillName, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Dry run source\n---\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "claude", "--to", "agents", "--dry-run"],
      fakeHome
    )
    expect(exitCode).toBe(0)
    expect(stdout).toContain("Dry run: syncing Claude Code → Agents skills")
    expect(stdout).toContain(`would copy ${skillName}`)
    expect(await Bun.file(targetPath).exists()).toBe(false)
  })

  test("syncs skills from claude to ~/.agents/skills directory", async () => {
    const fakeHome = await createTempDir()
    const skillName = "agents-sync-xyz"
    const sourceDir = join(fakeHome, ".claude", "skills", skillName)
    const targetPath = join(fakeHome, ".agents", "skills", skillName, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Agents target\n---\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "claude", "--to", "agents", "--overwrite"],
      fakeHome
    )
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`copied ${skillName}`)
    expect(await Bun.file(targetPath).exists()).toBe(true)
    expect(await Bun.file(targetPath).text()).toContain("Agents target")
  })

  test("skips existing targets without --overwrite", async () => {
    const fakeHome = await createTempDir()
    const skillName = "agents-sync-skip-xyz"
    const sourceDir = join(fakeHome, ".claude", "skills", skillName)
    const targetDir = join(fakeHome, ".agents", "skills", skillName)
    const targetPath = join(targetDir, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Source version\n---\n")
    await mkdir(targetDir, { recursive: true })
    await writeFile(targetPath, "---\ndescription: Existing agents target\n---\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "claude", "--to", "agents"],
      fakeHome
    )
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`skipped ${skillName}`)
    expect(await Bun.file(targetPath).text()).toContain("Existing agents target")
  })

  test("--convert --to agents emits a helpful error pointing to --sync", async () => {
    const fakeHome = await createTempDir()
    const { stderr, exitCode } = await runSkillCli(
      ["--convert", "--from", "claude", "--to", "agents"],
      fakeHome
    )
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('do not support the "agents" target')
    expect(stderr).toContain("Use --sync")
  })

  test("syncs skills from ~/.agents to a provider directory", async () => {
    const fakeHome = await createTempDir()
    const skillName = "agents-sync-source-xyz"
    const sourceDir = join(fakeHome, ".agents", skillName)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, "SKILL.md"), "---\ndescription: Agents source\n---\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "agents", "--to", "claude"],
      fakeHome
    )
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`copied ${skillName}`)
    expect(await Bun.file(targetPath).text()).toContain("Agents source")
  })

  test("--convert --from agents emits a helpful error pointing to --sync", async () => {
    const fakeHome = await createTempDir()
    const { stderr, exitCode } = await runSkillCli(
      ["--convert", "--from", "agents", "--to", "claude"],
      fakeHome
    )
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('do not support the "agents" source')
    expect(stderr).toContain("Use --sync")
  })
})

// ─── swiz skill --sync conflict handling ─────────────────────────────────────

async function writeSkill(dir: string, skillMd: string, extra: Record<string, string> = {}) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "SKILL.md"), skillMd)
  for (const [relativePath, content] of Object.entries(extra)) {
    await mkdir(join(dir, relativePath, ".."), { recursive: true })
    await writeFile(join(dir, relativePath), content)
  }
}

describe("swiz skill --sync conflict handling", () => {
  test("identical targets are reported unchanged and not replaced, even with --overwrite", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-identical-xyz"
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "same\n", { "a/b.md": "b\n" })
    await writeSkill(targetDir, "same\n", { "a/b.md": "b\n" })
    const inodeBefore = (await stat(targetDir)).ino

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${skillName}`)
    expect(stdout).toContain("1 unchanged")
    expect(stdout).not.toContain(`overwritten ${skillName}`)
    expect((await stat(targetDir)).ino).toBe(inodeBefore)
  })

  test("a differing target is replaced with --overwrite (control for the identical case)", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-differs-control-xyz"
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "new\n")
    await writeSkill(targetDir, "old\n")
    const inodeBefore = (await stat(targetDir)).ino

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`overwritten ${skillName} (1 modified)`)
    expect((await stat(targetDir)).ino).not.toBe(inodeBefore)
  })

  test("skipped targets say how they differ from the source", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-skip-differs-xyz"
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "new\n", { "added.md": "x\n" })
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), "old\n", { "gone.md": "y\n" })

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(
      `skipped ${skillName} (target differs: 1 added, 1 modified, 1 removed)`
    )
  })

  test("dry-run lists added and updated paths alongside removals", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-dry-diff-xyz"
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "new\n", {
      "scripts/new.sh": "#!/bin/sh\n",
    })
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), "old\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync-gemini", "--overwrite", "--dry-run"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`would add ${skillName}/scripts/`)
    expect(stdout).toContain(`would add ${skillName}/scripts/new.sh`)
    expect(stdout).toContain(`would update ${skillName}/SKILL.md`)
    expect(await Bun.file(targetPath).text()).toBe("old\n")
  })

  test("a permission-only change counts as a difference", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-mode-diff-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    await writeSkill(sourceDir, "same\n", { "run.sh": "#!/bin/sh\n" })
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), "same\n", {
      "run.sh": "#!/bin/sh\n",
    })
    await chmod(join(sourceDir, "run.sh"), 0o755)

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`skipped ${skillName} (target differs: 1 modified)`)
  })

  test("one failing skill does not stop the rest and the run exits non-zero", async () => {
    const fakeHome = await createTempDir()
    const failing = "sync-fail-a-xyz"
    const passing = "sync-fail-b-xyz"
    await writeSkill(join(fakeHome, ".gemini", "skills", failing), "a\n")
    await writeSkill(join(fakeHome, ".gemini", "skills", passing), "b\n")

    const { stdout, stderr, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome, {
      syncFileSystem: {
        async copyDirectory(sourceDir, targetDir) {
          if (sourceDir.endsWith(failing)) throw new Error("simulated copy failure")
          await cp(sourceDir, targetDir, { recursive: true })
        },
      },
    })

    expect(exitCode).not.toBe(0)
    expect(stdout).toContain(`failed ${failing}`)
    expect(stdout).toContain(`copied ${passing}`)
    expect(stdout).toContain("1 copied")
    expect(stdout).toContain("1 failed")
    expect(stderr).toContain(`${failing}: simulated copy failure`)
    expect(await Bun.file(join(fakeHome, ".claude", "skills", passing, "SKILL.md")).text()).toBe(
      "b\n"
    )
  })

  test("a target that appears mid-sync is not replaced without --overwrite", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-race-xyz"
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "source\n")

    const { stdout, stderr, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome, {
      syncFileSystem: {
        async copyDirectory(sourceDir, stagedDir) {
          await cp(sourceDir, stagedDir, { recursive: true })
          await writeSkill(targetDir, "written by someone else\n")
        },
      },
    })

    expect(exitCode).not.toBe(0)
    expect(stdout).toContain(`failed ${skillName}`)
    expect(stderr).toContain("appeared in the target while syncing")
    expect(await Bun.file(join(targetDir, "SKILL.md")).text()).toBe("written by someone else\n")
  })

  test("shadowed lower-precedence sources are reported and ignored", async () => {
    const fakeHome = await createTempDir()
    const skillName = "sync-shadowed-xyz"
    await writeSkill(join(fakeHome, ".agents", "skills", skillName), "winner\n")
    await writeSkill(join(fakeHome, ".agents", skillName), "legacy\n")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "agents", "--to", "claude"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`ignored ~/.agents/${skillName} (shadowed by ~/.agents/skills)`)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")
    expect(await Bun.file(targetPath).text()).toBe("winner\n")
  })
})

// ─── swiz skill --sync conflict resolution (git and conversion evidence) ─────

async function runGit(cwd: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    // Isolate from the developer's global config, hooks, and signing setup.
    env: { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", ...env },
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout.trim()
}

/** Commit everything under `repo` (initialising it on first use) at a fixed date. */
async function commitAll(repo: string, message: string, isoDate: string) {
  if (!existsSync(join(repo, ".git"))) await runGit(repo, ["init", "-q", "-b", "main"])
  await runGit(repo, ["add", "-A"])
  await runGit(
    repo,
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      message,
    ],
    { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate }
  )
}

async function setMtime(path: string, isoDate: string) {
  const date = new Date(isoDate)
  await utimes(path, date, date)
}

const TEN_LINES = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n"

function jsonLines(stdout: string) {
  // Parse every line, including any accidental heading, extra blank line or prose footer.
  expect(stdout.endsWith("\n")).toBe(true)
  return stdout
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line))
}

function syncSummary(counts: Record<string, number>) {
  return {
    schema: 1,
    summary: {
      copied: 0,
      updated: 0,
      overwritten: 0,
      unchanged: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      ...counts,
    },
  }
}

function verdict(
  path: string,
  [source, target]: [string | null, string | null],
  action: string,
  reason: string,
  details: Record<string, unknown> = {}
) {
  const hash = (text: string | null) =>
    text === null ? null : gitBlobId(new TextEncoder().encode(text))
  return {
    schema: 1,
    skill: "resolve-conflicts",
    path,
    action,
    reason,
    newer: null,
    base: null,
    converted: false,
    sourceHash: hash(source),
    targetHash: hash(target),
    lastSyncAt: null,
    ...details,
  }
}

describe("swiz skill sync JSON", () => {
  const oneWay = ["--sync", "--from", "claude", "--to", "gemini"]
  const twoWay = ["--sync-all", "--agents", "claude,gemini"]
  const skill = "resolve-conflicts"

  async function roots() {
    const home = await createTempDir()
    const source = join(home, ".claude", "skills", skill)
    const target = join(home, ".gemini", "skills", skill)
    const run = async (args: string[], ...flags: string[]) => {
      const result = await runSkillCli([...args, "--json", ...flags], home)
      expect(result.stderr).toBe("")
      expect(result.exitCode).toBe(0)
      return jsonLines(result.stdout)
    }
    return { home, source, target, run }
  }

  test("reports decisions from the original bytes and full commits in preview and on disk", async () => {
    const { home, source, target, run } = await roots()
    const repo = join(home, ".gemini", "skills")
    await writeSkill(target, "first\n", {
      "committed.md": "one\n",
      "history.md": "imported\n",
      "keep.md": "base\n",
      "merge.md": TEN_LINES,
      "removed.md": "retired\n",
      "same.md": "same\n",
    })
    await commitAll(repo, "initial", "2026-01-01T00:00:00Z")
    const base = await runGit(repo, ["rev-parse", "HEAD"])
    await Bun.write(join(target, "committed.md"), "two\n")
    await rename(join(target, "removed.md"), join(home, "retired"))
    await commitAll(repo, "revision", "2026-02-01T00:00:00Z")
    const revision = await runGit(repo, ["rev-parse", "HEAD"])
    const ours = TEN_LINES.replace("a\n", "target\n")
    const theirs = TEN_LINES.replace("j\n", "source\n")
    await Bun.write(join(target, "merge.md"), ours)
    await Bun.write(join(target, "keep.md"), "local\n")
    await Bun.write(join(target, "target.md"), "mine\n")
    await writeSkill(source, "second\n", {
      "committed.md": "one\n",
      "history.md": "old\n",
      "keep.md": "base\n",
      "merge.md": theirs,
      "new.md": "new\n",
      "removed.md": "retired\n",
      "same.md": "same\n",
    })
    await setMtime(join(source, "history.md"), "2025-12-01T00:00:00Z")

    const expected = [
      verdict("SKILL.md", ["second\n", "first\n"], "update", "source-newer", {
        newer: "source",
        base,
      }),
      verdict("committed.md", ["one\n", "two\n"], "keep", "target-newer", {
        newer: "target",
        base,
      }),
      verdict("history.md", ["old\n", "imported\n"], "keep", "history-start", {
        newer: "target",
        base,
      }),
      verdict("keep.md", ["base\n", "local\n"], "keep", "target-newer", { newer: "target", base }),
      verdict("merge.md", [theirs, ours], "update", "merged", { base }),
      verdict("new.md", ["new\n", null], "add", "added"),
      verdict("removed.md", ["retired\n", null], "keep", "removed-in-target", {
        newer: "target",
        base: revision,
      }),
      verdict("target.md", [null, "mine\n"], "keep", "target-only"),
      syncSummary({ updated: 1 }),
    ]
    expect(await run(oneWay, "--dry-run")).toEqual(expected)
    expect(await Bun.file(join(target, "SKILL.md")).text()).toBe("first\n")
    expect(await run(oneWay)).toEqual(expected)
    expect(await Bun.file(join(target, "SKILL.md")).text()).toBe("second\n")
    expect(await Bun.file(join(target, "keep.md")).text()).toBe("local\n")
    expect(await Bun.file(join(target, "merge.md")).text()).toBe(ours.replace("j\n", "source\n"))
    expect(existsSync(join(target, "removed.md"))).toBe(false)
  })

  test("a whole copy reports converted Markdown once and hashes the link text", async () => {
    const { home, source, target, run } = await roots()
    await writeSkill(source, "Use Bash.\n", { "notes/tips.md": "Read it.\n", "run.sh": "run\n" })
    await symlink("missing-file", join(source, "link"))
    const expected = [
      verdict("SKILL.md", ["Use Bash.\n", null], "converted", "added", { converted: true }),
      verdict("link", ["missing-file", null], "add", "added"),
      verdict("notes/tips.md", ["Read it.\n", null], "converted", "added", { converted: true }),
      verdict("run.sh", ["run\n", null], "add", "added"),
      syncSummary({ copied: 1 }),
    ]
    expect(await run(oneWay, "--dry-run")).toEqual(expected)
    expect(existsSync(target)).toBe(false)
    const prose = await runSkillCli([...oneWay, "--dry-run"], home)
    expect(prose.stdout).toBe(
      "Dry run: syncing Claude Code → Gemini CLI skills (no files will be changed).\n" +
        "Sources: ~/.claude/skills\nTarget: ~/.gemini/skills\n\n" +
        "  - would copy resolve-conflicts\n" +
        "    - would convert resolve-conflicts/SKILL.md to target tool names\n" +
        "    - would convert resolve-conflicts/notes/tips.md to target tool names\n\n" +
        "Summary: 1 copied, 0 updated, 0 overwritten, 0 unchanged, 0 skipped\n"
    )
    expect(await run(oneWay)).toEqual(expected)
    expect(await Bun.file(join(target, "SKILL.md")).text()).toBe("Use run_shell_command.\n")
    expect(await run(oneWay)).toEqual([syncSummary({ unchanged: 1 })])
    expect(await run(oneWay, "--include-unchanged")).toEqual([
      verdict("SKILL.md", ["Use Bash.\n", "Use run_shell_command.\n"], "unchanged", "equivalent", {
        converted: true,
      }),
      verdict("link", ["missing-file", "missing-file"], "unchanged", "equivalent"),
      verdict("notes/tips.md", ["Read it.\n", "read_file it.\n"], "unchanged", "equivalent", {
        converted: true,
      }),
      verdict("run.sh", ["run\n", "run\n"], "unchanged", "equivalent"),
      syncSummary({ unchanged: 1 }),
    ])
  })

  test("a skipped skill never claims a write, and an overwrite reports conversions and removals", async () => {
    const { source, target, run } = await roots()
    await writeSkill(source, "Use Bash.\n", { "notes.md": "Read it.\n", script: "incoming" })
    await writeSkill(target, "local\n", { "obsolete.md": "old\n", script: "mine" })
    expect(await run(oneWay)).toEqual([
      verdict("SKILL.md", ["Use Bash.\n", "local\n"], "conflict", "diverged"),
      verdict("notes.md", ["Read it.\n", null], "keep", "added", { converted: true }),
      verdict("obsolete.md", [null, "old\n"], "keep", "target-only"),
      verdict("script", ["incoming", "mine"], "conflict", "diverged"),
      syncSummary({ skipped: 1 }),
    ])
    expect(existsSync(join(target, "notes.md"))).toBe(false)
    const expected = [
      verdict("SKILL.md", ["Use Bash.\n", "local\n"], "converted", "diverged", { converted: true }),
      verdict("notes.md", ["Read it.\n", null], "converted", "added", { converted: true }),
      verdict("obsolete.md", [null, "old\n"], "remove", "target-only"),
      verdict("script", ["incoming", "mine"], "update", "diverged"),
      syncSummary({ overwritten: 1 }),
    ]
    expect(await run(oneWay, "--overwrite", "--dry-run")).toEqual(expected)
    expect(existsSync(join(target, "obsolete.md"))).toBe(true)
    expect(await run(oneWay, "--overwrite")).toEqual(expected)
    expect(existsSync(join(target, "obsolete.md"))).toBe(false)
    expect(await Bun.file(join(target, "notes.md")).text()).toBe("read_file it.\n")
  })

  test("two-way copies and removals include direction and use the previous successful pass", async () => {
    const { home, source, target, run } = await roots()
    const statePath = join(home, ".swiz", "skill-sync-state.json")
    const direction = { from: "claude", to: "gemini" }
    await writeSkill(source, "Use Bash.\n", { "notes/data": "one" })
    const expected = [
      verdict("SKILL.md", ["Use Bash.\n", null], "converted", "added", {
        ...direction,
        converted: true,
      }),
      verdict("notes/data", ["one", null], "add", "added", direction),
      syncSummary({ copied: 1 }),
    ]
    expect(await run(twoWay, "--dry-run")).toEqual(expected)
    expect(existsSync(statePath)).toBe(false)
    expect(await run(twoWay)).toEqual(expected)
    const initial = await Bun.file(statePath).text()
    const lastSyncAt = JSON.parse(initial).lastSyncAt[join(home, ".gemini", "skills")][skill]
    expect(new Date(lastSyncAt).toISOString()).toBe(lastSyncAt)
    const unchanged = await run(oneWay, "--include-unchanged", "--dry-run")
    expect(unchanged[0].lastSyncAt).toBe(lastSyncAt)
    await rename(source, join(home, "retired"))
    const removed = { ...direction, base: "last sync", lastSyncAt }
    const removal = [
      verdict("SKILL.md", [null, "Use run_shell_command.\n"], "remove", "target-only", removed),
      verdict("notes/data", [null, "one"], "remove", "target-only", removed),
      syncSummary({ removed: 1 }),
    ]
    expect(await run(twoWay, "--dry-run")).toEqual(removal)
    expect(await Bun.file(statePath).text()).toBe(initial)
    expect(existsSync(target)).toBe(true)
    const applied = await runSkillCli([...twoWay, "--json"], home, {
      syncFileSystem: {
        async trashDirectory(path) {
          await rename(path, join(home, "trash"))
          return true
        },
      },
    })
    expect(applied.stderr).toBe("")
    expect(applied.exitCode).toBe(0)
    expect(jsonLines(applied.stdout)).toEqual(removal)
    expect(existsSync(target)).toBe(false)
    expect(await run(twoWay)).toEqual([syncSummary({})])
  })

  test("reports both directions of a conflict and reads legacy stamps without inventing dates", async () => {
    const { home, source, target, run } = await roots()
    await writeSkill(source, "left")
    await writeSkill(target, "right")
    const state = join(home, ".swiz", "skill-sync-state.json")
    const gemini = join(home, ".gemini", "skills")
    await Bun.write(state, JSON.stringify({ roots: { [gemini]: { [skill]: "old-stamp" } } }))
    const expected = [
      verdict("SKILL.md", ["right", "left"], "conflict", "diverged", {
        from: "gemini",
        to: "claude",
      }),
      verdict("SKILL.md", ["left", "right"], "conflict", "diverged", {
        from: "claude",
        to: "gemini",
      }),
      syncSummary({ skipped: 2 }),
    ]
    expect(await run(twoWay, "--dry-run")).toEqual(expected)
    expect(await run(twoWay)).toEqual(expected)
    expect((await Bun.file(state).json()).lastSyncAt[gemini][skill]).toBeUndefined()
    await Bun.write(join(target, "SKILL.md"), "left")
    expect(await run(oneWay, "--include-unchanged")).toEqual([
      verdict("SKILL.md", ["left", "left"], "unchanged", "equivalent"),
      syncSummary({ unchanged: 1 }),
    ])
  })

  test("incremental conversion escapes a newline in the path and ignores an invalid timestamp", async () => {
    const { home, source, target, run } = await roots()
    const path = "notes/conflict\nkeep.md"
    await writeSkill(source, "same\n")
    await writeSkill(target, "same\n", { [path]: "Use run_shell_command.\n" })
    const root = join(home, ".claude", "skills")
    await Bun.write(
      join(home, ".swiz", "skill-sync-state.json"),
      JSON.stringify({
        roots: { [root]: { [skill]: "stamp" } },
        lastSyncAt: { [root]: { [skill]: "damaged" } },
      })
    )
    const expected = [
      verdict(path, ["Use run_shell_command.\n", null], "add", "added", { converted: true }),
      syncSummary({ updated: 1 }),
    ]
    expect(await run(["--sync-gemini"], "--dry-run")).toEqual(expected)
    expect(await run(["--sync-gemini"])).toEqual(expected)
    expect(await Bun.file(join(source, path)).text()).toBe("Use Bash.\n")
  })

  test("empty input and a failed copy emit only their summaries, with errors on stderr", async () => {
    const { home, source, target, run } = await roots()
    expect(await run(oneWay)).toEqual([syncSummary({})])
    await writeSkill(source, "incoming")
    const result = await runSkillCli([...oneWay, "--json"], home, {
      syncFileSystem: {
        async copyDirectory() {
          throw new Error("copy refused")
        },
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("resolve-conflicts: copy refused")
    expect(jsonLines(result.stdout)).toEqual([syncSummary({ failed: 1 })])
    expect(existsSync(target)).toBe(false)
  })

  test("rejects unsupported output combinations before starting a watch or copying files", async () => {
    const { home, source, target } = await roots()
    await writeSkill(source, "incoming")
    for (const args of [
      ["--sync-watch", "--json", "--dry-run", "--install"],
      ["--sync-project", "--from", "claude", "--json"],
      [...oneWay, "--include-unchanged"],
    ]) {
      const result = await runSkillCli(args, home)
      expect(result.stdout).toBe("")
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain("requires")
    }
    expect(existsSync(target)).toBe(false)
  })
})

describe("swiz skill --sync conflict resolution", () => {
  test("a converted copy of the target is unchanged, not a conflict", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-converted-xyz"
    const claudeText = "---\nallowed-tools: Bash, Read\n---\nUse Bash, then Read the output.\n"
    const geminiText = convertSkillContent(
      claudeText,
      getAgent("claude")!,
      getAgent("gemini")!,
      AGENTS
    ).content
    expect(geminiText).not.toBe(claudeText)
    const targetDir = join(fakeHome, ".claude", "skills", skillName)
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), geminiText)
    await writeSkill(targetDir, claudeText)
    const inodeBefore = (await stat(targetDir)).ino

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${skillName} (1 equivalent after tool-name conversion)`)
    expect(stdout).toContain("0 overwritten")
    expect((await stat(targetDir)).ino).toBe(inodeBefore)
  })

  test("a source matching an older commit never replaces the newer target, even with --overwrite", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-stale-source-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const targetPath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), "version one\n")
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    await writeFile(targetPath, "version two\n")
    await commitAll(claudeRoot, "v2", "2026-02-01T00:00:00Z")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "version one\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${skillName} (1 newer in target)`)
    expect(stdout).toContain(`keep ${skillName}/SKILL.md: source matches older`)
    expect(await Bun.file(targetPath).text()).toBe("version two\n")
  })

  test("a target matching a commit older than the source's edits is fast-forwarded without --overwrite", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-stale-target-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const targetPath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), "version one\n", { "keep.md": "target only\n" })
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "version two\n")

    const dry = await runSkillCli(["--sync-gemini", "--dry-run"], fakeHome)
    expect(dry.stdout).toContain(`would update ${skillName} (1 updated)`)
    expect(await Bun.file(targetPath).text()).toBe("version one\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`updated ${skillName} (1 updated)`)
    expect(stdout).toContain("source has later unrecorded edits")
    expect(stdout).toContain("1 updated")
    expect(await Bun.file(targetPath).text()).toBe("version two\n")
    expect(await Bun.file(join(claudeRoot, skillName, "keep.md")).text()).toBe("target only\n")
  })

  test("independent edits on both sides are three-way merged against the committed base", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-merge-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const targetPath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), TEN_LINES)
    await commitAll(claudeRoot, "base", "2026-01-01T00:00:00Z")
    await writeFile(targetPath, TEN_LINES.replace("a\n", "A target\n"))
    await writeSkill(
      join(fakeHome, ".gemini", "skills", skillName),
      TEN_LINES.replace("j\n", "J source\n")
    )

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`updated ${skillName} (1 merged)`)
    expect(await Bun.file(targetPath).text()).toBe(
      TEN_LINES.replace("a\n", "A target\n").replace("j\n", "J source\n")
    )
  })

  test("overlapping edits are a conflict that only --overwrite replaces", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-conflict-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const targetPath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), TEN_LINES)
    await commitAll(claudeRoot, "base", "2026-01-01T00:00:00Z")
    await writeFile(targetPath, TEN_LINES.replace("e\n", "E target\n"))
    await writeSkill(
      join(fakeHome, ".gemini", "skills", skillName),
      TEN_LINES.replace("e\n", "E source\n")
    )

    const skipped = await runSkillCli(["--sync-gemini"], fakeHome)
    expect(skipped.exitCode).toBe(0)
    expect(skipped.stdout).toContain(`skipped ${skillName} (target differs: 1 modified)`)
    expect(skipped.stdout).toContain(
      `conflict ${skillName}/SKILL.md: both sides edited the same lines since`
    )
    expect(await Bun.file(targetPath).text()).toContain("E target")

    const overwritten = await runSkillCli(["--sync-gemini", "--overwrite"], fakeHome)
    expect(overwritten.stdout).toContain(`overwritten ${skillName} (1 modified)`)
    expect(await Bun.file(targetPath).text()).toContain("E source")
  })

  test("a source last changed before the target's history began is kept out", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-predates-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const targetPath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), "reshaped by the target\n")
    await commitAll(claudeRoot, "import", "2026-03-01T00:00:00Z")
    const sourcePath = join(fakeHome, ".gemini", "skills", skillName, "SKILL.md")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "upstream original\n")
    await setMtime(sourcePath, "2026-01-01T00:00:00Z")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${skillName} (1 newer in target)`)
    expect(stdout).toContain("before target history began")
    expect(await Bun.file(targetPath).text()).toBe("reshaped by the target\n")
  })

  test("a committed deletion is kept, while a file merely missing from the checkout is added", async () => {
    const fakeHome = await createTempDir()
    const deleted = "resolve-deleted-xyz"
    const missing = "resolve-missing-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    for (const name of [deleted, missing]) {
      await writeSkill(join(claudeRoot, name), "same\n", { "extra.md": "extra\n" })
      await writeSkill(join(fakeHome, ".gemini", "skills", name), "same\n", {
        "extra.md": "extra\n",
      })
    }
    await commitAll(claudeRoot, "add", "2026-01-01T00:00:00Z")
    await rm(join(claudeRoot, deleted, "extra.md"))
    await runGit(claudeRoot, ["rm", "-q", "--cached", join(deleted, "extra.md")])
    await commitAll(claudeRoot, "remove extra", "2026-02-01T00:00:00Z")
    // Missing from the working tree, but no commit records the removal.
    await rm(join(claudeRoot, missing, "extra.md"))

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${deleted} (1 newer in target)`)
    expect(stdout).toContain(`keep ${deleted}/extra.md: removed from target in`)
    expect(existsSync(join(claudeRoot, deleted, "extra.md"))).toBe(false)
    expect(stdout).toContain(`updated ${missing} (1 added)`)
    expect(await Bun.file(join(claudeRoot, missing, "extra.md")).text()).toBe("extra\n")
  })

  test("Claude skills history decides between two stale copies when neither side is Claude", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-reference-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    await writeSkill(join(claudeRoot, skillName), "version one\n")
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    await writeFile(join(claudeRoot, skillName, "SKILL.md"), "version two\n")
    await commitAll(claudeRoot, "v2", "2026-02-01T00:00:00Z")
    // A copy of old content with a fresh mtime: mtimes alone would call it newest.
    await writeSkill(join(fakeHome, ".agents", "skills", skillName), "version one\n")
    const targetPath = join(fakeHome, ".gemini", "skills", skillName, "SKILL.md")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "version two\n")
    await setMtime(targetPath, "2026-02-02T00:00:00Z")

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "agents", "--to", "gemini", "--overwrite"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`unchanged ${skillName} (1 newer in target)`)
    expect(await Bun.file(targetPath).text()).toBe("version two\n")
  })

  test("new markdown in a converted copy is converted on the way in", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-converted-added-xyz"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const claudeText = "Use Bash to run it.\n"
    const addedClaude = "Read the file, then use Bash.\n"
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), claudeText)
    await writeSkill(
      join(fakeHome, ".gemini", "skills", skillName),
      convertSkillContent(claudeText, claude, gemini, AGENTS).content,
      { "references/extra.md": convertSkillContent(addedClaude, claude, gemini, AGENTS).content }
    )

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`updated ${skillName} (1 added)`)
    const added = join(fakeHome, ".claude", "skills", skillName, "references", "extra.md")
    expect(await Bun.file(added).text()).toBe(addedClaude)
  })

  test("node_modules and .DS_Store are never synced as skill content", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-junk-xyz"
    await writeSkill(join(fakeHome, ".gemini", "skills", "node_modules"), "not a skill\n")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "same\n", {
      ".DS_Store": "finder\n",
    })
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), "same\n")

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).not.toContain("node_modules")
    expect(stdout).toContain(`unchanged ${skillName}`)
    expect(existsSync(join(fakeHome, ".claude", "skills", "node_modules"))).toBe(false)
    expect(existsSync(join(fakeHome, ".claude", "skills", skillName, ".DS_Store"))).toBe(false)
  })
})

describe("swiz skill --sync converted-copy edits", () => {
  test("an edit to a converted copy reaches the canonical target in target tool names", async () => {
    const fakeHome = await createTempDir()
    const skillName = "resolve-converted-edit-xyz"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const toGemini = (text: string) => convertSkillContent(text, claude, gemini, AGENTS).content
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const claudeV1 = "Use TaskList first.\n\nKeep this paragraph.\n\nUse Bash to run it.\n"
    await writeSkill(join(claudeRoot, skillName), claudeV1)
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    // Gemini holds the converted copy plus one new line written in its own tool names.
    const geminiEdited = toGemini(claudeV1) + toGemini("Finish with Bash.\n")
    expect(geminiEdited).toContain("run_shell_command")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), geminiEdited)

    const { stdout, exitCode } = await runSkillCli(["--sync-gemini"], fakeHome)

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`updated ${skillName} (1 updated)`)
    // TaskList survives even though Gemini folds every task tool into one name.
    expect(await Bun.file(join(claudeRoot, skillName, "SKILL.md")).text()).toBe(
      `${claudeV1}Finish with Bash.\n`
    )
  })

  test("a new skill reaches another agent in that agent's tool names, while agents stays verbatim", async () => {
    const fakeHome = await createTempDir()
    const skillName = "new-skill-converted-xyz"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const toGemini = (text: string) => convertSkillContent(text, claude, gemini, AGENTS).content
    const text = "Use Bash, then Read the output.\n"
    const notes = "Run Bash first.\n"
    await writeSkill(join(fakeHome, ".claude", "skills", skillName), text, {
      "references/notes.md": notes,
    })

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "claude", "--to", "gemini"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`converted ${skillName}/SKILL.md to target tool names`)
    const geminiDir = join(fakeHome, ".gemini", "skills", skillName)
    expect(await Bun.file(join(geminiDir, "SKILL.md")).text()).toBe(toGemini(text))
    expect(await Bun.file(join(geminiDir, "references", "notes.md")).text()).toBe(toGemini(notes))
    expect(toGemini(text)).not.toBe(text)

    // Control: the agents root shares Claude's vocabulary, so its copy stays verbatim.
    const agents = await runSkillCli(["--sync", "--from", "claude", "--to", "agents"], fakeHome)
    expect(agents.stdout).not.toContain("to target tool names")
    expect(await Bun.file(join(fakeHome, ".agents", "skills", skillName, "SKILL.md")).text()).toBe(
      text
    )
  })

  test("--overwrite replaces a converted copy in target tool names, not raw source text", async () => {
    const fakeHome = await createTempDir()
    const skillName = "overwrite-converted-xyz"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const toGemini = (text: string) => convertSkillContent(text, claude, gemini, AGENTS).content
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const geminiDir = join(fakeHome, ".gemini", "skills", skillName)
    const base = "Use Bash first.\n\nKeep this paragraph.\n\nThen Read the output.\n"
    await writeSkill(join(claudeRoot, skillName), base)
    await commitAll(claudeRoot, "base", "2026-01-01T00:00:00Z")
    const claudeEdited = base.replace("Keep this paragraph.", "Claude rewrote this with Bash.")
    const notes = "Run Bash before Read.\n"
    await writeSkill(join(claudeRoot, skillName), claudeEdited, { "references/notes.md": notes })
    // Gemini keeps its converted copy and edits the same line: an unresolvable conflict.
    await writeSkill(
      geminiDir,
      toGemini(base).replace("Keep this paragraph.", "Gemini rewrote this paragraph.")
    )

    const skipped = await runSkillCli(["--sync", "--from", "claude", "--to", "gemini"], fakeHome)
    expect(skipped.stdout).toContain(`skipped ${skillName}`)

    const { stdout, exitCode } = await runSkillCli(
      ["--sync", "--from", "claude", "--to", "gemini", "--overwrite"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`overwritten ${skillName}`)
    expect(stdout).toContain(`converted ${skillName}/SKILL.md to target tool names`)
    const skillText = await Bun.file(join(geminiDir, "SKILL.md")).text()
    expect(skillText).toBe(toGemini(claudeEdited))
    expect(skillText).not.toContain("Bash")
    expect(await Bun.file(join(geminiDir, "references", "notes.md")).text()).toBe(toGemini(notes))
  })
})

// ─── swiz skill --sync-all (direction resolved per file) ─────────────────────

describe("swiz skill --sync-all", () => {
  test("an edit in one spoke reaches the hub and every other spoke in one pass, then settles", async () => {
    const fakeHome = await createTempDir()
    const skillName = "all-propagate-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    await writeSkill(join(claudeRoot, skillName), "one\n")
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), "one\n")
    await setMtime(join(fakeHome, ".gemini", "skills", skillName, "SKILL.md"), OLD_MTIME)
    await writeSkill(join(fakeHome, ".codex", "skills", skillName), "two\n")
    const args = ["--sync-all", "--agents", "claude,gemini,codex"]

    const first = await runSkillCli(args, fakeHome)
    const second = await runSkillCli(args, fakeHome)

    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain(`updated codex→claude/${skillName} (1 updated)`)
    expect(first.stdout).toContain(`updated claude→gemini/${skillName} (1 updated)`)
    for (const agent of ["claude", "gemini", "codex"]) {
      const path = join(fakeHome, `.${agent}`, "skills", skillName, "SKILL.md")
      expect(await Bun.file(path).text()).toBe("two\n")
    }
    expect(second.stdout).toContain("0 copied, 0 updated")
  })

  test("a skill found in one root is added to the others in each agent's tool names", async () => {
    const fakeHome = await createTempDir()
    const skillName = "all-new-xyz"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const codex = getAgent("codex")!
    const claudeText = "Use Bash, then Read the result.\n"
    const geminiText = convertSkillContent(claudeText, claude, gemini, AGENTS).content
    await mkdir(join(fakeHome, ".claude", "skills"), { recursive: true })
    await mkdir(join(fakeHome, ".codex", "skills"), { recursive: true })
    await writeSkill(join(fakeHome, ".gemini", "skills", skillName), geminiText)

    const { stdout, exitCode } = await runSkillCli(
      ["--sync-all", "--agents", "claude,gemini,codex"],
      fakeHome
    )

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`copied gemini→claude/${skillName}`)
    expect(stdout).toContain(`copied claude→codex/${skillName}`)
    const read = (agent: string) =>
      Bun.file(join(fakeHome, `.${agent}`, "skills", skillName, "SKILL.md")).text()
    expect(await read("claude")).toBe(claudeText)
    expect(await read("codex")).toBe(convertSkillContent(claudeText, claude, codex, AGENTS).content)
  })

  test("by default every existing root joins once, even when two agents share a directory", async () => {
    const fakeHome = await createTempDir()
    await mkdir(join(fakeHome, ".claude", "skills"), { recursive: true })
    await mkdir(join(fakeHome, ".gemini", "skills"), { recursive: true })

    const { stdout, exitCode } = await runSkillCli(["--sync-all", "--dry-run"], fakeHome)

    expect(exitCode).toBe(0)
    // antigravity also uses ~/.gemini/skills; cursor and codex roots do not exist here.
    expect(stdout).toContain("Roots: claude ~/.claude/skills | gemini ~/.gemini/skills\n")
  })

  test("a skill deleted from one root is removed from the others instead of copied back", async () => {
    const fakeHome = await createTempDir()
    const skillName = "all-deleted-xyz"
    const args = ["--sync-all", "--agents", "claude,gemini,codex"]
    for (const agent of ["claude", "gemini", "codex"]) {
      await writeSkill(join(fakeHome, `.${agent}`, "skills", skillName), "same\n")
    }
    const trashed: string[] = []
    const syncFileSystem = {
      async trashDirectory(path: string) {
        trashed.push(path)
        await rm(path, { recursive: true })
        return true
      },
    }
    await runSkillCli(args, fakeHome, { syncFileSystem })
    await rm(join(fakeHome, ".codex", "skills", skillName), { recursive: true })

    const { stdout, exitCode } = await runSkillCli(args, fakeHome, { syncFileSystem })
    const after = await runSkillCli(args, fakeHome, { syncFileSystem })

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`removed claude/${skillName} (deleted from codex)`)
    expect(stdout).toContain(`removed gemini/${skillName} (deleted from codex)`)
    expect(stdout).toContain("2 removed")
    expect(stdout).not.toContain(`copied claude→codex/${skillName}`)
    expect(trashed.sort()).toEqual(
      ["claude", "gemini"].map((agent) => join(fakeHome, `.${agent}`, "skills", skillName))
    )
    expect(after.stdout).not.toContain(skillName)
  })

  test("a root that loses many skills at once is restored, not mirrored as deletions", async () => {
    const fakeHome = await createTempDir()
    const args = ["--sync-all", "--agents", "claude,gemini,codex"]
    const names = Array.from({ length: 7 }, (_, i) => `all-reset-${i}-xyz`)
    for (const agent of ["claude", "gemini", "codex"]) {
      for (const name of names)
        await writeSkill(join(fakeHome, `.${agent}`, "skills", name), "same\n")
    }
    const syncFileSystem = {
      trashDirectory: async () => {
        throw new Error("a reset root must not trigger any trashing")
      },
    }
    await runSkillCli(args, fakeHome, { syncFileSystem })
    // e.g. a reinstall empties the Codex skills folder.
    await rm(join(fakeHome, ".codex", "skills"), { recursive: true })

    const { stdout, stderr, exitCode } = await runSkillCli(args, fakeHome, { syncFileSystem })

    expect(stderr).toBe("")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("not carrying deletions from codex: 7 skills are missing")
    expect(stdout.match(/not carrying deletions/g)).toHaveLength(1)
    for (const name of names) {
      expect(await Bun.file(join(fakeHome, ".codex", "skills", name, "SKILL.md")).text()).toBe(
        "same\n"
      )
      expect(await Bun.file(join(fakeHome, ".claude", "skills", name, "SKILL.md")).exists()).toBe(
        true
      )
    }
  })

  test("a deleted skill edited elsewhere since the last sync is restored, not removed", async () => {
    const fakeHome = await createTempDir()
    const skillName = "all-deleted-edited-xyz"
    const args = ["--sync-all", "--agents", "claude,gemini,codex"]
    const claudeRoot = join(fakeHome, ".claude", "skills")
    await writeSkill(join(claudeRoot, skillName), "version one\n")
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    for (const agent of ["gemini", "codex"]) {
      const dir = join(fakeHome, `.${agent}`, "skills", skillName)
      await writeSkill(dir, "version one\n")
      await setMtime(join(dir, "SKILL.md"), OLD_MTIME)
    }
    const syncFileSystem = {
      trashDirectory: async () => {
        throw new Error("nothing should be trashed")
      },
    }
    await runSkillCli(args, fakeHome, { syncFileSystem })
    await rm(join(fakeHome, ".codex", "skills", skillName), { recursive: true })
    await writeFile(join(fakeHome, ".gemini", "skills", skillName, "SKILL.md"), "version two\n")

    const { stdout, exitCode } = await runSkillCli(args, fakeHome, { syncFileSystem })

    expect(exitCode).toBe(0)
    expect(stdout).toContain(
      `restoring ${skillName}: deleted from codex, but gemini changed it since the last sync`
    )
    const codexPath = join(fakeHome, ".codex", "skills", skillName, "SKILL.md")
    expect(await Bun.file(codexPath).text()).toBe("version two\n")
  })

  test("--sync-all refuses a direction or --overwrite", async () => {
    const fakeHome = await createTempDir()
    const directed = await runSkillCli(["--sync-all", "--from", "gemini"], fakeHome)
    const forced = await runSkillCli(["--sync-all", "--overwrite"], fakeHome)

    expect(directed.stderr).toContain("--sync-all resolves direction itself")
    expect(forced.stderr).toContain("--overwrite has no side to favour")
  })
})

// ─── swiz skill --sync-watch ─────────────────────────────────────────────────

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await Bun.sleep(20)
  }
  return await check()
}

function waitForSkillContents(paths: string[], expected: string) {
  // Sync moves the previous directory aside before it installs the replacement.
  const read = (path: string) =>
    Bun.file(path)
      .text()
      .catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
  return waitFor(async () => {
    const texts = await Promise.all(paths.map(read))
    return texts.every((text) => text === expected)
  }, 5000)
}

/** Start a watch with a short quiet window; stop() aborts it and returns the captured run. */
function startSyncWatch(fakeHome: string, quietMs: number, args = ["--from", "gemini"]) {
  const controller = new AbortController()
  const running = runSkillCli(["--sync-watch", ...args], fakeHome, {
    watchQuietMs: quietMs,
    watchSweepMs: 50,
    watchSignal: controller.signal,
  })
  const stop = () => {
    controller.abort()
    return running
  }
  // A failed poll or assertion must still release the in-process command's environment lock.
  onTestFinished(stop)
  return { stop }
}

const OLD_MTIME = "2026-01-01T00:00:00Z"

describe("swiz skill --sync-watch", () => {
  test("a quiet skill syncs on start and the watch stops cleanly when signalled", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-initial-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    await writeSkill(sourceDir, "ready\n")
    await setMtime(join(sourceDir, "SKILL.md"), OLD_MTIME)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")

    const watch = startSyncWatch(fakeHome, 150)
    const synced = await waitForSkillContents([targetPath], "ready\n")
    const { stdout, exitCode } = await watch.stop()

    expect(synced).toBe(true)
    expect(exitCode).toBe(0)
    expect(stdout).toContain("Watching Gemini CLI → Claude Code skills.")
    expect(stdout).toContain(`copied ${skillName}`)
    expect(stdout).toContain("Stopped watching.")
    expect(await Bun.file(targetPath).text()).toBe("ready\n")
  })

  test("an edit in progress is held until the skill has been quiet, then synced in its final state", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-burst-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")
    await mkdir(join(fakeHome, ".gemini", "skills"), { recursive: true })
    const watch = startSyncWatch(fakeHome, 400)

    // Keep editing faster than the quiet window: nothing may be copied mid-burst.
    for (let draft = 0; draft < 8; draft++) {
      await writeSkill(sourceDir, `draft ${draft}\n`)
      await Bun.sleep(100)
      expect(await Bun.file(targetPath).exists()).toBe(false)
    }
    await writeSkill(sourceDir, "final\n")
    const synced = await waitFor(() => Bun.file(targetPath).exists(), 5000)
    const { stdout } = await watch.stop()

    expect(synced).toBe(true)
    expect(await Bun.file(targetPath).text()).toBe("final\n")
    expect(stdout.match(new RegExp(`copied ${skillName}`, "g"))).toHaveLength(1)
  })

  test("the watch's own writes and settled skills are not synced again", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-echo-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    await writeSkill(sourceDir, "stable\n")
    await setMtime(join(sourceDir, "SKILL.md"), OLD_MTIME)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")

    const watch = startSyncWatch(fakeHome, 100)
    await waitFor(() => Bun.file(targetPath).exists(), 5000)
    // Several quiet windows and sweeps pass with nothing changing.
    await Bun.sleep(800)
    const { stdout } = await watch.stop()

    expect(stdout.match(new RegExp(`copied ${skillName}`, "g"))).toHaveLength(1)
    expect(stdout).not.toContain(`unchanged ${skillName}`)
  })

  test("a source edited after syncing propagates without git history", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-propagate-xyz"
    const sourceDir = join(fakeHome, ".gemini", "skills", skillName)
    await writeSkill(sourceDir, "version one\n")
    await setMtime(join(sourceDir, "SKILL.md"), OLD_MTIME)
    const targetPath = join(fakeHome, ".claude", "skills", skillName, "SKILL.md")

    const watch = startSyncWatch(fakeHome, 150)
    await waitFor(() => Bun.file(targetPath).exists(), 5000)
    await writeFile(join(sourceDir, "SKILL.md"), "version two\n")
    const propagated = await waitForSkillContents([targetPath], "version two\n")
    const { stdout } = await watch.stop()

    expect(propagated).toBe(true)
    expect(stdout).toContain(`updated ${skillName} (1 updated)`)
    expect(stdout).toContain("target matches last sync")
  })

  test("two-way watch carries a spoke edit through the hub to the other spokes without git", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-two-way-xyz"
    const paths = ["claude", "gemini", "codex"].map((agent) =>
      join(fakeHome, `.${agent}`, "skills", skillName, "SKILL.md")
    )
    for (const path of paths) {
      await writeSkill(join(path, ".."), "version one\n")
      await setMtime(path, OLD_MTIME)
    }

    const watch = startSyncWatch(fakeHome, 150, ["--agents", "claude,gemini,codex"])
    // Let the first pass settle and record its baselines.
    await Bun.sleep(500)
    await writeFile(paths[2]!, "version two\n")
    const propagated = await waitForSkillContents(paths, "version two\n")
    const { stdout } = await watch.stop()

    expect(propagated).toBe(true)
    expect(stdout).toContain(`updated codex→claude/${skillName} (1 updated)`)
    expect(stdout).toContain(`updated claude→gemini/${skillName} (1 updated)`)
  })

  test("two-way watch keeps a revert to the committed version instead of undoing it", async () => {
    const fakeHome = await createTempDir()
    const skillName = "watch-revert-xyz"
    const claudeRoot = join(fakeHome, ".claude", "skills")
    const claudePath = join(claudeRoot, skillName, "SKILL.md")
    await writeSkill(join(claudeRoot, skillName), "version one\n")
    await commitAll(claudeRoot, "v1", "2026-01-01T00:00:00Z")
    // An uncommitted change reached every root before the watch started.
    const paths = ["claude", "gemini", "codex"].map((agent) =>
      join(fakeHome, `.${agent}`, "skills", skillName, "SKILL.md")
    )
    for (const path of paths) {
      await writeSkill(join(path, ".."), "version two\n")
      await setMtime(path, OLD_MTIME)
    }

    const watch = startSyncWatch(fakeHome, 150, ["--agents", "claude,gemini,codex"])
    await Bun.sleep(500)
    // Revert Claude's copy to HEAD, as a session cleaning up the change would.
    await writeFile(claudePath, "version one\n")
    const reverted = await waitForSkillContents(paths, "version one\n")
    await Bun.sleep(600)
    const { stdout } = await watch.stop()

    expect(reverted).toBe(true)
    // Control: the stale "version two" copies must not have been copied back over it.
    expect(await Bun.file(claudePath).text()).toBe("version one\n")
    expect(stdout).toContain("source changed since the last sync; target has not")
    expect(stdout).not.toContain(`updated gemini→claude/${skillName}`)
  })

  test("--sync-watch rejects a skill name, --overwrite without a direction, and other modes", async () => {
    const fakeHome = await createTempDir()
    const named = await runSkillCli(["--sync-watch", "--from", "gemini", "one-skill"], fakeHome)
    const undirected = await runSkillCli(["--sync-watch", "--overwrite"], fakeHome)
    const mixed = await runSkillCli(["--sync-watch", "--sync", "--from", "gemini"], fakeHome)

    expect(named.stderr).toContain("--sync-watch does not accept a skill name.")
    expect(undirected.stderr).toContain("--overwrite has no side to favour")
    expect(mixed.stderr).toContain("mutually exclusive")
    for (const run of [named, undirected, mixed]) expect(run.exitCode).not.toBe(0)
  })

  test("SIGTERM stops a running watch with exit code 0", async () => {
    const fakeHome = await createTempDir()
    const tempCwd = await createTempDir()
    await mkdir(join(fakeHome, ".gemini", "skills"), { recursive: true })
    // PROCESS_CONTRACT_TEST: signal handling needs a real process; SIGTERM must stop the watch
    // loop and exit 0, which an in-process command runner cannot observe.
    const proc = Bun.spawn(
      ["bun", join(process.cwd(), "index.ts"), "skill", "--sync-watch", "--from", "gemini"],
      {
        cwd: tempCwd,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: fakeHome, SWIZ_DIRECT: "1", AI_TEST_NO_BACKEND: "1" },
      }
    )
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let output = ""
    const ready = await waitFor(async () => {
      const { value, done } = await reader.read()
      if (value) output += decoder.decode(value)
      return done || output.includes("Stop with Ctrl+C or SIGTERM")
    }, 15_000)
    expect(ready).toBe(true)

    proc.kill("SIGTERM")
    const [rest, stderr] = await Promise.all([
      (async () => {
        let tail = ""
        for (;;) {
          const { value, done } = await reader.read()
          if (value) tail += decoder.decode(value)
          if (done) return tail
        }
      })(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    // The CLI's immediate-exit handler defers to the watch instead of exiting with 143.
    expect(stderr).toContain("Finishing the current step")
    expect(stderr).not.toContain("Cleaning up")
    expect(proc.exitCode).toBe(0)
    expect(output + rest).toContain("Stopped watching.")
  })
})

// ─── convertSkillContent unit tests ──────────────────────────────────────────

describe("convertSkillContent", () => {
  test("no-op when from and to are the same agent", () => {
    const content = "---\nallowed-tools: Bash, Edit\n---\nUse Bash to run commands.\n"
    const claude = getAgent("claude")!
    const { content: result, unmapped } = convertSkillContent(content, claude, claude, AGENTS)
    expect(result).toBe(content)
    expect(unmapped).toHaveLength(0)
  })

  test("rewrites frontmatter allowed-tools for claude → gemini", () => {
    const content = "---\nallowed-tools: Bash, Edit, Write\n---\n# Body\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("run_shell_command")
    expect(result).toContain("replace")
    expect(result).toContain("write_file")
    expect(result).not.toContain("allowed-tools: Bash")
  })

  test("rewrites frontmatter allowed-tools for claude → cursor", () => {
    const content = "---\nallowed-tools: Bash, Edit\n---\n# Body\n"
    const claude = getAgent("claude")!
    const cursor = getAgent("cursor")!
    const { content: result } = convertSkillContent(content, claude, cursor, AGENTS)
    expect(result).toContain("Shell")
    expect(result).toContain("StrReplace")
  })

  test("rewrites body tool name references whole-word (claude → gemini)", () => {
    const content = "---\n---\nUse Bash to run commands. Do not use BashExtra.\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("run_shell_command")
    // BashExtra should not be partially rewritten
    expect(result).toContain("BashExtra")
  })

  test("rewrites TaskCreate and TaskUpdate to gemini equivalents", () => {
    const content = "---\n---\nCall TaskCreate to plan. Then use TaskUpdate to track.\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("write_todos")
    expect(result).not.toContain("TaskCreate")
    expect(result).not.toContain("TaskUpdate")
  })

  test("leaves TaskList and TaskGet as canonical names when converting to codex (post-#570)", () => {
    const content = "---\n---\nUse TaskList first, then TaskGet for details.\n"
    const claude = getAgent("claude")!
    const codex = getAgent("codex")!
    const { content: result } = convertSkillContent(content, claude, codex, AGENTS)
    // Codex has no native task tool aliases, so canonical names pass through.
    expect(result).toContain("TaskList")
    expect(result).toContain("TaskGet")
  })

  test("rewrites TaskList and TaskGet to gemini equivalent via conversion supplement", () => {
    const content = "---\n---\nUse TaskList first, then TaskGet for details.\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("write_todos")
    expect(result).not.toContain("TaskList")
    expect(result).not.toContain("TaskGet")
  })

  test("leaves task tools as canonical when converting to codex (no native task tools)", () => {
    const content =
      '---\nallowed-tools:\n  - "TaskCreate"\n  - "TaskList"\n  - "TaskGet"\n  - "TaskUpdate"\n---\nTaskCreate TaskList TaskGet TaskUpdate\n'
    const claude = getAgent("claude")!
    const codex = getAgent("codex")!
    const { content: result } = convertSkillContent(content, claude, codex, AGENTS)
    expect(result).not.toContain("update_plan")
    expect(result).toContain("TaskCreate")
    expect(result).toContain("TaskList")
    expect(result).toContain("TaskGet")
    expect(result).toContain("TaskUpdate")
  })

  test("rewrites source-specific names back to canonical (gemini → claude)", () => {
    const content =
      "---\nallowed-tools: run_shell_command, write_file\n---\nUse run_shell_command.\n"
    const gemini = getAgent("gemini")!
    const claude = getAgent("claude")!
    const { content: result } = convertSkillContent(content, gemini, claude, AGENTS)
    expect(result).toContain("Bash")
    expect(result).toContain("Write")
    expect(result).not.toContain("run_shell_command")
  })

  test("surface unmapped tool names without data loss", () => {
    // NotebookEdit has no Gemini equivalent (maps to 'NotebookEdit' itself).
    // It is kept in allowed-tools (since Gemini defines NotebookEdit: NotebookEdit in toolAliases)
    // and preserved in body.
    const content =
      "---\nallowed-tools: Bash, NotebookEdit\n---\nUse NotebookEdit to edit notebooks.\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result, unmapped } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("run_shell_command")
    expect(result).toContain("allowed-tools: run_shell_command, NotebookEdit")
    // NotebookEdit preserved as-is in the body
    expect(result).toContain("Use NotebookEdit")
    expect(Array.isArray(unmapped)).toBe(true)
  })

  test("filters out unavailable tools from frontmatter allowed-tools list", () => {
    const content =
      '---\nallowed-tools:\n  - "Bash"\n  - "Skill"\n  - "NotebookEdit"\n  - "Edit"\n---\n'
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result } = convertSkillContent(content, claude, gemini, AGENTS)
    // run_shell_command (from Bash) and replace (from Edit) should be present
    expect(result).toContain("run_shell_command")
    expect(result).toContain("replace")
    // NotebookEdit should be present (identity mapped in Gemini toolAliases)
    expect(result).toContain("NotebookEdit")
    // Skill (unavailable in Gemini) should be filtered out
    expect(result).not.toContain("Skill")
  })

  test("converts codex tool names to claude (codex → claude)", () => {
    const content = "---\nallowed-tools: shell_command, read_file\n---\nUse shell_command.\n"
    const codex = getAgent("codex")!
    const claude = getAgent("claude")!
    const { content: result } = convertSkillContent(content, codex, claude, AGENTS)
    expect(result).toContain("Bash")
    expect(result).toContain("Read")
    expect(result).not.toContain("shell_command")
    expect(result).not.toContain("read_file")
  })

  test("remaps the base name in Tool(specifier) tokens (claude → gemini)", () => {
    const content = "---\nallowed-tools: Bash(git add:*), Read\n---\n# Body\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result, unmapped } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain("allowed-tools: run_shell_command(git add:*), read_file")
    expect(unmapped).toHaveLength(0)
  })

  test("preserves quoted Tool(specifier) tokens with quotes intact", () => {
    const content = '---\nallowed-tools: "Bash(git commit:*)", Edit\n---\n'
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result, unmapped } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).toContain('"run_shell_command(git commit:*)"')
    expect(unmapped).toHaveLength(0)
  })

  test("reports the base name when a specifier tool has no target equivalent", () => {
    const content = "---\nallowed-tools: ImaginaryTool(x:*)\n---\nUse ImaginaryTool(x:*).\n"
    const claude = getAgent("claude")!
    const gemini = getAgent("gemini")!
    const { content: result, unmapped } = convertSkillContent(content, claude, gemini, AGENTS)
    expect(result).not.toContain("allowed-tools: ImaginaryTool(x:*)")
    expect(result).toContain("Use ImaginaryTool(x:*)")
    expect(unmapped).toEqual(["ImaginaryTool"])
  })
})

// ─── swiz skill --convert (single skill) ──────────────────────────────────────

describe("swiz skill --convert with a skill name", () => {
  test("converts only the named skill", async () => {
    const fakeHome = await createTempDir()
    for (const name of ["convert-pick-me", "convert-leave-me"]) {
      const dir = join(fakeHome, ".claude", "skills", name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "SKILL.md"), "---\nallowed-tools: Bash\n---\nUse Bash.\n")
    }

    const { stdout, exitCode } = await runSkillCli(
      ["--convert", "--from", "claude", "--to", "gemini", "convert-pick-me"],
      fakeHome
    )
    expect(exitCode).toBe(0)
    expect(stdout).toContain("converted convert-pick-me")

    const pickedTarget = join(fakeHome, ".gemini", "skills", "convert-pick-me", "SKILL.md")
    expect(await Bun.file(pickedTarget).text()).toContain("run_shell_command")
    const leftTarget = join(fakeHome, ".gemini", "skills", "convert-leave-me", "SKILL.md")
    expect(await Bun.file(leftTarget).exists()).toBe(false)
  })

  test("errors with a clear message when the named skill does not exist", async () => {
    const fakeHome = await createTempDir()
    const { stderr, exitCode } = await runSkillCli(
      ["--convert", "--from", "claude", "--to", "gemini", "missing-convert-skill-xyz"],
      fakeHome
    )
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain("Skill not found: missing-convert-skill-xyz")
  })
})

// ─── error handling ───────────────────────────────────────────────────────────

describe("swiz skill <unknown-name> (error handling)", () => {
  test("exits non-zero when skill is not found", async () => {
    const fakeHome = await createTempDir()
    const { exitCode } = await runListCmd(["nonexistent-skill-zyx-123"], fakeHome)
    expect(exitCode).not.toBe(0)
  })

  test("error message identifies the missing skill by name", async () => {
    const fakeHome = await createTempDir()
    const { stderr } = await runListCmd(["totally-missing-skill-abc"], fakeHome)
    expect(stderr).toContain("totally-missing-skill-abc")
  })

  test("error message hints to run 'swiz skill' to list skills", async () => {
    const fakeHome = await createTempDir()
    const { stderr } = await runListCmd(["ghost-skill-xyz"], fakeHome)
    expect(stderr).toContain("swiz skill")
  })

  test("--dry-run requires --sync-gemini", async () => {
    const fakeHome = await createTempDir()
    const { stderr, exitCode } = await runListCmd(["--dry-run"], fakeHome)
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain("--sync-gemini")
  })
})

// ─── expandInlineCommands (!`cmd`) ────────────────────────────────────────────

describe("expandInlineCommands (via swiz skill, no --raw)", () => {
  test("expands a single inline command in skill content", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "inline-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "Output: !`echo hello-world`\n")
    const { stdout } = await runSkillCli(["inline-skill-xyz"], fakeHome)
    expect(stdout).toContain("hello-world")
    expect(stdout).not.toContain("!`echo hello-world`")
  })

  test("expands multiple inline commands in order", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "multi-inline-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "A: !`echo alpha-val` B: !`echo beta-val`\n")
    const { stdout } = await runSkillCli(["multi-inline-xyz"], fakeHome)
    expect(stdout).toContain("alpha-val")
    expect(stdout).toContain("beta-val")
  })

  test("--raw suppresses inline command expansion", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "raw-inline-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "Cmd: !`echo should-not-appear`\n")
    const { stdout } = await runSkillCli(["--raw", "raw-inline-xyz"], fakeHome)
    expect(stdout).toContain("!`echo should-not-appear`")
    expect(stdout).not.toContain("should-not-appear\n")
  })
})

// ─── convert with supplementary files ──────────────────────────────────────────

describe("swiz skill --convert with supplementary files", () => {
  test("recursively converts markdown and copies other files", async () => {
    const fakeHome = await createTempDir()
    const claudeSkillsDir = join(fakeHome, ".claude", "skills")
    const geminiSkillsDir = join(fakeHome, ".gemini", "skills")

    // 1. Create a dummy skill for Claude with supplementary files
    const skillDir = join(claudeSkillsDir, "test-supplementary-skill")
    await mkdir(join(skillDir, "references"), { recursive: true })
    await mkdir(join(skillDir, "scripts"), { recursive: true })

    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nallowed-tools: Bash, Edit\n---\nUse Bash to run command.\n"
    )
    await writeFile(
      join(skillDir, "references", "guide.md"),
      "Detailed guides to call Edit on a file.\n"
    )
    await writeFile(join(skillDir, "scripts", "run.sh"), "#!/bin/bash\n# Will run a script\n")

    // 2. Run the convert command
    const result = await runSkillCli(
      ["--convert", "--from", "claude", "--to", "gemini", "test-supplementary-skill"],
      fakeHome
    )
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")

    // 3. Verify files converted/copied in target directory
    const targetDir = join(geminiSkillsDir, "test-supplementary-skill")
    const targetSkill = join(targetDir, "SKILL.md")
    const targetGuide = join(targetDir, "references", "guide.md")
    const targetScript = join(targetDir, "scripts", "run.sh")

    expect(existsSync(targetSkill)).toBe(true)
    expect(existsSync(targetGuide)).toBe(true)
    expect(existsSync(targetScript)).toBe(true)

    // Verify SKILL.md tool names mapped (Bash -> run_shell_command)
    const skillContent = await Bun.file(targetSkill).text()
    expect(skillContent).toContain("run_shell_command")
    expect(skillContent).not.toContain("Bash")

    // Verify references/guide.md tool names mapped (Edit -> replace)
    const guideContent = await Bun.file(targetGuide).text()
    expect(guideContent).toContain("replace")
    expect(guideContent).not.toContain("Edit")

    // Verify scripts/run.sh copied as-is
    const scriptContent = await Bun.file(targetScript).text()
    expect(scriptContent).toContain("# Will run a script")
  })
})
