import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearSkillCache } from "../src/skill-utils.ts"
import { skillRequirementCooldownPath } from "../src/temp-paths.ts"
import { runHookInProcess } from "../src/utils/test-utils.ts"

const HOOK = "hooks/pretooluse-skill-invocation-gate.ts"

describe("pretooluse-skill-invocation-gate", () => {
  const agentEnvKeys = [
    "CLAUDECODE",
    "CURSOR_TRACE_ID",
    "CURSOR_SANDBOX_ENV_RESTORE",
    "GEMINI_CLI",
    "GEMINI_PROJECT_DIR",
    "CODEX_MANAGED_BY_NPM",
    "CODEX_THREAD_ID",
    "HOME",
  ] as const
  const originalEnv = new Map(agentEnvKeys.map((key) => [key, process.env[key]]))

  function restoreAgentEnv(): void {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  beforeEach(() => {
    clearSkillCache()
    restoreAgentEnv()

    // Ensure env is clean for accurate agent detection
    for (const key of agentEnvKeys) delete process.env[key]
  })

  afterEach(() => {
    // Restore env
    restoreAgentEnv()
    clearSkillCache()
  })

  function assistantLine(content: unknown[], timestampMs = Date.now() - 1000): string {
    return JSON.stringify({
      timestamp: new Date(timestampMs).toISOString(),
      type: "assistant",
      message: { content },
    })
  }

  function summaryFromLines(sessionLines: string[]): Record<string, unknown> {
    return {
      toolNames: [],
      toolCallCount: 0,
      bashCommands: [],
      skillInvocations: [],
      hasGitPush: false,
      sessionLines,
      sessionDurationMs: 0,
      successfulTestRuns: 0,
      lastVerificationTime: null,
      sessionScope: "trivial",
    }
  }

  async function runGit(dir: string, args: string[]): Promise<void> {
    const proc = Bun.spawn(["git", ...args], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    await proc.exited
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`)
  }

  async function runGateSubprocess(
    skillName: string,
    payload: object,
    setupProject?: (projectDir: string) => Promise<void> | void
  ): Promise<Record<string, any>> {
    const projectDir = await mkdtemp(join(tmpdir(), "gate-subprocess-"))
    try {
      const skillDir = join(projectDir, ".skills", skillName)
      await mkdir(skillDir, { recursive: true })
      await writeFile(join(skillDir, "SKILL.md"), `# ${skillName}\n`)
      await setupProject?.(projectDir)

      const env: Record<string, string | undefined> = { CLAUDECODE: "1" }
      for (const key of agentEnvKeys) {
        if (key !== "CLAUDECODE") env[key] = undefined
      }
      env.HOME = projectDir
      const result = await runHookInProcess(HOOK, payload as Record<string, any>, {
        cwd: projectDir,
        env,
      })
      return result.json ?? {}
    } finally {
      await rm(projectDir, { recursive: true, force: true })
    }
  }

  async function runPrOpenGateSubprocess(sessionLines: string[]): Promise<Record<string, any>> {
    return await runGateSubprocess("pr-open", {
      tool_name: "Bash",
      tool_input: { command: "gh pr create --title 'test' --body 'body'" },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
    })
  }

  it("blocks git commit when commit skill is installed and no prior skill invocation", async () => {
    let expectedPath = ""
    const result = await runGateSubprocess(
      "commit",
      {
        tool_name: "Bash",
        tool_input: { command: "git commit -m 'test'" },
        transcript_path: "fake-transcript.json",
        _transcriptSummary: summaryFromLines([]),
      },
      (projectDir) => {
        expectedPath = join(projectDir, ".skills", "commit", "SKILL.md")
      }
    )

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain("BLOCKED")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(expectedPath)
  })

  it("prefers the Claude SKILL.md path when duplicate skill files exist", async () => {
    let claudePath = ""
    let codexPath = ""
    const result = await runGateSubprocess(
      "commit",
      {
        tool_name: "Bash",
        tool_input: { command: "git commit -m 'test'" },
        transcript_path: "fake-transcript.json",
        _transcriptSummary: summaryFromLines([]),
      },
      async (projectDir) => {
        claudePath = join(projectDir, ".claude", "skills", "commit", "SKILL.md")
        codexPath = join(projectDir, ".codex", "skills", "commit", "SKILL.md")
        await mkdir(join(projectDir, ".claude", "skills", "commit"), { recursive: true })
        await mkdir(join(projectDir, ".codex", "skills", "commit"), { recursive: true })
        await writeFile(claudePath, "# Claude commit\n")
        await writeFile(codexPath, "# Codex commit\n")
      }
    )

    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(claudePath)
    expect(result.hookSpecificOutput?.permissionDecisionReason).not.toContain(codexPath)
  })

  it("prefers the Codex SKILL.md path when duplicate skill files exist", async () => {
    let claudePath = ""
    let codexPath = ""
    const result = await runGateSubprocess(
      "commit",
      {
        tool_name: "exec_command",
        tool_input: { cmd: "git commit -m 'test'" },
        transcript_path: "fake-transcript.json",
        _env: { CODEX_MANAGED_BY_NPM: "1" },
        _transcriptSummary: summaryFromLines([]),
      },
      async (projectDir) => {
        claudePath = join(projectDir, ".claude", "skills", "commit", "SKILL.md")
        codexPath = join(projectDir, ".codex", "skills", "commit", "SKILL.md")
        await mkdir(join(projectDir, ".claude", "skills", "commit"), { recursive: true })
        await mkdir(join(projectDir, ".codex", "skills", "commit"), { recursive: true })
        await writeFile(claudePath, "# Claude commit\n")
        await writeFile(codexPath, "# Codex commit\n")
      }
    )

    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(codexPath)
    expect(result.hookSpecificOutput?.permissionDecisionReason).not.toContain(claudePath)
  })

  it("does not gate a quoted 'git commit' substring inside an unrelated command", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: {
        command: "gh issue create --title 'test' --body 'run git commit after merging'",
      },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines([]),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).not.toBe("deny")
  })

  it("does not gate a quoted 'git push' substring inside an unrelated command", async () => {
    const result = await runGateSubprocess("push", {
      tool_name: "Bash",
      tool_input: {
        command: "gh issue create --title 'test' --body 'remember to git push origin main'",
      },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines([]),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).not.toBe("deny")
  })

  it("allows git commit when commit skill and TaskList were recently invoked", async () => {
    const sessionLines = [
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "commit" } }]),
      assistantLine([{ type: "tool_use", name: "TaskList" }]),
    ]
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: {
        ...summaryFromLines(sessionLines),
        toolNames: ["TaskList"],
      },
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("allows git commit without a TaskList sync while the commit skill is active", async () => {
    // The gate only fires once /commit is already running, so demanding a TaskList sync here
    // interrupts the very skill that satisfied it — an unreachable remedy. An active skill is
    // treated as sufficient intent instead.
    const sessionLines = [
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "commit" } }]),
    ]
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).not.toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage ?? "").not.toContain(
      "requires TaskList"
    )
  })

  it("blocks git commit when git config identity is a placeholder", async () => {
    const sessionLines = [
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "commit" } }]),
      assistantLine([{ type: "tool_use", name: "TaskList" }]),
    ]

    const result = await runGateSubprocess(
      "commit",
      {
        tool_name: "Bash",
        tool_input: { command: "git commit -m 'test'" },
        transcript_path: "fake-transcript.json",
        _transcriptSummary: {
          ...summaryFromLines(sessionLines),
          toolNames: ["TaskList"],
        },
      },
      async (projectDir) => {
        await runGit(projectDir, ["init"])
        await runGit(projectDir, ["config", "user.name", "Test"])
        await runGit(projectDir, ["config", "user.email", "test@test.com"])
      }
    )

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain(
      "git commit author identity is not valid"
    )
  })

  it("blocks git commit when command overrides user.name or user.email", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git -c user.name=Test commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines([]),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain(
      "git commit cannot override user.name or user.email"
    )
  })

  it("allows gh pr create only when pr-open was used within the recency window", async () => {
    const result = await runPrOpenGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-open" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("blocks gh pr create when pr-open was used more than twenty minutes ago", async () => {
    const old = Date.now() - 21 * 60 * 1000

    const result = await runPrOpenGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-open" } }], old),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect(
      (result as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput
        ?.permissionDecisionReason
    ).toContain("last 100 turns and last 20 minutes, or any in the last 10 minutes")
  })

  it.each([
    { later: ["commit", "push"], decision: "allow" },
    { later: ["commit", "push", "ci-status"], decision: "deny" },
  ])("decides $decision for pr-open followed by $later", async ({ later, decision }) => {
    const skills = ["pr-open", ...later]
    const result = (await runPrOpenGateSubprocess(
      skills.map((skill, index) =>
        assistantLine(
          [{ type: "tool_use", name: "Skill", input: { skill } }],
          Date.now() - (skills.length - index) * 1000
        )
      )
    )) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
    }

    expect(result.hookSpecificOutput?.permissionDecision).toBe(decision)
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain("re-read an older one")
  })

  it.each([
    { minutesAgo: 9, decision: "allow" },
    { minutesAgo: 15, decision: "deny" },
  ])(
    "decides $decision for pr-open used $minutesAgo minutes and 101 turns ago",
    async ({ minutesAgo, decision }) => {
      const usedAt = Date.now() - minutesAgo * 60_000
      const result = await runPrOpenGateSubprocess([
        assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-open" } }], usedAt),
        // Push the call past the turn limit; only the ten-minute minimum can still allow it.
        ...Array.from({ length: 101 }, (_, index) => [
          JSON.stringify({
            timestamp: new Date(Date.now() - 60_000 + index * 100).toISOString(),
            type: "user",
            message: { content: `noop-${index}` },
          }),
          assistantLine([
            { type: "tool_use", name: "Read", input: { file_path: `file-${index}` } },
          ]),
        ]).flat(),
      ])

      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe(decision)
    }
  )

  async function runPrMergeGateSubprocess(
    sessionLines: string[],
    command = "gh pr merge 42 --squash",
    inputOverrides: Record<string, unknown> = {}
  ): Promise<Record<string, any>> {
    return await runGateSubprocess("pr-qa-and-merge", {
      tool_name: "Bash",
      tool_input: { command },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
      ...inputOverrides,
    })
  }

  it("blocks gh pr merge when pr-merge skill was not used recently", async () => {
    const result = await runPrMergeGateSubprocess([])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain("BLOCKED")
  })

  it("allows gh pr merge without the merge skill in trunk mode", async () => {
    const result = await runPrMergeGateSubprocess([], "gh pr merge 42 --squash", {
      _effectiveSettings: { trunkMode: true },
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
    expect(
      (result as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput
        ?.permissionDecisionReason
    ).toContain("reviewer approval is not required")
  })

  it("allows gh pr merge when pr-merge skill was used recently", async () => {
    const result = await runPrMergeGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-qa-and-merge" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  const alternatePrMergeCommands = [
    "gh api --method PUT repos/octocat/Hello-World/pulls/42/merge",
    "curl -X PUT https://api.github.com/repos/octocat/Hello-World/pulls/42/merge",
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"PR_1\"}) { pullRequest { merged } } }'",
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"PR_1\"}) { pullRequest { id } } }'",
    "gh api graphql -f query='mutation { enqueuePullRequest(input: {pullRequestId: \"PR_1\"}) { mergeQueueEntry { id } } }'",
  ]

  for (const command of alternatePrMergeCommands) {
    it(`blocks ${command} when pr-merge skill was not used recently`, async () => {
      const result = await runPrMergeGateSubprocess([], command)

      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })
  }

  it("allows a REST PR merge after Codex directly reads pr-qa-and-merge", async () => {
    const result = await runPrMergeGateSubprocess(
      [
        assistantLine([
          {
            type: "tool_use",
            name: "functions.exec_command",
            input: { cmd: "cat ~/.codex/skills/pr-qa-and-merge/SKILL.md" },
          },
        ]),
      ],
      "gh api --method PUT repos/octocat/Hello-World/pulls/42/merge"
    )

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("blocks gh pr merge when pr-merge skill was used more than twenty minutes ago", async () => {
    const old = Date.now() - 21 * 60 * 1000

    const result = await runPrMergeGateSubprocess([
      assistantLine(
        [{ type: "tool_use", name: "Skill", input: { skill: "pr-qa-and-merge" } }],
        old
      ),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
  })

  async function runPrCheckoutGateSubprocess(sessionLines: string[]): Promise<Record<string, any>> {
    return await runGateSubprocess("pr-qa-and-merge", {
      tool_name: "Bash",
      tool_input: { command: "gh pr checkout 42" },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
    })
  }

  it("blocks gh pr checkout when no qualifying skill was used recently", async () => {
    const result = await runPrCheckoutGateSubprocess([])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain("BLOCKED")
  })

  it("allows gh pr checkout when pr-qa-and-merge was used recently", async () => {
    const result = await runPrCheckoutGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-qa-and-merge" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("allows gh pr checkout when pr-comments-address was used recently", async () => {
    const result = await runPrCheckoutGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "pr-comments-address" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("allows gh pr checkout when work-on-issue was used recently", async () => {
    const result = await runPrCheckoutGateSubprocess([
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "work-on-issue" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  async function runIssueSelfAssignGateSubprocess(
    command: string,
    sessionLines: string[] = []
  ): Promise<Record<string, any>> {
    return await runGateSubprocess("work-on-issue", {
      tool_name: "Bash",
      tool_input: { command },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
    })
  }

  it("blocks assigning yourself to an issue when work-on-issue was not used recently", async () => {
    const result = await runIssueSelfAssignGateSubprocess("gh issue edit 630 --add-assignee @me")

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect((result as { systemMessage?: string }).systemMessage).toContain(
      "assigning yourself to an issue"
    )
  })

  it("allows assigning yourself to an issue when work-on-issue was used recently", async () => {
    const result = await runIssueSelfAssignGateSubprocess("gh issue edit 630 --add-assignee @me", [
      assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "work-on-issue" } }]),
    ])

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("does not require work-on-issue for assigning another user", async () => {
    const result = await runIssueSelfAssignGateSubprocess(
      "gh issue edit 630 --add-assignee teammate"
    )

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).not.toBe("deny")
  })

  async function runLabelGateSubprocess(
    command: string,
    sessionLines: string[] = []
  ): Promise<Record<string, any>> {
    return await runGateSubprocess("refine-issue", {
      tool_name: "Bash",
      tool_input: { command },
      transcript_path: "fake-transcript.json",
      _transcriptSummary: summaryFromLines(sessionLines),
    })
  }

  describe("refine-issue gate — all label changes gated", () => {
    it("blocks --add-label backlog without /refine-issue (readiness label)", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --add-label backlog")
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("blocks --add-label ready without /refine-issue (readiness label)", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --add-label ready")
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it('blocks --add-label "blocked" without /refine-issue (quoted readiness label)', async () => {
      const result = await runLabelGateSubprocess('gh issue edit 1550 --add-label "blocked"')
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("blocks --remove-label backlog without /refine-issue (readiness label)", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --remove-label backlog")
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it('blocks --remove-label "blocked" without /refine-issue (quoted readiness label)', async () => {
      const result = await runLabelGateSubprocess('gh issue edit 1550 --remove-label "blocked"')
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("blocks --add-label bug without /refine-issue (type label)", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --add-label bug")
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("blocks --add-label priority-high without /refine-issue (priority label)", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --add-label priority-high")
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("blocks mixed readiness+type labels without /refine-issue", async () => {
      const result = await runLabelGateSubprocess(
        "gh issue edit 630 --add-label backlog --add-label bug"
      )
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).toBe("deny")
    })

    it("allows --add-label backlog when /refine-issue was used recently", async () => {
      const result = await runLabelGateSubprocess("gh issue edit 630 --add-label backlog", [
        assistantLine([{ type: "tool_use", name: "Skill", input: { skill: "refine-issue" } }]),
      ])
      expect(
        (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      ).not.toBe("deny")
    })
  })

  it("blocks Cursor with a verified direct-read fallback when native Skill is unavailable", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _env: { CURSOR_TRACE_ID: "1" },
      _transcriptSummary: summaryFromLines([]),
    })

    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Verified SKILL.md fallback"
    )
  })

  it("blocks Gemini with a verified direct-read fallback when native Skill is unavailable", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _env: { GEMINI_CLI: "1" },
      _transcriptSummary: summaryFromLines([]),
    })

    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Verified SKILL.md fallback"
    )
  })

  it("allows Codex git commit after a direct SKILL.md read without requiring TaskList", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "functions.exec_command",
      tool_input: { cmd: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _env: { CODEX_MANAGED_BY_NPM: "1" },
      _transcriptSummary: summaryFromLines([
        assistantLine([
          {
            type: "tool_use",
            name: "functions.exec_command",
            input: { cmd: "cat ~/.../commit/SKILL.md" },
          },
        ]),
      ]),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("allow")
  })

  it("blocks Codex git commit when the commit skill was not used recently", async () => {
    const result = await runGateSubprocess("commit", {
      tool_name: "exec_command",
      tool_input: { cmd: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      _env: { CODEX_MANAGED_BY_NPM: "1" },
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
    ).toMatchObject({ permissionDecision: "deny" })
  })

  it("fails open when no verified SKILL.md path exists", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "gate-no-skill-"))
    try {
      const result = await runHookInProcess(
        HOOK,
        {
          cwd: projectDir,
          tool_name: "exec_command",
          tool_input: { cmd: "git commit -m 'test'" },
          transcript_path: "fake-transcript.json",
          _agent: "codex",
          _transcriptSummary: summaryFromLines([]),
        },
        {
          cwd: projectDir,
          env: { HOME: projectDir, CLAUDECODE: undefined, CODEX_MANAGED_BY_NPM: "1" },
        }
      )

      expect(result.json ?? {}).toEqual({})
    } finally {
      await rm(projectDir, { recursive: true, force: true })
    }
  })

  it("does not repeat the same missing-skill denial within two minutes", async () => {
    const sessionId = `skill-cooldown-${Date.now()}`
    const payload = {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      session_id: sessionId,
      _transcriptSummary: summaryFromLines([]),
    }

    const first = await runGateSubprocess("commit", payload)
    const second = await runGateSubprocess("commit", payload)

    expect(
      (first as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
    expect(
      (
        first as {
          hookSpecificOutput?: { permissionDecisionReason?: string }
        }
      ).hookSpecificOutput?.permissionDecisionReason
    ).toContain("This block is advisory for the next 2 minutes")
    expect(
      (second as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).not.toBe("deny")
  })

  it("repeats the missing-skill denial after the cooldown expires", async () => {
    const sessionId = `skill-cooldown-old-${Date.now()}`
    await Bun.write(
      skillRequirementCooldownPath(sessionId, "claude", "commit"),
      String(Date.now() - 121_000)
    )

    const result = await runGateSubprocess("commit", {
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'test'" },
      transcript_path: "fake-transcript.json",
      session_id: sessionId,
      _transcriptSummary: summaryFromLines([]),
    })

    expect(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision
    ).toBe("deny")
  })
})
