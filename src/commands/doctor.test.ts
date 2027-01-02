import { beforeAll, describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { AGENTS } from "../agents.ts"
import { manifest } from "../manifest.ts"
import type { Command } from "../types.ts"
import { runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
import { CLEANUP_LAUNCH_AGENT_CHECK_NAME } from "./doctor/checks/cleanup-launch-agent.ts"
import { DIAGNOSTIC_CHECKS } from "./doctor/checks/index.ts"
import type { DiagnosticCheck } from "./doctor/types.ts"
import {
  type DoctorCommandOptions,
  doctorCommand,
  type PostInstallDoctorOptions,
  runPostInstallDoctor,
} from "./doctor.ts"
import { collectCommands } from "./install/config-helpers.ts"

const { create: createTempHome } = useTempDir("swiz-doctor-test-")

type DoctorResult = { stdout: string; stderr: string; exitCode: number | null }

const DOCTOR_TEST_OPTIONS: DoctorCommandOptions = {
  allChecks: DIAGNOSTIC_CHECKS.map((check) =>
    check.name === "gh-auth"
      ? {
          name: "gh-auth",
          async run() {
            return { name: "GitHub CLI auth", status: "pass", detail: "mocked" }
          },
        }
      : check
  ),
  autoCleanup: async () => {},
  fixStaleConfigs: async () => {},
  fixCleanupLaunchAgent: async () => {},
  notifyDaemon: async () => {},
}

async function runDoctor(
  home: string,
  args: string[] = [],
  cwd: string = process.cwd()
): Promise<DoctorResult> {
  return runCommandInProcess(doctorCommand, args, {
    commandOptions: DOCTOR_TEST_OPTIONS,
    cwd,
    env: { HOME: home, AI_TEST_NO_BACKEND: "1" },
  })
}

async function createSkill(home: string, relativeRoot: string, skillName: string): Promise<void> {
  const skillDir = join(home, relativeRoot, skillName)
  await mkdir(skillDir, { recursive: true })
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: test skill\n---\n`
  )
}

function buildExpectedHooks() {
  const claudeAgent = AGENTS.find((a) => a.id === "claude")!
  const events = [...new Set(manifest.filter((g) => !g.scheduled).map((g) => g.event))]
  const hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>> = {}
  for (const event of events) {
    const agentEvent = claudeAgent.eventMap[event] ?? event
    hooks[agentEvent] = [
      {
        hooks: [
          {
            type: "command",
            command: `command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch --agent ${claudeAgent.id} ${event} ${agentEvent}`,
          },
        ],
      },
    ]
  }
  return hooks
}

describe("swiz doctor", () => {
  test("frees disk space only with --fix and before the checks", async () => {
    const home = await createTempHome()
    const calls: string[] = []
    const check = async () => {
      calls.push("check")
      return { name: "Any check", status: "pass" as const, detail: "ok" }
    }
    const commandOptions: DoctorCommandOptions = {
      ...DOCTOR_TEST_OPTIONS,
      allChecks: [{ name: "any-check", run: check }],
      fixLowDisk: async () => {
        calls.push("free space")
      },
    }
    const options = { commandOptions, cwd: home, env: { HOME: home, AI_TEST_NO_BACKEND: "1" } }
    await runCommandInProcess(doctorCommand, [], options)
    expect(calls).not.toContain("free space")
    calls.length = 0
    await runCommandInProcess(doctorCommand, ["--fix"], options)
    expect(calls.slice(0, 2)).toEqual(["free space", "check"])
    expect(calls.filter((call) => call === "free space")).toHaveLength(1)
  })

  test("repairs cleanup scheduling only with --fix and after automatic cleanup", async () => {
    const home = await createTempHome()
    const calls: string[] = []
    const warning = {
      name: CLEANUP_LAUNCH_AGENT_CHECK_NAME,
      status: "warn" as const,
      detail: "not installed",
    }
    const commandOptions: DoctorCommandOptions = {
      ...DOCTOR_TEST_OPTIONS,
      allChecks: [{ name: "cleanup-launch-agent", run: async () => warning }],
      autoCleanup: async () => {
        calls.push("cleanup")
      },
      fixCleanupLaunchAgent: async (results) => {
        expect(results).toEqual([warning])
        calls.push("repair")
      },
    }
    const options = { commandOptions, cwd: home, env: { HOME: home, AI_TEST_NO_BACKEND: "1" } }
    const report = await runCommandInProcess(doctorCommand, [], options)
    expect(report.exitCode).toBe(0)
    expect(report.stdout).toContain("swiz doctor --fix")
    expect(calls).toEqual([])
    const fixed = await runCommandInProcess(doctorCommand, ["--fix"], options)
    expect(fixed.exitCode).toBe(0)
    expect(calls).toEqual(["cleanup", "repair"])
  })

  describe("post-install doctor", () => {
    const CODEX_CHECK = "Codex hook sources (/fake/.codex)"
    const postInstallDoctorCommand: Command<PostInstallDoctorOptions> = {
      name: "post-install-doctor",
      description: "runs runPostInstallDoctor for tests",
      run: (_args, options) => runPostInstallDoctor(options),
    }

    function codexConflictCheck(state: { repaired: boolean }): DiagnosticCheck {
      return {
        name: "codex-hook-sources",
        run: async () => ({
          name: CODEX_CHECK,
          status: state.repaired ? "pass" : "warn",
          detail: state.repaired ? "No conflicting hook representations" : "conflict",
        }),
      }
    }

    async function runPostInstall(options: PostInstallDoctorOptions) {
      const home = await createTempHome()
      return runCommandInProcess(postInstallDoctorCommand, [], {
        commandOptions: options,
        cwd: home,
        env: { HOME: home, AI_TEST_NO_BACKEND: "1" },
      })
    }

    test("repairs Codex hook conflicts and reports the rechecked state", async () => {
      const state = { repaired: false }
      const repairs: string[][] = []
      const result = await runPostInstall({
        allChecks: [codexConflictCheck(state)],
        fixCodexHookSources: async (results) => {
          repairs.push(results.map((r) => `${r.name}:${r.status}`))
          state.repaired = true
        },
      })
      expect(result.exitCode).toBe(0)
      expect(repairs).toEqual([[`${CODEX_CHECK}:warn`]])
      expect(result.stdout).toContain("Post-install doctor")
      expect(result.stdout).toContain("No conflicting hook representations")
      expect(result.stdout).not.toContain("swiz doctor --fix")
    })

    test("leaves Codex hooks alone when Codex was not installed", async () => {
      let repaired = false
      const result = await runPostInstall({
        repairCodexHooks: false,
        allChecks: [codexConflictCheck({ repaired: false })],
        fixCodexHookSources: async () => {
          repaired = true
        },
      })
      expect(result.exitCode).toBe(0)
      expect(repaired).toBe(false)
      expect(result.stdout).toContain("conflicting Codex hook sources detected")
    })

    test("warns instead of failing the install when a check throws", async () => {
      const result = await runPostInstall({
        allChecks: [
          {
            name: "broken",
            run: async () => {
              throw new Error("check exploded")
            },
          },
        ],
      })
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toContain("post-install doctor did not finish")
      expect(result.stderr).toContain("check exploded")
    })
  })

  // ── Clean-home tests: share a single command invocation ───────────────
  describe("clean home checks", () => {
    let result: DoctorResult

    beforeAll(async () => {
      const home = await createTempHome()
      result = await runDoctor(home)
    })

    test("reports the CLI version and the absence of a managed daemon", () => {
      expect(result.stdout).toMatch(/Bun runtime.*CLI v\d+.*daemon not installed/)
    })

    test("reports hook scripts check", () => {
      expect(result.stdout).toContain("Hook scripts")
      expect(result.stdout).toMatch(/Hook scripts.*[1-9]\d* hook registrations/)
    })

    test("reports manifest handler paths as valid in a healthy install", () => {
      expect(result.stdout).toContain("Manifest handler paths")
      expect(result.stdout).toMatch(/Manifest handler paths.*all [1-9]\d* inline handlers/)
    })

    test("reports script execute permissions check", () => {
      expect(result.stdout).toContain("Script execute permissions")
      expect(result.stdout).toMatch(/Script execute permissions/)
    })

    test("reports installed config scripts check", () => {
      expect(result.stdout).toContain("Installed config scripts")
    })

    test("does not report empty script checks as verified", () => {
      expect(result.stdout).toMatch(/Installed config scripts.*no hook commands installed/)
      expect(result.stdout).not.toMatch(/all 0 /)
    })

    test("reports GitHub CLI auth status", () => {
      expect(result.stdout).toContain("GitHub CLI auth")
    })

    test("reports TTS backend status", () => {
      expect(result.stdout).toContain("TTS backend")
    })

    test("reports daemon LaunchAgent env status", () => {
      expect(result.stdout).toContain("Daemon LaunchAgent env")
      expect(result.stdout).toContain("LaunchAgent not installed")
    })

    test("reports swiz settings status", () => {
      expect(result.stdout).toContain("Swiz settings")
    })

    test("shows summary counts", () => {
      expect(result.stdout).toMatch(/\d+ passed/)
    })

    test("exits zero when no hard failures", () => {
      if (!result.stdout.includes("failed")) {
        expect(result.exitCode).toBe(0)
      }
    })

    test("reports agent binary checks for all agents", () => {
      expect(result.stdout).toContain("Claude Code binary")
      expect(result.stdout).toContain("Cursor binary")
      expect(result.stdout).toContain("Gemini CLI binary")
      expect(result.stdout).toContain("Codex CLI binary")
    })

    test("reports config sync check for configurable agents", () => {
      expect(result.stdout).toContain("config sync")
    })

    test("reports no invalid skill entries in a healthy install", () => {
      expect(result.stdout).toContain("Invalid skill entries")
      expect(result.stdout).toContain("no invalid skill entries found")
    })
  })

  // ── Tests requiring custom settings.json ──────────────────────────────

  test("doctor --fix sets execute permissions on scripts in installed config", async () => {
    const home = await createTempHome()
    const claudeDir = join(home, ".claude")
    await mkdir(claudeDir, { recursive: true })
    const scriptPath = join(home, "test-hook.ts")
    await writeFile(scriptPath, "#!/usr/bin/env bun\nconsole.log('test')\n", { mode: 0o644 })
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: `bun ${scriptPath}` }] }],
        },
      })
    )
    const fixRun = await runDoctor(home, ["--fix"])
    expect(fixRun.stdout).toContain("Script execute permissions")
    const { stat: statFn } = await import("node:fs/promises")
    const s = await statFn(scriptPath)
    expect(s.mode & 0o100).not.toBe(0)
  }, 60_000)

  test("doctor --aggressive replaces user hooks and preserves unrelated settings", async () => {
    const home = await createTempHome()
    const claudeDir = join(home, ".claude")
    const settingsPath = join(claudeDir, "settings.json")
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      settingsPath,
      JSON.stringify({
        model: "opus",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
        },
      })
    )

    const result = await runDoctor(home, ["--aggressive"])
    const settings = (await Bun.file(settingsPath).json()) as Record<string, any>
    const backup = (await Bun.file(`${settingsPath}.bak`).json()) as Record<string, any>
    const commands = [...collectCommands(settings.hooks)]

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("Replacing all agent hooks with swiz hooks")
    expect(result.stdout).toContain("Claude Code")
    expect(settings.model).toBe("opus")
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.every((command) => command.includes("swiz dispatch --agent claude"))).toBe(true)
    expect(commands).not.toContain("echo user-hook")
    expect([...collectCommands(backup.hooks)]).toContain("echo user-hook")
  }, 60_000)

  test("doctor --aggressive surfaces retained deep hook details", async () => {
    const home = await createTempHome()
    const replacement = {
      agentName: "Codex CLI",
      settingsPath: join(home, ".codex", "hooks.json"),
      removedHookCount: 5,
      installedHookCount: 5,
      cleanedSourceCount: 1,
      retainedHookCount: 1,
      retainedHookSources: ["managed:cloudRequirements"],
      retainedHooks: [
        {
          key: "/<enterprise-managed:Baseline>/requirements.toml:pre_tool_use:0:0",
          eventName: "preToolUse",
          handlerType: "command",
          matcher: "^Bash$",
          command:
            "python3 -c 'blocked=(\"PUSHPATROL_BYPASS\" in cmd); sys.exit(2 if blocked else 0)'",
          timeoutSec: 10,
          statusMessage: "Checking PushPatrol bypass policy",
          sourcePath: "/<enterprise-managed:Baseline>/requirements.toml",
          source: "cloudRequirements",
          isManaged: true,
          pluginId: null,
          enabled: true,
          trustStatus: "managed",
          currentHash: "sha256:managed",
        },
      ],
      hookDiscoveryComplete: true,
    }
    const commandOptions: DoctorCommandOptions = {
      ...DOCTOR_TEST_OPTIONS,
      replaceAgentHooksWithSwiz: async () => [replacement],
    }

    const normal = await runCommandInProcess(doctorCommand, ["--aggressive"], {
      commandOptions,
      cwd: process.cwd(),
      env: { HOME: home, AI_TEST_NO_BACKEND: "1" },
    })
    const verbose = await runCommandInProcess(doctorCommand, ["--aggressive", "--verbose"], {
      commandOptions,
      cwd: process.cwd(),
      env: { HOME: home, AI_TEST_NO_BACKEND: "1" },
    })

    expect(normal.stdout).toContain("managed:cloudRequirements")
    expect(normal.stdout).toContain('preToolUse command matcher="^Bash$" [managed, enabled]')
    expect(normal.stdout).toContain("Checking PushPatrol bypass policy")
    expect(normal.stdout).toContain("source: /<enterprise-managed:Baseline>/requirements.toml")
    expect(normal.stdout).not.toContain("PUSHPATROL_BYPASS")
    expect(verbose.stdout).toContain("command: python3 -c")
    expect(verbose.stdout).toContain("PUSHPATROL_BYPASS")
  }, 60_000)

  test("reports OPENROUTER_API_KEY presence in daemon LaunchAgent config without printing it", async () => {
    const home = await createTempHome()
    const launchAgentsDir = join(home, "Library", "LaunchAgents")
    await mkdir(launchAgentsDir, { recursive: true })
    await writeFile(
      join(launchAgentsDir, "com.swiz.daemon.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
  <dict>
    <key>EnvironmentVariables</key>
    <dict>
      <key>SWIZ_DIRECT</key>
      <string>1</string>
      <key>OPENROUTER_API_KEY</key>
      <string>secret-doctor-key</string>
    </dict>
  </dict>
</plist>`
    )

    const result = await runDoctor(home)

    expect(result.stdout).toContain("Daemon LaunchAgent env")
    expect(result.stdout).toContain("OPENROUTER_API_KEY present")
    expect(result.stdout).not.toContain("secret-doctor-key")
  }, 60_000)

  test("fails the daemon LaunchAgent check when the SWIZ_DIRECT bypass is missing", async () => {
    const home = await createTempHome()
    const launchAgentsDir = join(home, "Library", "LaunchAgents")
    await mkdir(launchAgentsDir, { recursive: true })
    await writeFile(
      join(launchAgentsDir, "com.swiz.daemon.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
  <dict>
    <key>EnvironmentVariables</key>
    <dict>
      <key>OPENROUTER_API_KEY</key>
      <string>secret-doctor-key</string>
    </dict>
  </dict>
</plist>`
    )

    const result = await runDoctor(home)

    expect(result.stdout).toContain("SWIZ_DIRECT missing")
    expect(result.stdout).not.toContain("secret-doctor-key")
  }, 60_000)

  // `swiz daemon restart` reuses the installed arguments, so only a reinstall
  // removes the watchers an older version wrote (#1036).
  test.each([
    ["bun --watch", "run --watch", ""],
    ["launchd WatchPaths", "run", "<key>WatchPaths</key><array><string>/repo</string></array>"],
  ])(
    "warns when the daemon LaunchAgent still uses %s",
    async (_label, run, watchPaths) => {
      const home = await createTempHome()
      const launchAgentsDir = join(home, "Library", "LaunchAgents")
      await mkdir(launchAgentsDir, { recursive: true })
      await writeFile(
        join(launchAgentsDir, "com.swiz.daemon.plist"),
        `<plist version="1.0">
  <dict>
    <key>ProgramArguments</key>
    <array><string>exec bun ${run} /repo/index.ts daemon --port 7943</string></array>
    ${watchPaths}
    <key>EnvironmentVariables</key>
    <dict>
      <key>SWIZ_DIRECT</key>
      <string>1</string>
      <key>OPENROUTER_API_KEY</key>
      <string>secret-doctor-key</string>
    </dict>
  </dict>
</plist>`
      )

      const result = await runDoctor(home)

      expect(result.stdout).toContain("restarts on source edits")
      expect(result.stdout).toContain("run swiz daemon --install")
      expect(result.stdout).not.toContain("secret-doctor-key")
    },
    60_000
  )

  // ── Missing/invalid config script detection: share one home ───────────
  // ── Config script detection + malformed settings + config sync ──────
  // These tests each need custom settings.json but are independent,
  // so run them concurrently via Promise.all within batched tests.

  test("detects missing/invalid config scripts in various formats", async () => {
    type Case = {
      label: string
      settings: unknown
      expectContains: string[]
      expectNotContains?: string[]
      setupExtra?: (home: string) => Promise<void>
    }
    const cases: Case[] = [
      {
        label: "source attribution",
        settings: {
          hooks: {
            Stop: [
              { hooks: [{ type: "command", command: "bun /nonexistent/config-only-hook.ts" }] },
            ],
          },
        },
        expectContains: ["/nonexistent/config-only-hook.ts", "(config)"],
      },
      {
        label: "missing script in hook config",
        settings: {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "bun /nonexistent/path/to/hook.ts" }] }],
          },
        },
        expectContains: ["Installed config scripts", "/nonexistent/path/to/hook.ts"],
      },
      {
        label: "nested hook config",
        settings: {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ hooks: [{ type: "command", command: "bun /deeply/nested/hook.ts" }] }],
              },
            ],
          },
        },
        expectContains: ["Installed config scripts", "/deeply/nested/hook.ts"],
      },
      {
        label: "quoted path with spaces",
        settings: {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: 'bun "/path with spaces/my hook.ts"' }] }],
          },
        },
        expectContains: ["Installed config scripts", "/path with spaces/my hook.ts"],
      },
      {
        label: "scripts key",
        settings: {
          hooks: { Stop: [{ scripts: "bun /from/scripts/key/hook.ts" }] },
        },
        expectContains: ["Installed config scripts", "/from/scripts/key/hook.ts"],
      },
      {
        label: "run key",
        settings: {
          hooks: { Stop: [{ run: "bun /from/run/key/hook.ts" }] },
        },
        expectContains: ["Installed config scripts", "/from/run/key/hook.ts"],
      },
      {
        label: "args array",
        settings: {
          hooks: { Stop: [{ args: ["bun", "/from/args/array/hook.ts"] }] },
        },
        expectContains: ["Installed config scripts", "/from/args/array/hook.ts"],
      },
    ]
    await Promise.all(
      cases.map(async ({ settings, expectContains }) => {
        const h = await createTempHome()
        const claudeDir = join(h, ".claude")
        await mkdir(claudeDir, { recursive: true })
        await writeFile(join(claudeDir, "settings.json"), JSON.stringify(settings))
        const result = await runDoctor(h)
        for (const text of expectContains) {
          expect(result.stdout).toContain(text)
        }
      })
    )
  }, 60_000)

  test("detects non-executable script referenced in installed hook config", async () => {
    const h = await createTempHome()
    const claudeDir = join(h, ".claude")
    await mkdir(claudeDir, { recursive: true })
    const scriptPath = join(h, "non-exec-hook.ts")
    await writeFile(scriptPath, "#!/usr/bin/env bun\n", { mode: 0o644 })
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: `bun ${scriptPath}` }] }],
        },
      })
    )
    const result = await runDoctor(h)
    expect(result.stdout).toContain("Installed config scripts")
    expect(result.stdout).toContain("not executable")
    expect(result.stdout).toContain(scriptPath)
  }, 60_000)

  // ── Malformed settings + config sync: run concurrently ────────────────

  test("malformed settings and config sync checks", async () => {
    const [malformedHome, failureHome, missingDispatchHome, syncHome, staleHome] =
      await Promise.all([
        createTempHome(),
        createTempHome(),
        createTempHome(),
        createTempHome(),
        createTempHome(),
      ])

    // Setup all homes concurrently
    await Promise.all([
      (async () => {
        await mkdir(join(malformedHome, ".claude"), { recursive: true })
        await writeFile(join(malformedHome, ".claude", "settings.json"), "{ invalid json !!!")
      })(),
      (async () => {
        await mkdir(join(failureHome, ".claude"), { recursive: true })
        await writeFile(join(failureHome, ".claude", "settings.json"), "not json at all")
      })(),
      (async () => {
        await mkdir(join(missingDispatchHome, ".claude"), { recursive: true })
        await writeFile(
          join(missingDispatchHome, ".claude", "settings.json"),
          JSON.stringify({
            hooks: {
              Stop: [{ hooks: [{ type: "command", command: "echo hello" }] }],
            },
          })
        )
      })(),
      (async () => {
        await mkdir(join(syncHome, ".claude"), { recursive: true })
        await writeFile(
          join(syncHome, ".claude", "settings.json"),
          JSON.stringify({ hooks: buildExpectedHooks() })
        )
      })(),
      (async () => {
        await mkdir(join(staleHome, ".claude"), { recursive: true })
        await writeFile(join(staleHome, ".claude", "settings.json"), JSON.stringify({ hooks: {} }))
      })(),
    ])

    // Run all doctors concurrently
    const [malformed, failure, missingDispatch, sync, stale] = await Promise.all([
      runDoctor(malformedHome),
      runDoctor(failureHome),
      runDoctor(missingDispatchHome),
      runDoctor(syncHome),
      runDoctor(staleHome),
    ])

    // Malformed JSON detection
    expect(malformed.stdout).toContain("Claude Code settings")
    expect(malformed.stdout).toContain("malformed JSON")

    // Non-zero exit on failure
    expect(failure.exitCode).not.toBe(0)
    expect(failure.stderr).toContain("check(s) failed")

    // Missing dispatch entries
    expect(missingDispatch.stdout).toContain("Claude Code config sync")
    expect(missingDispatch.stdout).toContain("missing:")

    // Dispatch entries in sync
    expect(sync.stdout).toContain("Claude Code config sync")
    expect(sync.stdout).toContain("dispatch entries in sync")

    // Stale config with fix hint
    expect(stale.stdout).toContain("missing:")
    expect(stale.stdout).toContain("swiz install")
  }, 60_000)

  // ── Skill conflict tests ──────────────────────────────────────────────

  test("reports duplicate skill-name conflicts with active and overridden paths", async () => {
    const home = await createTempHome()
    const skillName = `doctor-dup-${Date.now()}`
    await createSkill(home, ".gemini/skills", skillName)
    await createSkill(home, ".gemini/antigravity/skills", skillName)

    const result = await runDoctor(home)
    expect(result.stdout).toContain("Skill conflicts")
    expect(result.stdout).toContain("1 duplicate skill name")
    expect(result.stdout).not.toContain(`Skill conflict: ${skillName}`)

    const verbose = await runDoctor(home, ["--verbose"])
    expect(verbose.stdout).toContain(`Skill conflict: ${skillName}`)
    expect(verbose.stdout).toContain(`~/.gemini/skills/${skillName}/SKILL.md`)
    expect(verbose.stdout).toContain(`~/.gemini/antigravity/skills/${skillName}/SKILL.md`)
    expect(verbose.stdout).toContain("precedence=")
  }, 60_000)

  // ── Skill validation: concurrent batch of read-only checks ──────────
  test("detects invalid skill entries (frontmatter issues)", async () => {
    type SkillCase = {
      skillName: string
      skillPath: string
      content?: string
      expectContains: string[]
      expectNotContains?: string[]
    }
    const cases: SkillCase[] = [
      {
        skillName: "broken-skill",
        skillPath: ".claude/skills/broken-skill",
        // No SKILL.md created — just the directory
        expectContains: ["Invalid skill: broken-skill", "missing SKILL.md"],
      },
      {
        skillName: "no-desc-skill",
        skillPath: ".claude/skills/no-desc-skill",
        content: "---\nname: no-desc-skill\n---\n\nNo description field.\n",
        expectContains: [
          "Invalid skill: no-desc-skill",
          "missing required frontmatter field(s): description",
        ],
      },
      {
        skillName: "no-name-skill",
        skillPath: ".claude/skills/no-name-skill",
        content: "---\ndescription: Has description but no name field\n---\n\nContent.\n",
        expectContains: [
          "Invalid skill: no-name-skill",
          "missing required frontmatter field(s): name",
        ],
      },
      {
        skillName: "empty-fm-skill",
        skillPath: ".claude/skills/empty-fm-skill",
        content: "---\n---\n\nFrontmatter exists but has no fields.\n",
        expectContains: [
          "Invalid skill: empty-fm-skill",
          "missing required frontmatter field(s): name, description",
        ],
      },
      {
        skillName: "no-fm-skill",
        skillPath: ".claude/skills/no-fm-skill",
        content: "# Just a heading\n\nNo frontmatter at all.\n",
        expectContains: ["Invalid skill: no-fm-skill", "no frontmatter block"],
      },
      {
        skillName: "placeholder-skill",
        skillPath: ".claude/skills/placeholder-skill",
        content:
          "---\nname: placeholder-skill\ndescription: Add a description for this skill.\n---\n",
        expectContains: [
          "Invalid skill: placeholder-skill",
          "description is the generated placeholder",
        ],
      },
    ]

    await Promise.all(
      cases.map(async ({ skillPath, content, expectContains, expectNotContains }) => {
        const home = await createTempHome()
        const skillDir = join(home, skillPath)
        await mkdir(skillDir, { recursive: true })
        if (content) {
          await writeFile(join(skillDir, "SKILL.md"), content)
        }
        const result = await runDoctor(home)
        for (const text of expectContains) {
          expect(result.stdout).toContain(text)
        }
        for (const text of expectNotContains ?? []) {
          expect(result.stdout).not.toContain(text)
        }
      })
    )
  }, 60_000)

  test("skill validation edge cases", async () => {
    // Run concurrently: real description OK, name mismatch + placeholder, name mismatch,
    // quoted name match, dotdir ignore
    const homes = await Promise.all(Array.from({ length: 5 }, () => createTempHome()))
    const [realHome, bothHome, mismatchHome, quotedHome, dotdirHome] = homes as [
      string,
      string,
      string,
      string,
      string,
    ]

    // Setup all concurrently
    await Promise.all([
      (async () => {
        const d = join(realHome, ".claude", "skills", "real-skill")
        await mkdir(d, { recursive: true })
        await writeFile(
          join(d, "SKILL.md"),
          "---\nname: real-skill\ndescription: Does something useful.\n---\n"
        )
      })(),
      (async () => {
        const d = join(bothHome, ".claude", "skills", "my-skill")
        await mkdir(d, { recursive: true })
        await writeFile(
          join(d, "SKILL.md"),
          "---\nname: wrong-name\ndescription: Add a description for this skill.\n---\n"
        )
      })(),
      (async () => {
        const d = join(mismatchHome, ".claude", "skills", "my-skill")
        await mkdir(d, { recursive: true })
        await writeFile(
          join(d, "SKILL.md"),
          "---\nname: different-name\ndescription: test skill\n---\n"
        )
      })(),
      (async () => {
        const d = join(quotedHome, ".claude", "skills", "quoted-skill")
        await mkdir(d, { recursive: true })
        await writeFile(
          join(d, "SKILL.md"),
          '---\nname: "quoted-skill"\ndescription: test skill\n---\n'
        )
      })(),
      (async () => {
        const d = join(dotdirHome, ".claude", "skills", ".unison.solid-analysis.abc123.unison.tmp")
        await mkdir(d, { recursive: true })
      })(),
    ])

    // Run all doctors concurrently
    const [real, both, mismatch, quoted, dotdir] = await Promise.all([
      runDoctor(realHome),
      runDoctor(bothHome),
      runDoctor(mismatchHome),
      runDoctor(quotedHome),
      runDoctor(dotdirHome),
    ])

    // Real description should not be flagged
    expect(real.stdout).not.toContain("Invalid skill: real-skill")

    // Both errors reported together
    expect(both.stdout).toContain(
      'frontmatter name "wrong-name" does not match directory name "my-skill"'
    )
    expect(both.stdout).toContain("description is the generated placeholder")

    // Name mismatch detected
    expect(mismatch.stdout).toContain("Invalid skill: my-skill")
    expect(mismatch.stdout).toContain(
      'frontmatter name "different-name" does not match directory name "my-skill"'
    )

    // Quoted name matching directory name is OK
    expect(quoted.stdout).not.toContain("Invalid skill: quoted-skill")

    // Dotdirectory ignored
    expect(dotdir.stdout).not.toContain("Invalid skill: .unison")
    expect(dotdir.stdout).toContain("no invalid skill entries found")
  }, 60_000)

  test("node_modules under skills dir is ignored (stray bun install artefact)", async () => {
    const home = await createTempHome()
    const nodeModulesDir = join(home, ".claude", "skills", "node_modules")
    await mkdir(nodeModulesDir, { recursive: true })
    await writeFile(
      join(nodeModulesDir, "SKILL.md"),
      "---\nname: node_modules\ndescription: Add a description for this skill.\n---\n"
    )

    const result = await runDoctor(home)
    expect(result.stdout).not.toContain("Invalid skill: node_modules")
    expect(result.stdout).toContain("no invalid skill entries found")
  }, 60_000)

  // ── Skill --fix tests ─────────────────────────────────────────────────

  test("doctor --fix creates stub for missing config script", async () => {
    const home = await createTempHome()
    const claudeDir = join(home, ".claude")
    await mkdir(claudeDir, { recursive: true })
    const missingPath = join(home, "my-hook.ts")
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: "command", command: `bun ${missingPath}` }] }] },
      })
    )
    const fixRun = await runDoctor(home, ["--fix"])
    expect(fixRun.stdout).toContain("Registering missing config scripts")
    expect(await Bun.file(missingPath).exists()).toBe(true)
    const content = await Bun.file(missingPath).text()
    expect(content).toContain("#!/usr/bin/env bun")
  }, 60_000)

  test("doctor --fix reports unfixable invalid skill entries but does not auto-disable", async () => {
    const home = await createTempHome()
    const skillsDir = join(home, ".claude", "skills")
    const skillName = `invalid-skill-${Date.now()}`
    const skillDir = join(skillsDir, skillName)
    await mkdir(join(skillDir, "SKILL.md"), { recursive: true })

    const fixRun = await runDoctor(home, ["--fix"])
    expect(fixRun.stdout).toContain("Auto-fixing invalid skill entries")
    expect(fixRun.stdout).toContain("could not fix")
  }, 60_000)

  test("doctor --fix generates default SKILL.md for skill directory missing one", async () => {
    const home = await createTempHome()
    const skillsDir = join(home, ".claude", "skills")
    const skillName = `new-skill-${Date.now()}`
    const skillDir = join(skillsDir, skillName)
    await mkdir(skillDir, { recursive: true })

    const fixRun = await runDoctor(home, ["--fix"])
    expect(fixRun.stdout).toContain("Auto-fixing invalid skill entries")
    expect(fixRun.stdout).toContain("generated default")
    expect(fixRun.stdout).toContain(skillName)

    const { stat: statFn } = await import("node:fs/promises")
    const dirStat = await statFn(skillDir)
    expect(dirStat.isDirectory()).toBe(true)

    const skillMdPath = join(skillDir, "SKILL.md")
    expect(await Bun.file(skillMdPath).exists()).toBe(true)
    const content = await Bun.file(skillMdPath).text()
    expect(content).toContain(`name: ${skillName}`)
    expect(content).toContain("description:")
    expect(content).toMatch(/^---/m)

    const afterFix = await runDoctor(home)
    expect(afterFix.stdout).not.toContain("missing SKILL.md")
  }, 60_000)

  test("doctor --fix updates frontmatter name to match directory name", async () => {
    const home = await createTempHome()
    const skillDir = join(home, ".claude", "skills", "my-skill")
    await mkdir(skillDir, { recursive: true })
    const skillMdPath = join(skillDir, "SKILL.md")
    await writeFile(skillMdPath, "---\nname: wrong-name\ndescription: test skill\n---\n")

    const fixRun = await runDoctor(home, ["--fix"])
    expect(fixRun.stdout).toContain("Auto-fixing invalid skill entries")
    expect(fixRun.stdout).toContain('updated name "wrong-name" → "my-skill"')

    expect(await Bun.file(skillMdPath).exists()).toBe(true)
    const content = await Bun.file(skillMdPath).text()
    expect(content).toContain("name: my-skill")
    expect(content).not.toContain("wrong-name")

    const afterFix = await runDoctor(home)
    expect(afterFix.stdout).not.toContain("Invalid skill: my-skill")
  }, 60_000)

  test("doctor --fix updates quoted frontmatter name to match directory name", async () => {
    const home = await createTempHome()
    const skillDir = join(home, ".claude", "skills", "target-skill")
    await mkdir(skillDir, { recursive: true })
    const skillMdPath = join(skillDir, "SKILL.md")
    await writeFile(skillMdPath, '---\nname: "quoted-wrong"\ndescription: test skill\n---\n')

    await runDoctor(home, ["--fix"])

    const content = await Bun.file(skillMdPath).text()
    expect(content).toContain("name: target-skill")
    expect(content).not.toContain("quoted-wrong")
  }, 60_000)

  test("doctor --fix generated stub then warns placeholder on re-run", async () => {
    const home = await createTempHome()
    const skillDir = join(home, ".claude", "skills", "stub-skill")
    await mkdir(skillDir, { recursive: true })

    await runDoctor(home, ["--fix"])

    const afterFix = await runDoctor(home)
    expect(afterFix.stdout).toContain("Invalid skill: stub-skill")
    expect(afterFix.stdout).toContain("description is the generated placeholder")
  }, 60_000)

  test("doctor --fix autofixes no_frontmatter and missing_frontmatter_fields", async () => {
    const home = await createTempHome()
    const noFmDir = join(home, ".claude", "skills", "no-fm-skill")
    await mkdir(noFmDir, { recursive: true })
    const noFmPath = join(noFmDir, "SKILL.md")
    await writeFile(noFmPath, "# My Skill\nSome skill body here.\n")

    const missingFieldDir = join(home, ".claude", "skills", "missing-field-skill")
    await mkdir(missingFieldDir, { recursive: true })
    const missingFieldPath = join(missingFieldDir, "SKILL.md")
    await writeFile(missingFieldPath, "---\nname: missing-field-skill\n---\nBody content\n")

    await runDoctor(home, ["--fix"])

    const noFmContent = await Bun.file(noFmPath).text()
    expect(noFmContent).toContain("name: no-fm-skill")
    expect(noFmContent).toContain("# My Skill")

    const missingFieldContent = await Bun.file(missingFieldPath).text()
    expect(missingFieldContent).toContain("description:")
  }, 60_000)
})
