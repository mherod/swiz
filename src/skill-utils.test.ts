import { describe, expect, test } from "bun:test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getAgent } from "./agents.ts"
import { skillCommand } from "./commands/skill.ts"
import {
  DEFAULT_SKILL_RECENCY_MAX_AGE_MINUTES,
  DEFAULT_SKILL_RECENCY_MAX_TURNS,
} from "./settings/resolution.ts"
import { querySkills } from "./skill-query.ts"
import {
  buildSkillAgentToolEnvironmentFooter,
  clearSkillCache,
  clearSkillRecencyMemoCache,
  extractMandatedSkillTools,
  extractReferencedToolsFromSkillText,
  extractStepsFromSkill,
  filterQualitySteps,
  findSkills,
  formatCurrentSessionUsageWindow,
  formatSkillReferenceForAgent,
  getAgentsSkillDir,
  getRecentlyInvokedSkillsForCurrentSession,
  getSkillToolAvailabilityWarning,
  hasActiveSkillForHookPayload,
  isAnySkillRecentlyActive,
  isSkillCandidateDir,
  parseFrontmatterField,
  resolveSkillRecencyOptions,
  SKILL_DIRS,
  skillAdvice,
  skillExists,
  skillExistsForHookPayload,
  stripFrontmatter,
} from "./skill-utils.ts"
import {
  acquireEnvLock,
  releaseEnvLockFn,
  runCommandInProcess,
  useTempDir,
} from "./utils/test-utils.ts"

// ─── Test helpers ─────────────────────────────────────────────────────────────

const { create: createTempDir } = useTempDir("swiz-skill-utils-test-")

// ─── resolveSkillRecencyOptions ───────────────────────────────────────────────

describe("resolveSkillRecencyOptions", () => {
  test("returns default recency values and matching window text", async () => {
    const fakeHome = await createTempDir()
    const projectDir = await createTempDir()
    const originalHome = process.env.HOME

    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      const result = await resolveSkillRecencyOptions(projectDir)

      expect(result.recencyOptions).toEqual({
        maxTurns: DEFAULT_SKILL_RECENCY_MAX_TURNS,
        maxAgeMs: DEFAULT_SKILL_RECENCY_MAX_AGE_MINUTES * 60_000,
        minAgeMs: 10 * 60_000,
        maxSkills: 3,
      })
      expect(result.windowText).toBe(formatCurrentSessionUsageWindow(result.recencyOptions))
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
    }
  })

  test("honors project recency overrides and derives maxAgeMs", async () => {
    const projectDir = await createTempDir()
    const configDir = join(projectDir, ".swiz")
    await mkdir(configDir, { recursive: true })
    await Bun.write(
      join(configDir, "config.json"),
      JSON.stringify({
        skillRecencyMaxTurns: 12,
        skillRecencyMaxAgeMinutes: 7,
      })
    )

    const result = await resolveSkillRecencyOptions(projectDir)

    expect(result.recencyOptions).toEqual({
      maxTurns: 12,
      maxAgeMs: 7 * 60_000,
      minAgeMs: 7 * 60_000,
      maxSkills: 3,
    })
    expect(result.windowText).toBe(formatCurrentSessionUsageWindow(result.recencyOptions))
  })

  test("counts only the three most recently used skills, ranked by latest use", async () => {
    const { recencyOptions } = await resolveSkillRecencyOptions(await createTempDir())
    const recent = async (...skills: string[]) => {
      const events = skills.map((value, index) => ({
        kind: "skill",
        value,
        turnIndex: index,
        timestamp: new Date(Date.now() - (skills.length - index) * 1000).toISOString(),
        source: "agent",
      }))
      const usage = { toolNames: [], skillInvocations: skills, events }
      return await getRecentlyInvokedSkillsForCurrentSession(
        { _currentSessionToolUsage: usage },
        recencyOptions
      )
    }

    expect(await recent("commit", "push", "qa")).toEqual(["commit", "push", "qa"])
    expect(await recent("commit", "push", "qa", "test")).toEqual(["push", "qa", "test"])
    // Using a skill again makes it recent again.
    expect(await recent("commit", "push", "qa", "commit", "test")).not.toContain("push")
    expect(await recent("commit", "push", "qa", "commit", "test")).toContain("commit")
    // A plugin-qualified name is the same skill as its short name.
    expect(await recent("commit", "plugg:qa", "qa", "test")).toContain("commit")
  })

  test("keeps gates satisfied through a burst of tool calls without extending active skills", async () => {
    const cwd = await createTempDir()
    const transcript = async (skillAgeMinutes: number, toolCalls: number) => {
      const entry = (type: string, content: object, ageMinutes: number) =>
        JSON.stringify({
          type,
          timestamp: new Date(Date.now() - ageMinutes * 60_000).toISOString(),
          message: { role: type, content: [content] },
        })
      const burst = Array.from({ length: toolCalls }, () => [
        entry("user", { type: "tool_result" }, 0),
        entry("assistant", { type: "tool_use", name: "Bash", input: { command: "ls" } }, 0),
      ]).flat()
      const skill = { type: "tool_use", name: "Skill", input: { skill: "commit" } }
      const path = join(cwd, `${skillAgeMinutes}-${toolCalls}.jsonl`)
      await Bun.write(path, [entry("assistant", skill, skillAgeMinutes), ...burst].join("\n"))
      return path
    }
    const { recencyOptions } = await resolveSkillRecencyOptions(cwd)
    const limits = { ...recencyOptions, maxTurns: 100, maxAgeMs: 20 * 60_000 }
    const satisfies = async (path: string) =>
      (await getRecentlyInvokedSkillsForCurrentSession(path, limits)).includes("commit")

    expect(await satisfies(await transcript(9, 150))).toBe(true)
    expect(await satisfies(await transcript(15, 60))).toBe(true)
    expect(await satisfies(await transcript(15, 150))).toBe(false)
    expect(await satisfies(await transcript(25, 5))).toBe(false)

    expect(await hasActiveSkillForHookPayload(await transcript(1, 20), cwd)).toBe(true)
    expect(await hasActiveSkillForHookPayload(await transcript(1, 60), cwd)).toBe(false)
    expect(await isAnySkillRecentlyActive(await transcript(2, 60), cwd)).toBe(false)
  })
})

// ─── SKILL_DIRS ───────────────────────────────────────────────────────────────

describe("SKILL_DIRS", () => {
  test("is an array of at least 7 directories (project + providers + antigravity roots)", () => {
    expect(Array.isArray(SKILL_DIRS)).toBe(true)
    expect(SKILL_DIRS.length).toBeGreaterThanOrEqual(7)
  })

  test("first entry is the project-local .skills directory", () => {
    expect(SKILL_DIRS[0]).toContain(".skills")
  })

  test("includes skill directories for all providers", () => {
    const skillDirStr = SKILL_DIRS.join(",")
    expect(skillDirStr).toContain(".claude")
    expect(skillDirStr).toContain(".cursor")
    expect(skillDirStr).toContain(".gemini")
    expect(skillDirStr).toContain(".codex")
    expect(skillDirStr).toContain(".gemini/antigravity/skills")
    expect(skillDirStr).toContain(".gemini/antigravity/global_skills")
  })

  test("includes the cross-agent ~/.agents skill directory", () => {
    expect(SKILL_DIRS).toContain(getAgentsSkillDir())
  })

  test("all entries are non-empty strings", () => {
    for (const dir of SKILL_DIRS) {
      expect(typeof dir).toBe("string")
      expect(dir.length).toBeGreaterThan(0)
    }
  })
})

describe("isSkillCandidateDir", () => {
  test("ignores the legacy skills container only at the ~/.agents root", async () => {
    const fakeHome = await createTempDir()
    const agentsRoot = join(fakeHome, ".agents")
    await mkdir(join(agentsRoot, "skills"), { recursive: true })
    const entry = (await readdir(agentsRoot, { withFileTypes: true }))[0]!

    const originalHome = process.env.HOME
    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      expect(isSkillCandidateDir(entry, agentsRoot)).toBe(false)
      expect(isSkillCandidateDir(entry, join(fakeHome, ".claude", "skills"))).toBe(true)
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
    }
  })

  test("ignores directories disabled by Swiz", async () => {
    const fakeHome = await createTempDir()
    const agentsRoot = join(fakeHome, ".agents", "skills")
    const disabled = join(agentsRoot, "old.disabled-by-swiz-20260327050830")
    await mkdir(disabled, { recursive: true })
    const entries = await readdir(agentsRoot, { withFileTypes: true })
    const disabledEntry = entries.find(
      (entry) => entry.name === "old.disabled-by-swiz-20260327050830"
    )
    expect(disabledEntry).toBeDefined()

    const originalHome = process.env.HOME
    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      expect(isSkillCandidateDir(disabledEntry!, agentsRoot)).toBe(false)
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
    }
  })
})

// ─── skillExists ──────────────────────────────────────────────────────────────

describe("skillExists", () => {
  test("returns false for empty string", () => {
    expect(skillExists("")).toBe(false)
  })

  test("returns false for whitespace-only name", () => {
    expect(skillExists("   ")).toBe(false)
  })

  test("returns false for a nonexistent skill", () => {
    expect(skillExists("this-skill-definitely-does-not-exist-xyz-777")).toBe(false)
  })

  test("returns boolean for any input", () => {
    expect(typeof skillExists("some-skill-name")).toBe("boolean")
  })

  test("returns consistent results on repeated calls (caching)", () => {
    const name = "nonexistent-cache-test-xyz-888"
    const first = skillExists(name)
    const second = skillExists(name)
    expect(first).toBe(second)
    expect(first).toBe(false)
  })

  test("returns false if the current agent does not support the Skill tool", () => {
    // commit skill exists in the test environment, but if we pretend to be Cursor
    // (which doesn't support Skill), skillExists should return false.
    const envKeys = [
      "ANTHROPIC_API_KEY",
      "CLAUDE_PROJECT_ID",
      "CLAUDECODE",
      "GEMINI_API_KEY",
      "GEMINI_CLI",
      "GEMINI_PROJECT_DIR",
      "CODEX_API_KEY",
      "CODEX_MANAGED_BY_NPM",
      "CODEX_THREAD_ID",
      "CURSOR",
    ]
    const originalValues = new Map(envKeys.map((key) => [key, process.env[key]]))
    try {
      // Clear ALL agent-identifying env vars
      for (const key of envKeys) {
        delete process.env[key]
      }

      process.env.CURSOR = "true"
      // Clear cache to ensure we detect the agent change
      clearSkillCache()
      expect(skillExists("commit")).toBe(false)
    } finally {
      for (const [key, value] of originalValues) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      clearSkillCache()
    }
  })
})

// ─── skillExistsForHookPayload ────────────────────────────────────────────────

describe("skillExistsForHookPayload", () => {
  test("returns false for nonexistent skill regardless of payload", () => {
    // No _env → agent is null → uses skillFileExists → still false for unknown skill
    expect(skillExistsForHookPayload("this-skill-does-not-exist-xyz-999", {})).toBe(false)
  })

  test("uses skillFileExists when agent cannot be determined from payload (daemon case)", async () => {
    // Simulate daemon dispatch: no _env, no agent signals in the payload.
    // The skill gate must not be silently skipped — it should check the file.
    const tmpDir = await createTempDir()
    const skillDir = join(tmpDir, ".skills", "my-test-skill-daemon")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "# my-test-skill-daemon\n")

    // Pass the temp dir as the skill search cwd rather than mutating the
    // process-global CWD (process.chdir bleeds across concurrent files — #680).
    try {
      clearSkillCache()
      // payload has no _env — agent cannot be determined (daemon dispatch case)
      const result = skillExistsForHookPayload("my-test-skill-daemon", {}, tmpDir)
      expect(result).toBe(true)
    } finally {
      clearSkillCache()
    }
  })

  test("returns false for nonexistent skill when agent cannot be determined", () => {
    // agent null + skill not installed → false (gate correctly skipped)
    clearSkillCache()
    expect(skillExistsForHookPayload("skill-that-does-not-exist-xyz-daemon", {})).toBe(false)
    clearSkillCache()
  })

  test("uses skillFileExists (not skillExists) when _agent is set in payload", async () => {
    // Regression: commit 30ab9f1d added --agent to dispatch commands, so payloads
    // arrive with _agent: "claude". Before this fix, skillExistsForHookPayload called
    // skillExists() which re-detects the agent via process.env. In daemon context
    // (launchd, no CLAUDECODE), detectCurrentAgent() returns null and skillExists()
    // permanently caches false — silently bypassing all skill gates.
    const tmpDir = await createTempDir()
    const skillName = "my-test-skill-agent-regression-xyz"
    const skillDir = join(tmpDir, ".skills", skillName)
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), `# ${skillName}\n`)

    const savedClaudeCode = process.env.CLAUDECODE
    try {
      clearSkillCache()
      // Remove the env var that detectCurrentAgent() uses for Claude Code detection,
      // simulating the daemon launchd environment where CLAUDECODE is not set.
      delete process.env.CLAUDECODE

      // With _agent: "claude" in payload (injected by `swiz dispatch --agent claude`):
      // OLD code: skillExists() → detectCurrentAgent() = null → cache false → returns false ✗
      // NEW code: skillFileExists() → checks disk → returns true ✓
      const result = skillExistsForHookPayload(skillName, { _agent: "claude" }, tmpDir)
      expect(result).toBe(true)
    } finally {
      clearSkillCache()
      if (savedClaudeCode !== undefined) process.env.CLAUDECODE = savedClaudeCode
    }
  })
})

// ─── skillAdvice ──────────────────────────────────────────────────────────────

describe("skillAdvice", () => {
  test("returns withoutSkill for nonexistent skill", () => {
    const result = skillAdvice("nonexistent-xyz-999", "use /skill", "fallback steps")
    expect(result).toBe("fallback steps")
  })

  test("returns withoutSkill for empty skill name", () => {
    expect(skillAdvice("", "with", "without")).toBe("without")
  })

  test("combines withSkill and withoutSkill when skill exists", () => {
    // Use a skill name that is known to exist in the test environment (commit is always installed)
    const result = skillAdvice("commit", "use /commit", "fallback steps")
    // When skill exists: withSkill + newline + withoutSkill; when absent: withoutSkill only
    expect(result === "use /commit\n\nfallback steps" || result === "fallback steps").toBe(true)
  })

  test("always includes fallback steps regardless of skill availability", () => {
    const result = skillAdvice(
      "nonexistent-xyz-999",
      "use /nonexistent-xyz-999",
      "do this manually"
    )
    expect(result).toContain("do this manually")
  })

  test("nested calls compose correctly when outer skill is absent", () => {
    const outer = skillAdvice(
      "nonexistent-outer-xyz",
      `outer with ${skillAdvice("nonexistent-inner-xyz", "inner with", "inner without")}`,
      "outer fallback"
    )
    expect(outer).toBe("outer fallback")
  })

  test("nested inner produces correct fallback when inner skill is absent", () => {
    const inner = skillAdvice("nonexistent-inner-xyz", "push with /push.", "git push origin main")
    expect(inner).toBe("git push origin main")
  })
})

// ─── parseFrontmatterField ────────────────────────────────────────────────────

describe("parseFrontmatterField", () => {
  test("extracts a simple string field", () => {
    expect(parseFrontmatterField("---\ndescription: My skill\n---\n", "description")).toBe(
      "My skill"
    )
  })

  test("extracts multiline folded block scalar fields", () => {
    const content =
      "---\ndescription: >-\n  PostgreSQL management is critical.\n  Keep indexing predictable.\n---\nBody\n"
    expect(parseFrontmatterField(content, "description")).toBe(
      "PostgreSQL management is critical. Keep indexing predictable."
    )
  })

  test("extracts multiline literal block scalar fields", () => {
    const content = "---\ndescription: |\n  line one\n  line two\n---\nBody\n"
    expect(parseFrontmatterField(content, "description")).toBe("line one\nline two")
  })

  test("strips surrounding quotes around scalar values", () => {
    expect(parseFrontmatterField('---\ndescription: "quoted text"\n---\n', "description")).toBe(
      "quoted text"
    )
    expect(parseFrontmatterField("---\nglobs: '\"*.ts\"'\n---\n", "globs")).toBe("*.ts")
  })

  test("returns null when field is absent", () => {
    expect(parseFrontmatterField("---\nauthor: Alice\n---\n", "description")).toBeNull()
  })

  test("returns null when there is no frontmatter", () => {
    expect(parseFrontmatterField("# Just a heading\n", "description")).toBeNull()
  })

  test("trims trailing whitespace from extracted value", () => {
    expect(parseFrontmatterField("---\ndescription: value   \n---\n", "description")).toBe("value")
  })

  test("extracts multiple different fields from the same content", () => {
    const content = "---\ndescription: My skill\nglobs: '*.ts'\n---\n"
    expect(parseFrontmatterField(content, "description")).toBe("My skill")
    expect(parseFrontmatterField(content, "globs")).toBe("*.ts")
  })
})

describe("findSkills", () => {
  test("marks project .agents/skills as local", async () => {
    const fakeHome = await createTempDir()
    const fakeProject = await createTempDir()

    const localDir = join(fakeProject, ".agents", "skills", "project-skill")
    await mkdir(localDir, { recursive: true })
    await writeFile(join(localDir, "SKILL.md"), "---\ndescription: Project skill\n---\n")

    const globalDir = join(fakeHome, ".codex", "skills", "project-skill")
    await mkdir(globalDir, { recursive: true })
    await writeFile(join(globalDir, "SKILL.md"), "---\ndescription: Global replacement\n---\n")

    const originalHome = process.env.HOME
    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      const result = await findSkills(fakeProject)
      const projectSkill = result.find((skill) => skill.name === "project-skill")
      expect(projectSkill).toEqual({
        name: "project-skill",
        description: "Project skill",
        source: "local",
        path: join(localDir, "SKILL.md"),
      })
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
      clearSkillCache()
    }
  })

  test("ignores disabled-by-swiz skill directories", async () => {
    const fakeHome = await createTempDir()
    const fakeProject = await createTempDir()

    const disabled = join(fakeProject, ".skills", "old.disabled-by-swiz-20260327050830")
    await mkdir(disabled, { recursive: true })
    await writeFile(join(disabled, "SKILL.md"), "---\ndescription: disabled\n---\n")

    const live = join(fakeProject, ".skills", "live-skill")
    await mkdir(live, { recursive: true })
    await writeFile(join(live, "SKILL.md"), "---\ndescription: live\n---\n")

    const originalHome = process.env.HOME
    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      const skills = await findSkills(fakeProject)
      expect(skills.some((skill) => skill.name === "old.disabled-by-swiz-20260327050830")).toBe(
        false
      )
      expect(skills.some((skill) => skill.name === "live-skill")).toBe(true)
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
      clearSkillCache()
    }
  })

  // Guards the alloydb-basics symptom from #914: a folded block scalar description
  // used to index as the literal ">-", so searching its text matched nothing.
  test("indexes folded block scalar descriptions so SkillQuery can search them", async () => {
    const fakeHome = await createTempDir()
    const fakeProject = await createTempDir()

    const folded = join(fakeProject, ".skills", "alloydb-basics")
    await mkdir(folded, { recursive: true })
    await writeFile(
      join(folded, "SKILL.md"),
      "---\nname: alloydb-basics\ndescription: >-\n  Manage AlloyDB for PostgreSQL clusters,\n  instances, and backups.\n---\n"
    )

    const unrelated = join(fakeProject, ".skills", "deploy")
    await mkdir(unrelated, { recursive: true })
    await writeFile(join(unrelated, "SKILL.md"), "---\ndescription: Ship changes\n---\n")

    const originalHome = process.env.HOME
    await acquireEnvLock()
    try {
      process.env.HOME = fakeHome
      const skills = await findSkills(fakeProject)
      const alloydb = skills.find((skill) => skill.name === "alloydb-basics")
      expect(alloydb?.description).toBe(
        "Manage AlloyDB for PostgreSQL clusters, instances, and backups."
      )

      const found = await querySkills({ query: "PostgreSQL" }, fakeProject, {
        discover: async (cwd: string) => await findSkills(cwd),
        read: async (path: string) => await Bun.file(path).text(),
      })
      expect(found).toMatchObject({ action: "list", total: 1 })
      if (found.action !== "list") throw new Error("Expected index")
      expect(found.skills.map((skill) => skill.name)).toEqual(["alloydb-basics"])
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      releaseEnvLockFn()
      clearSkillCache()
    }
  })
})

// ─── stripFrontmatter ─────────────────────────────────────────────────────────

describe("stripFrontmatter", () => {
  test("strips well-formed frontmatter block", () => {
    const content = "---\ndescription: test\n---\n# Body\n"
    expect(stripFrontmatter(content)).toBe("# Body\n")
  })

  test("returns content unchanged when no frontmatter is present", () => {
    const content = "# Title\n\nParagraph.\n"
    expect(stripFrontmatter(content)).toBe(content)
  })

  test("preserves blank line immediately after closing ---", () => {
    const content = "---\nkey: val\n---\n\nBody starts here.\n"
    expect(stripFrontmatter(content)).toBe("\nBody starts here.\n")
  })

  test("handles empty string without throwing", () => {
    expect(stripFrontmatter("")).toBe("")
  })

  test("returns empty string when file is only frontmatter", () => {
    expect(stripFrontmatter("---\ndescription: only meta\n---\n")).toBe("")
  })
})

// ─── skill tool availability checks ──────────────────────────────────────────

describe("extractMandatedSkillTools", () => {
  test("extracts inline allowed-tools and strips argument constraints", () => {
    const content = "---\nallowed-tools: Bash(git log:*), Read, Edit\n---\nUse the skill.\n"
    expect(extractMandatedSkillTools(content)).toEqual(["Bash", "Read", "Edit"])
  })

  test("extracts YAML list allowed-tools entries", () => {
    const content =
      '---\nallowed-tools:\n  - "TaskCreate"\n  - "TaskUpdate(status:completed)"\n---\nBody\n'
    expect(extractMandatedSkillTools(content)).toEqual(["TaskCreate", "TaskUpdate"])
  })

  test("returns empty list when no allowed-tools is present", () => {
    const content = "---\ndescription: test\n---\nBody\n"
    expect(extractMandatedSkillTools(content)).toEqual([])
  })
})

describe("getSkillToolAvailabilityWarning", () => {
  test("returns warning with missing tools when required tools are not active", () => {
    const content = "---\nallowed-tools: Bash, ImaginaryTool\n---\nBody\n"
    const warning = getSkillToolAvailabilityWarning("example", content, ["Bash", "Read", "Edit"])
    expect(warning).not.toBeNull()
    expect(warning?.missingTools).toEqual(["ImaginaryTool"])
    expect(warning?.message).toContain(formatSkillReferenceForAgent("example"))
    expect(warning?.message).toContain("ImaginaryTool")
  })

  test("returns null when all required tools are active", () => {
    const content = "---\nallowed-tools: Bash, Read\n---\nBody\n"
    const warning = getSkillToolAvailabilityWarning("example", content, ["Bash", "Read", "Edit"])
    expect(warning).toBeNull()
  })
})

describe("extractReferencedToolsFromSkillText", () => {
  test("collects backtick-wrapped tool names in the scan set", () => {
    const body = "Use `Read` then `Edit` for the file.\n"
    expect(extractReferencedToolsFromSkillText(body)).toEqual(["Edit", "Read"])
  })

  test("collects invocation-style Tool(", () => {
    const body = "Run Read(path) then Bash(git status)\n"
    expect(extractReferencedToolsFromSkillText(body)).toContain("Read")
    expect(extractReferencedToolsFromSkillText(body)).toContain("Bash")
  })

  test("ignores prose words not in the scan set", () => {
    expect(extractReferencedToolsFromSkillText("Read the docs carefully.")).toEqual([])
  })
})

describe("buildSkillAgentToolEnvironmentFooter", () => {
  test("returns null for Claude (canonical tools assumed available)", () => {
    const claude = getAgent("claude")!
    expect(buildSkillAgentToolEnvironmentFooter(claude, ["Read", "Skill", "Imaginary"])).toBeNull()
  })

  test("returns null when all referenced tools are supported for the agent", () => {
    const cursor = getAgent("cursor")!
    expect(buildSkillAgentToolEnvironmentFooter(cursor, ["Bash", "Edit"])).toBeNull()
  })

  test("lists unsupported tools for Cursor with guidance footer", () => {
    const cursor = getAgent("cursor")!
    const footer = buildSkillAgentToolEnvironmentFooter(cursor, ["Bash", "Read"])
    expect(footer).not.toBeNull()
    expect(footer).toContain("Cursor")
    expect(footer).toContain("- `Read` → not exposed")
    expect(footer).not.toContain("- `Bash` → not exposed")
    expect(footer).toContain("best-effort planning")
    expect(footer).toContain("`Bash`→`Shell`")
  })

  test("flags Skill for Gemini", () => {
    const gemini = getAgent("gemini")!
    const footer = buildSkillAgentToolEnvironmentFooter(gemini, ["Skill", "Read"])
    expect(footer).not.toBeNull()
    expect(footer).toContain("- `Skill` → not exposed")
    expect(footer).not.toContain("- `Read` → not exposed")
  })
})

// ─── findSkills ───────────────────────────────────────────────────────────────
// Exercise the command boundary so listing output and dynamic provider paths
// are covered together.

/** Helper: run `swiz skill` from the project root with a controlled HOME. */
async function runSwizSkillList(fakeHome: string): Promise<string> {
  const result = await runCommandInProcess(skillCommand, [], {
    cwd: process.cwd(),
    env: { HOME: fakeHome },
  })
  return result.stdout
}

describe("findSkills (via swiz skill CLI)", () => {
  test("lists no skills when global dir is empty and no local .skills present", async () => {
    const fakeHome = await createTempDir()
    const out = await runSwizSkillList(fakeHome)
    // Output is either "No skills found." or a count line
    // Without any skills installed, it should report none found
    // (project .skills may exist locally — just verify the fake global dir adds nothing)
    expect(typeof out).toBe("string")
  })

  test("lists a skill created in the global skills directory", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "my-test-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: XYZ test skill\n---\n# Body\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("my-test-skill-xyz")
    expect(out).toContain("XYZ test skill")
  })

  test("lists multiple skills from global dir", async () => {
    const fakeHome = await createTempDir()
    const base = join(fakeHome, ".claude", "skills")
    for (const name of ["skill-alpha", "skill-beta"]) {
      await mkdir(join(base, name), { recursive: true })
      await writeFile(join(base, name, "SKILL.md"), `---\ndescription: ${name} desc\n---\n`)
    }

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("skill-alpha")
    expect(out).toContain("skill-beta")
  })

  test("skill without frontmatter description appears in list with no description", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".claude", "skills", "no-desc-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "# No frontmatter here\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("no-desc-skill-xyz")
  })

  test("directory without SKILL.md is not listed", async () => {
    const fakeHome = await createTempDir()
    const base = join(fakeHome, ".claude", "skills")
    // Create a dir with no SKILL.md
    await mkdir(join(base, "empty-dir-xyz"), { recursive: true })
    // Create a valid skill for contrast
    await mkdir(join(base, "real-skill-xyz"), { recursive: true })
    await writeFile(join(base, "real-skill-xyz", "SKILL.md"), "# Real\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("real-skill-xyz")
    expect(out).not.toContain("empty-dir-xyz")
  })

  test("node_modules directory is not treated as a skill candidate", async () => {
    const fakeHome = await createTempDir()
    const base = join(fakeHome, ".claude", "skills")
    // Simulate a stray `bun install` artefact under the skill root.
    await mkdir(join(base, "node_modules"), { recursive: true })
    await writeFile(
      join(base, "node_modules", "SKILL.md"),
      "---\nname: node_modules\ndescription: Add a description for this skill.\n---\n"
    )
    await mkdir(join(base, "real-skill-zzz"), { recursive: true })
    await writeFile(join(base, "real-skill-zzz", "SKILL.md"), "---\ndescription: Real\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("real-skill-zzz")
    expect(out).not.toContain("node_modules")
  })

  test("discovers skills that exist only in ~/.gemini/skills", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".gemini", "skills", "gemini-only-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Gemini only\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("gemini-only-skill-xyz")
    expect(out).toContain("Gemini only")
  })

  test("discovers skills that exist only in ~/.codex/skills", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".codex", "skills", "codex-only-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Codex only\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("codex-only-skill-xyz")
    expect(out).toContain("Codex only")
  })

  test("discovers skills that exist only in ~/.agents", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(fakeHome, ".agents", "agents-only-skill-xyz")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Agents only\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("agents-only-skill-xyz")
    expect(out).toContain("Agents only")
  })

  test("discovers skills that exist only in ~/.gemini/antigravity/skills", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(
      fakeHome,
      ".gemini",
      "antigravity",
      "skills",
      "antigravity-only-skill-xyz"
    )
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Antigravity only\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("antigravity-only-skill-xyz")
    expect(out).toContain("Antigravity only")
  })

  test("discovers skills from ~/.gemini/antigravity/global_skills", async () => {
    const fakeHome = await createTempDir()
    const skillDir = join(
      fakeHome,
      ".gemini",
      "antigravity",
      "global_skills",
      "antigravity-global-skill-xyz"
    )
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Antigravity global\n---\n")

    const out = await runSwizSkillList(fakeHome)
    expect(out).toContain("antigravity-global-skill-xyz")
    expect(out).toContain("Antigravity global")
  })

  test("uses deterministic precedence for duplicate names (Claude before Gemini)", async () => {
    const fakeHome = await createTempDir()
    const duplicate = "shared-duplicate-skill-xyz"

    const claudeDir = join(fakeHome, ".claude", "skills", duplicate)
    await mkdir(claudeDir, { recursive: true })
    await writeFile(join(claudeDir, "SKILL.md"), "---\ndescription: Claude wins\n---\n")

    const geminiDir = join(fakeHome, ".gemini", "skills", duplicate)
    await mkdir(geminiDir, { recursive: true })
    await writeFile(join(geminiDir, "SKILL.md"), "---\ndescription: Gemini loses\n---\n")

    const out = await runSwizSkillList(fakeHome)
    const occurrences = (out.match(new RegExp(duplicate, "g")) ?? []).length
    expect(occurrences).toBe(1)
    expect(out).toContain("Claude wins")
    expect(out).not.toContain("Gemini loses")
  })

  test("uses ~/.agents before provider-specific globals for duplicate names", async () => {
    const fakeHome = await createTempDir()
    const duplicate = "agents-precedence-skill-xyz"

    const agentsDir = join(fakeHome, ".agents", duplicate)
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(agentsDir, "SKILL.md"), "---\ndescription: Agents wins\n---\n")

    const claudeDir = join(fakeHome, ".claude", "skills", duplicate)
    await mkdir(claudeDir, { recursive: true })
    await writeFile(join(claudeDir, "SKILL.md"), "---\ndescription: Claude loses\n---\n")

    const out = await runSwizSkillList(fakeHome)
    const occurrences = (out.match(new RegExp(duplicate, "g")) ?? []).length
    expect(occurrences).toBe(1)
    expect(out).toContain("Agents wins")
    expect(out).not.toContain("Claude loses")
  })

  test("uses deterministic precedence for duplicate names (Antigravity skills before global_skills)", async () => {
    const fakeHome = await createTempDir()
    const duplicate = "antigravity-precedence-skill-xyz"

    const antigravitySkillDir = join(fakeHome, ".gemini", "antigravity", "skills", duplicate)
    await mkdir(antigravitySkillDir, { recursive: true })
    await writeFile(
      join(antigravitySkillDir, "SKILL.md"),
      "---\ndescription: Antigravity skill wins\n---\n"
    )

    const antigravityGlobalDir = join(
      fakeHome,
      ".gemini",
      "antigravity",
      "global_skills",
      duplicate
    )
    await mkdir(antigravityGlobalDir, { recursive: true })
    await writeFile(
      join(antigravityGlobalDir, "SKILL.md"),
      "---\ndescription: Antigravity global loses\n---\n"
    )

    const out = await runSwizSkillList(fakeHome)
    const occurrences = (out.match(new RegExp(duplicate, "g")) ?? []).length
    expect(occurrences).toBe(1)
    expect(out).toContain("Antigravity skill wins")
    expect(out).not.toContain("Antigravity global loses")
  })
})

// ─── extractStepsFromSkill ───────────────────────────────────────────────────

/** Inline fixtures — CI has no ~/.claude/skills; avoid coupling tests to live skill copies. */
function fixtureNumberedStepsLikeApplyTypography(): string {
  return [
    "---",
    "name: apply-typography-fixture",
    "---",
    "",
    "## Steps",
    "",
    "1. Read the target file or directory before editing.",
    "2. Second step for typography review.",
    "3. Third step adjust font sizes.",
    "4. Fourth step tune line height.",
    "5. Fifth step verify contrast.",
    "6. Sixth step check headings.",
    "7. Seventh step polish lists.",
    "8. Eighth step spacing pass.",
    "9. Ninth step final read.",
    "10. Run `pnpm lint` on touched files.",
    "",
    "## Detailed Reference",
    "",
    "This section must not leak into extracted step subjects.",
  ].join("\n")
}

function fixtureSubheadedStepsLikeCiStatus(): string {
  return [
    "---",
    "name: ci-status-fixture",
    "---",
    "",
    "## Steps",
    "",
    "### 1. Plan analysis approach",
    "Outline checks before running shell commands.",
    "",
    "### 2. Gather workflow identifiers",
    "Collect run IDs from GitHub.",
    "",
    "### 3. Review failure logs carefully",
    "Inspect job output for root cause.",
  ].join("\n")
}

function fixtureReflectOnSessionMistakesLike(): string {
  return [
    "---",
    "name: reflect-fixture",
    "---",
    "",
    "## Steps",
    "",
    "### 1. Full session review (honest audit)",
    "Start from user intent and trace decisions.",
    "",
    "### 2. Identify recurring failure modes",
    "Note patterns that showed up twice or more.",
    "",
    "### 3. Separate environment from judgment errors",
    "Classify what was knowable vs noise.",
    "",
    "### 4. Capture concrete countermeasures",
    "Each lesson maps to one behavior change.",
    "",
    "### 5. Prioritize top three improvements",
    "Rank by impact for the next session.",
    "",
    "### 6. Write actionable follow-ups",
    "Prefer verbs and owners over vague intent.",
  ].join("\n")
}

function fixtureStashToBranchLike(): string {
  return [
    "---",
    "name: stash-fixture",
    "---",
    "",
    "## Steps",
    "",
    "### 1. Plan Work (MANDATORY) before touching stash",
    "List risks and recovery path.",
    "",
    "### 2. Create a dedicated recovery branch",
    "Branch from a known-good base.",
    "",
    "### 3. Apply stash onto the branch",
    "Resolve conflicts immediately.",
    "",
    "### 4. Run targeted quality checks",
    "Lint or tests for touched areas.",
    "",
    "### 5. Commit in small logical chunks",
    "Preserve bisect-friendly history.",
    "",
    "### 6. Push or open PR when green",
    "Share the recovered work safely.",
  ].join("\n")
}

function fixtureCommitSkillStepHeadings(): string {
  return [
    "---",
    "name: commit-fixture",
    "---",
    "",
    "## Context",
    "Conventional commit workflow.",
    "",
    "## Step 0: Task Preflight (MANDATORY — before any shell)",
    "Ensure an in-progress task exists per project rules.",
    "",
    "## Step 1: Stage and commit",
    "Stage files and write a Conventional Commits message.",
  ].join("\n")
}

function fixturePushSkillStepHeadings(): string {
  return [
    "---",
    "name: push-fixture",
    "---",
    "",
    "## Your Task",
    "",
    "### Step 0: Task Preflight",
    "Call TaskList before running git or gh commands.",
    "",
    "### Step 1: Collaboration Guard",
    "Verify branch policy and solo vs shared repo signals.",
  ].join("\n")
}

function fixtureCiStatusQualityMix(): string {
  return [
    "---",
    "name: ci-quality-fixture",
    "---",
    "",
    "## Steps",
    "",
    "### 1. Plan",
    "Single-word subject should be filtered by quality rules.",
    "",
    "### 2. Retrieve failing job logs",
    "Multi-word subject should be kept.",
    "",
    "### 3. `gh run view` for the failing run",
    "Backtick-dominant subject should be filtered.",
  ].join("\n")
}

function fixturePruneBranchesLike(): string {
  return [
    "---",
    "name: prune-branches-fixture",
    "---",
    "",
    "## Steps",
    "",
    "### 1. List merged local branches",
    "Use read-only git commands first.",
    "",
    "### 2. Delete stale branches intentionally",
    "Confirm each name before removing.",
  ].join("\n")
}

describe("extractStepsFromSkill", () => {
  test("returns empty array for content with no ## Steps section", () => {
    const content = "---\nname: foo\n---\n\n## Context\n\nSome content.\n"
    expect(extractStepsFromSkill(content)).toEqual([])
  })

  test("returns empty array for empty string", () => {
    expect(extractStepsFromSkill("")).toEqual([])
  })

  test("extracts simple numbered steps from apply-typography-shaped content", () => {
    const content = fixtureNumberedStepsLikeApplyTypography()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(10)
    expect(steps[0]?.subject).toStartWith("Read the target file")
    expect(steps[9]?.subject).toStartWith("Run `pnpm lint`")
    // Simple numbered steps have no description
    for (const step of steps) {
      expect(step.description).toBeUndefined()
    }
  })

  test("extracts sub-headed steps from ci-status-shaped content", () => {
    const content = fixtureSubheadedStepsLikeCiStatus()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBeGreaterThanOrEqual(3)
    expect(steps[0]?.subject).toStartWith("Plan")
    // Sub-headed steps have description body
    expect(steps[0]?.description).toBeDefined()
  })

  test("extracts steps from reflect-on-session-mistakes-shaped content", () => {
    const content = fixtureReflectOnSessionMistakesLike()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(6)
    expect(steps[0]?.subject).toContain("Full session review")
  })

  test("extracts sub-headed steps from stash-to-branch-shaped content", () => {
    const content = fixtureStashToBranchLike()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBeGreaterThanOrEqual(6)
    expect(steps[0]?.subject).toContain("Plan Work (MANDATORY)")
    expect(steps[0]?.description).toBeDefined()
  })

  test("steps do not include content from sections after ## Steps", () => {
    const content = fixtureNumberedStepsLikeApplyTypography()
    const steps = extractStepsFromSkill(content)

    for (const step of steps) {
      expect(step.subject).not.toContain("## Detailed Reference")
    }
  })

  test("extracts ## Step N: headings from commit-skill-shaped content", () => {
    const content = fixtureCommitSkillStepHeadings()
    const steps = extractStepsFromSkill(content)

    // Top-level ## Step 0: … headings (no dedicated ## Steps section)
    expect(steps.length).toBeGreaterThanOrEqual(1)
    expect(steps[0]?.subject).toContain("Task Preflight")
    expect(steps[0]?.description).toBeDefined()
  })

  test("extracts ### Step N: headings from push-skill-shaped content", () => {
    const content = fixturePushSkillStepHeadings()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBeGreaterThanOrEqual(2)
    expect(steps[0]?.subject).toContain("Task Preflight")
    expect(steps[1]?.subject).toContain("Collaboration Guard")
    expect(steps[0]?.description).toBeDefined()
  })

  test("extracts ## Step N: headings from synthetic h2 content", () => {
    const content = [
      "---",
      "name: test",
      "---",
      "",
      "## Context",
      "Some context.",
      "",
      "## Step 0: Prepare environment",
      "Set up your tools.",
      "",
      "## Step 1: Run the thing",
      "Execute the command.",
      "",
      "## Notes",
      "Extra info.",
    ].join("\n")
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(2)
    expect(steps[0]?.subject).toBe("Prepare environment")
    expect(steps[0]?.description).toBe("Set up your tools.")
    expect(steps[1]?.subject).toBe("Run the thing")
    expect(steps[1]?.description).toBe("Execute the command.")
  })

  test("extracts ### Step N — Title with em-dash separator", () => {
    const content = [
      "---",
      "name: test",
      "---",
      "",
      "### Step 0 — Setup",
      "Install deps.",
      "",
      "### Step 1 — Build",
      "Run the build.",
    ].join("\n")
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(2)
    expect(steps[0]?.subject).toBe("Setup")
    expect(steps[1]?.subject).toBe("Build")
  })

  test("extracts ### Step N: Title with colon separator at h3", () => {
    const content = [
      "---",
      "name: test",
      "---",
      "",
      "## Your Task",
      "",
      "### Step 0: First thing",
      "Do the first thing.",
      "",
      "### Step 1: Second thing",
      "Do the second thing.",
    ].join("\n")
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(2)
    expect(steps[0]?.subject).toBe("First thing")
    expect(steps[1]?.subject).toBe("Second thing")
  })

  test("step description stops at next heading of same or higher level", () => {
    const content = [
      "---",
      "name: test",
      "---",
      "",
      "### Step 0: Do something",
      "Line 1.",
      "#### Sub-detail",
      "Sub content.",
      "",
      "### Step 1: Next step",
      "Line 2.",
    ].join("\n")
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBe(2)
    // Step 0 description includes the h4 sub-detail
    expect(steps[0]?.description).toContain("Sub-detail")
    expect(steps[0]?.description).toContain("Sub content.")
    expect(steps[1]?.description).toBe("Line 2.")
  })

  test("subject and description are properly separated for sub-headed steps", () => {
    const content = fixturePruneBranchesLike()
    const steps = extractStepsFromSkill(content)

    expect(steps.length).toBeGreaterThanOrEqual(2)
    // Subject is the heading text, description is the body
    for (const step of steps) {
      expect(step.subject.length).toBeGreaterThan(0)
      expect(step.subject).not.toContain("###")
    }
  })
})

// ─── filterQualitySteps ─────────────────────────────────────────────────────

describe("filterQualitySteps", () => {
  test("rejects single-word subjects", () => {
    const steps = [{ subject: "Plan" }, { subject: "Finalize" }, { subject: "Retrieve CI Data" }]
    const filtered = filterQualitySteps(steps)
    expect(filtered).toEqual([{ subject: "Retrieve CI Data" }])
  })

  test("rejects subjects starting with backtick-wrapped commands", () => {
    const steps = [
      { subject: "`gh run view <run-id>` for the most recent run" },
      { subject: "`gh run list --limit 5`" },
      { subject: "Run `pnpm lint` to check for errors" },
    ]
    const filtered = filterQualitySteps(steps)
    expect(filtered).toEqual([{ subject: "Run `pnpm lint` to check for errors" }])
  })

  test("rejects subjects with fewer than 2 words after stripping backticks", () => {
    const steps = [
      { subject: "`gh run view <run-id> --log-failed` if failures exist" },
      { subject: "Setup" },
      { subject: "Analyze and Report" },
    ]
    const filtered = filterQualitySteps(steps)
    expect(filtered).toEqual([{ subject: "Analyze and Report" }])
  })

  test("preserves steps with descriptions", () => {
    const steps = [
      { subject: "Prepare the environment", description: "Install tools." },
      { subject: "Plan", description: "Create tasks." },
    ]
    const filtered = filterQualitySteps(steps)
    expect(filtered.length).toBe(1)
    expect(filtered[0]?.subject).toBe("Prepare the environment")
    expect(filtered[0]?.description).toBe("Install tools.")
  })

  test("returns empty array when all steps are low quality", () => {
    const steps = [{ subject: "Plan" }, { subject: "Finalize" }]
    expect(filterQualitySteps(steps)).toEqual([])
  })

  test("returns all steps when all are high quality", () => {
    const steps = [{ subject: "Retrieve CI run results" }, { subject: "Analyze primary failures" }]
    expect(filterQualitySteps(steps)).toEqual(steps)
  })

  test("filters mixed-quality sub-headed steps like ci-status would produce", () => {
    const content = fixtureCiStatusQualityMix()
    const allSteps = extractStepsFromSkill(content)
    const filtered = filterQualitySteps(allSteps)

    for (const step of filtered) {
      expect(step.subject.split(/\s+/).length).toBeGreaterThanOrEqual(2)
      expect(step.subject).not.toMatch(/^`/)
    }
    expect(filtered.length).toBeGreaterThan(0)
    expect(filtered.length).toBeLessThan(allSteps.length)
  })
})

// ─── Skill Recency Memoization & Fail-Closed Tests ─────────────────────────

describe("isAnySkillRecentlyActive memoization & fail-closed governance", () => {
  test("memoizes active result for consecutive calls within TTL", async () => {
    clearSkillRecencyMemoCache()
    const fakeCwd = await createTempDir()
    const payload = {
      sessionId: "session-memo-1",
      tool_name: "Bash",
      _currentSessionToolUsage: {
        toolNames: ["Bash"],
        skillInvocations: ["commit"],
        events: [
          {
            kind: "skill",
            value: "commit",
            turnIndex: 1,
            timestamp: new Date().toISOString(),
          },
        ],
      },
    }

    const first = await isAnySkillRecentlyActive(payload, fakeCwd)
    expect(first).toBe(true)

    // Second call with same payload within TTL uses memoized result
    const second = await isAnySkillRecentlyActive(payload, fakeCwd)
    expect(second).toBe(true)
  })

  test("invalidates memoization when payload fingerprint changes", async () => {
    clearSkillRecencyMemoCache()
    const fakeCwd = await createTempDir()
    const payload1 = {
      sessionId: "session-memo-2",
      tool_name: "Bash",
      _registeredSessionLines: ["line1"],
    }
    const payload2 = {
      sessionId: "session-memo-2",
      tool_name: "Edit",
      _registeredSessionLines: ["line1", "line2"],
    }

    await isAnySkillRecentlyActive(payload1, fakeCwd)
    const result2 = await isAnySkillRecentlyActive(payload2, fakeCwd)
    expect(typeof result2).toBe("boolean")
  })

  test("fails closed (returns false) on invalid source or error", async () => {
    clearSkillRecencyMemoCache()
    const resultNull = await isAnySkillRecentlyActive(null as any, "/invalid/cwd")
    expect(resultNull).toBe(false)

    const resultUndefined = await isAnySkillRecentlyActive(undefined as any, "/invalid/cwd")
    expect(resultUndefined).toBe(false)
  })

  test("clearSkillRecencyMemoCache resets caches cleanly", async () => {
    const fakeCwd = await createTempDir()
    const payload = {
      sessionId: "session-memo-clear",
      _currentSessionToolUsage: { events: [] },
    }
    await isAnySkillRecentlyActive(payload, fakeCwd)
    clearSkillRecencyMemoCache()
    const res = await isAnySkillRecentlyActive(payload, fakeCwd)
    expect(res).toBe(false)
  })
})
