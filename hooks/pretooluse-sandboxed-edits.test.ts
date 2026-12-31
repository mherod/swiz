import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { type HookResult, runHookInProcess, useTempDir } from "../src/utils/test-utils.ts"

const HOOK = "hooks/pretooluse-sandboxed-edits.ts"

const tmp = useTempDir("swiz-sandboxed-")
const createTempDir = () => tmp.create()

const OUTSIDE_BASE = join(homedir(), ".cache", "swiz-sandboxed-outside")
const AGENT_ENV_KEYS = [
  "CLAUDECODE",
  "GEMINI_CLI",
  "GEMINI_PROJECT_DIR",
  "CURSOR_TRACE_ID",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_THREAD_ID",
]

function neutralAgentEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value
  }
  Object.assign(env, overrides)
  for (const key of AGENT_ENV_KEYS) {
    delete env[key]
  }
  return env
}

/** HOME-based dirs cannot use useTempDir (it always uses tmpdir()). */
const outsideDirs: string[] = []
afterAll(async () => {
  while (outsideDirs.length > 0) {
    const dir = outsideDirs.pop()
    if (!dir) continue
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * Create a disposable cache dir outside the simulated HOME, cwd and tmp roots.
 *
 * On Linux, tmpdir() returns /tmp which is hardcoded in allowedRoots. Using
 * the real home cache as the base keeps "outside" dirs out of any allowed root
 * on either macOS or Linux.
 */
async function createOutsideDir(): Promise<string> {
  await mkdir(OUTSIDE_BASE, { recursive: true })
  const dir = await mkdtemp(join(OUTSIDE_BASE, "case-"))
  outsideDirs.push(dir)
  return dir
}

/** Initialise a bare git repo (no commits needed) with an optional remote. */
async function initGitRepo(dir: string, remoteUrl?: string): Promise<void> {
  const run = async (...args: string[]) => {
    const proc = Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" })
    await proc.exited
  }
  await run("init")
  await run("config", "user.email", "test@example.com")
  await run("config", "user.name", "Test")
  if (remoteUrl) {
    await run("remote", "add", "origin", remoteUrl)
  }
}

async function runHook(
  cwd: string,
  toolName: string,
  filePath: string,
  {
    agent,
    sandboxedEdits = true,
    fakeHomeOverride,
  }: { agent?: "codex"; sandboxedEdits?: boolean; fakeHomeOverride?: string } = {}
): Promise<HookResult> {
  // Build an env with a fake HOME so we can control whether sandboxedEdits is on/off.
  // readSwizSettings() reads from HOME/.swiz/settings.json.
  const fakeHome = fakeHomeOverride ?? (await tmp.create("swiz-sandboxed-home-"))

  if (!sandboxedEdits) {
    await mkdir(join(fakeHome, ".swiz"), { recursive: true })
    await writeFile(
      join(fakeHome, ".swiz", "settings.json"),
      JSON.stringify({ sandboxedEdits: false, autoContinue: false, pushGate: false, sessions: {} })
    )
  }

  const payload = {
    ...(agent ? { _agent: agent } : {}),
    tool_name: toolName,
    cwd,
    tool_input: { file_path: filePath },
  }

  // Override TMPDIR so the hook's tmpdir() returns a path that test fixture dirs
  // are NOT inside — otherwise allowedRoots includes the real tmpdir and all
  // mkdtemp-created "outside" dirs would be silently allowed on macOS.
  // On Linux tmpdir() IS /tmp so TMPDIR alone is insufficient; createOutsideDir()
  // creates "outside" dirs under HOME to avoid the hardcoded /tmp entry.
  const fakeTmpDir = join(fakeHome, "tmp")
  await mkdir(fakeTmpDir, { recursive: true })

  return await runHookInProcess(HOOK, payload, {
    // gh gives both of these precedence over HOME. Keep the fixture's
    // hosts.yml authoritative even on runners with their own configuration.
    env: {
      ...neutralAgentEnv({ HOME: fakeHome, TMPDIR: fakeTmpDir }),
      GH_CONFIG_DIR: undefined,
      XDG_CONFIG_HOME: undefined,
    },
  })
}

describe("pretooluse-sandboxed-edits", () => {
  test("allows edits within cwd", async () => {
    const cwd = await createTempDir()
    const result = await runHook(cwd, "Edit", join(cwd, "src", "app.ts"))
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("allows edits within /tmp", async () => {
    const cwd = await createTempDir()
    const result = await runHook(cwd, "Edit", "/tmp/scratch.ts")
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("allows auto-memory .md writes to ~/.claude/projects/*/memory/ directory", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const memoryPath = join(
      fakeHome,
      ".claude",
      "projects",
      "test-project",
      "memory",
      "feedback_testing.md"
    )
    const result = await runHook(cwd, "Write", memoryPath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("blocks edits to task files even when they are under cwd", async () => {
    const cwd = await createTempDir()
    const result = await runHook(cwd, "Write", join(cwd, ".claude", "tasks", "session", "1.json"))
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
    expect(String(hso?.permissionDecisionReason)).toContain("Task file access is blocked")
  })

  test("blocks edits to task files even when sandboxedEdits is disabled", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const taskPath = join(fakeHome, ".codex", "tasks", "session", "1.json")
    const result = await runHook(cwd, "Write", taskPath, {
      fakeHomeOverride: fakeHome,
      sandboxedEdits: false,
    })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
    expect(String(hso?.permissionDecisionReason)).toContain("native task tools")
  })

  test("blocks non-markdown writes to memory directory with /update-memory redirect guidance", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const nonMdPath = join(fakeHome, ".claude", "projects", "test-project", "memory", "data.json")
    const result = await runHook(cwd, "Write", nonMdPath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
    const msg = String(hso?.permissionDecisionReason)
    expect(msg).toContain("Writing directly to the memory directory is not permitted")
    expect(msg).toContain("/update-memory")
    expect(msg).toContain("read-only shell command")
    expect(msg).not.toContain("Hidden home-directory edits are blocked")
  })

  test("blocks edits within other hidden home-directory paths with generic message", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const hiddenPath = join(fakeHome, ".some-tool", "config.json")
    const result = await runHook(cwd, "Write", hiddenPath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
    const msg = String(hso?.permissionDecisionReason)
    expect(msg).toContain("Hidden home-directory edits are blocked")
    expect(msg).toContain("read-only shell command")
    expect(msg).not.toContain("/update-memory")
  })

  test("allows Codex edits within ~/.codex", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const configPath = join(fakeHome, ".codex", "config.toml")
    const result = await runHook(cwd, "Write", configPath, {
      agent: "codex",
      fakeHomeOverride: fakeHome,
    })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("still blocks non-Codex edits within ~/.codex", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const configPath = join(fakeHome, ".codex", "config.toml")
    const result = await runHook(cwd, "Write", configPath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
  })

  test("still blocks Codex edits to task storage", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const taskPath = join(fakeHome, ".codex", "tasks", "session", "1.json")
    const result = await runHook(cwd, "Write", taskPath, {
      agent: "codex",
      fakeHomeOverride: fakeHome,
    })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("deny")
  })

  test("allows edits within ~/.cache", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    const cachePath = join(fakeHome, ".cache", "basic_pitch", "config.json")
    const result = await runHook(cwd, "Write", cachePath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("still blocks sibling prefix collisions and symlink escapes from ~/.cache", async () => {
    const cwd = await createTempDir()
    const fakeHome = await createTempDir()
    await mkdir(join(fakeHome, ".cache"), { recursive: true })
    await mkdir(join(fakeHome, ".ssh"), { recursive: true })
    await symlink(join(fakeHome, ".ssh"), join(fakeHome, ".cache", "escape"))

    const prefixResult = await runHook(
      cwd,
      "Write",
      join(fakeHome, ".cache-other", "config.json"),
      { fakeHomeOverride: fakeHome }
    )
    expect((prefixResult.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision).toBe(
      "deny"
    )

    const escapeResult = await runHook(cwd, "Write", join(fakeHome, ".cache", "escape", "config"), {
      fakeHomeOverride: fakeHome,
    })
    expect((escapeResult.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision).toBe(
      "deny"
    )

    const swizConfigResult = await runHook(
      cwd,
      "Write",
      join(fakeHome, ".cache", "nested", ".swiz", "config.json"),
      { fakeHomeOverride: fakeHome }
    )
    expect(
      (swizConfigResult.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision
    ).toBe("deny")

    const taskResult = await runHook(
      cwd,
      "Write",
      join(fakeHome, ".cache", ".claude", "tasks", "session", "1.json"),
      { fakeHomeOverride: fakeHome }
    )
    expect((taskResult.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision).toBe(
      "deny"
    )
  })

  test("allows hidden home-directory edits when dispatch is inside that hidden root", async () => {
    const fakeHome = await createTempDir()
    const cwd = join(fakeHome, ".claude")
    const memoryPath = join(fakeHome, ".claude", "projects", "test-project", "memory", "MEMORY.md")
    const result = await runHook(cwd, "Write", memoryPath, { fakeHomeOverride: fakeHome })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  test("blocks edits outside cwd with generic message when no GitHub repo", async () => {
    const cwd = await createTempDir()
    const outside = await createOutsideDir()
    // outside is NOT a git repo — no cross-repo hint expected
    const result = await runHook(cwd, "Edit", join(outside, "file.ts"))
    expect(result.exitCode).toBe(0)
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    expect(reason?.permissionDecision).toBe("deny")
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("File edit blocked")
    expect(msg).toContain("read-only shell command")
    expect(msg).not.toContain("different repository")
  })

  test("appends cross-repo hint when blocked path is inside a GitHub repo", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "https://github.com/acme/widget.git")

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"))
    expect(result.exitCode).toBe(0)
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    expect(reason?.permissionDecision).toBe("deny")
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("File edit blocked")
    expect(msg).toContain("acme/widget")
    expect(msg).toContain("gh issue create --repo acme/widget")
  })

  test("appends cross-repo hint for SSH remote format", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "git@github.com:acme/widget.git")

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"))
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("acme/widget")
    expect(msg).toContain("gh issue create --repo acme/widget")
  })

  test("no cross-repo hint when other repo remote is not GitHub", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "https://gitlab.com/acme/widget.git")

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"))
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("File edit blocked")
    expect(msg).not.toContain("different repository")
  })

  test("no cross-repo hint when other repo has no remote", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo) // no remote

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"))
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("File edit blocked")
    expect(msg).not.toContain("different repository")
  })

  test("appends cross-repo hint for SSH slash remote format (ssh://)", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "ssh://git@github.com/acme/widget.git")

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"))
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("acme/widget")
    expect(msg).toContain("gh issue create --repo acme/widget")
    expect(msg).not.toContain("--hostname")
  })

  test("appends cross-repo hint with --hostname for GHE HTTPS remote", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "https://github.example.com/acme/widget.git")

    // Provide a fake HOME with a hosts.yml that registers github.example.com
    const fakeHome = await createTempDir()
    await mkdir(join(fakeHome, ".config", "gh"), { recursive: true })
    await writeFile(
      join(fakeHome, ".config", "gh", "hosts.yml"),
      "github.example.com:\n  oauth_token: test\n"
    )

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"), {
      fakeHomeOverride: fakeHome,
    })
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(reason?.permissionDecision).toBe("deny")
    expect(msg).toContain("acme/widget")
    expect(msg).toContain("--hostname github.example.com")
  })

  test("appends cross-repo hint with --hostname for GHE SSH colon remote", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "git@github.example.com:acme/widget.git")

    const fakeHome = await createTempDir()
    await mkdir(join(fakeHome, ".config", "gh"), { recursive: true })
    await writeFile(
      join(fakeHome, ".config", "gh", "hosts.yml"),
      "github.example.com:\n  oauth_token: test\n"
    )

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"), {
      fakeHomeOverride: fakeHome,
    })
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(reason?.permissionDecision).toBe("deny")
    expect(msg).toContain("acme/widget")
    expect(msg).toContain("--hostname github.example.com")
  })

  test("no cross-repo hint for host not registered in gh hosts.yml", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "https://git.company.com/acme/widget.git")

    // fakeHome has no hosts.yml — unregistered host → no hint
    const fakeHome = await createTempDir()

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"), {
      fakeHomeOverride: fakeHome,
    })
    const reason = result.json?.hookSpecificOutput as Record<string, any>
    const msg = String(reason?.permissionDecisionReason)
    expect(msg).toContain("File edit blocked")
    expect(msg).not.toContain("different repository")
  })

  describe("symlink escape prevention", () => {
    test("blocks edit through a symlink inside cwd that points outside cwd", async () => {
      const cwd = await createTempDir()
      const outside = await createOutsideDir()
      // Symlink inside cwd → outside dir
      await symlink(outside, join(cwd, "link"))

      // Agent tries to edit through the symlink — realpath resolves it to outside
      const result = await runHook(cwd, "Edit", join(cwd, "link", "evil.ts"))
      expect(result.exitCode).toBe(0)
      const reason = result.json?.hookSpecificOutput as Record<string, any>
      expect(reason?.permissionDecision).toBe("deny")
      const msg = String(reason?.permissionDecisionReason)
      expect(msg).toContain("File edit blocked")
    })

    test("allows edit of a file inside cwd even when cwd itself contains symlinks in its path", async () => {
      const real = await createTempDir()
      const link = join(real, "link-to-self")
      await symlink(real, link)

      // The session cwd is the real dir; target is inside the real dir
      const result = await runHook(real, "Edit", join(real, "src", "app.ts"))
      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
      expect(hso?.permissionDecision).toBe("allow")
    })
  })

  test("allows all tools when sandboxedEdits is disabled", async () => {
    const cwd = await createTempDir()
    const otherRepo = await createOutsideDir()
    await initGitRepo(otherRepo, "https://github.com/acme/widget.git")

    const result = await runHook(cwd, "Edit", join(otherRepo, "src", "widget.ts"), {
      sandboxedEdits: false,
    })
    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
    expect(hso?.permissionDecision).toBe("allow")
  })

  describe("trunk mode branch guard", () => {
    async function initGitRepoWithBranch(
      dir: string,
      defaultBranch: string,
      currentBranch: string
    ): Promise<void> {
      const run = async (...args: string[]) => {
        const proc = Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" })
        await proc.exited
      }
      await run("init", "-b", defaultBranch)
      await run("config", "user.email", "test@example.com")
      await run("config", "user.name", "Test")
      await writeFile(join(dir, "init.txt"), "init")
      await run("add", ".")
      await run("commit", "-m", "init")
      if (currentBranch !== defaultBranch) {
        await run("checkout", "-b", currentBranch)
      }
    }

    async function runHookWithTrunkMode(
      cwd: string,
      filePath: string,
      trunkMode: boolean,
      defaultBranch = "main"
    ): Promise<HookResult> {
      const fakeHome = await tmp.create("swiz-trunk-home-")
      await mkdir(join(fakeHome, ".swiz"), { recursive: true })
      // Global settings
      await writeFile(
        join(fakeHome, ".swiz", "settings.json"),
        JSON.stringify({ sandboxedEdits: true, autoContinue: false, pushGate: false, sessions: {} })
      )
      // Project settings with trunk mode
      await mkdir(join(cwd, ".swiz"), { recursive: true })
      await writeFile(
        join(cwd, ".swiz", "config.json"),
        JSON.stringify(trunkMode ? { trunkMode: true, defaultBranch } : {})
      )

      const payload = {
        tool_name: "Edit",
        cwd,
        tool_input: { file_path: filePath },
      }

      const fakeTmpDir = join(fakeHome, "tmp")
      await mkdir(fakeTmpDir, { recursive: true })

      return await runHookInProcess(HOOK, payload, {
        env: neutralAgentEnv({
          HOME: fakeHome,
          TMPDIR: fakeTmpDir,
          SWIZ_DAEMON_PORT: "19999",
        }),
      })
    }

    test("allows edits on non-default branch when trunk mode is enabled but warns with context", async () => {
      const cwd = await createTempDir()
      await initGitRepoWithBranch(cwd, "main", "feature-branch")

      const result = await runHookWithTrunkMode(cwd, join(cwd, "src", "app.ts"), true)
      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
      expect(hso?.permissionDecision).toBe("allow")
      const sysMsg = String(result.json?.systemMessage)
      expect(sysMsg).toContain("Trunk mode is enabled")
      expect(sysMsg).toContain("feature-branch")
      expect(sysMsg).toContain("main")
    })

    test("allows edits on default branch when trunk mode is enabled", async () => {
      const cwd = await createTempDir()
      await initGitRepoWithBranch(cwd, "main", "main")

      const result = await runHookWithTrunkMode(cwd, join(cwd, "src", "app.ts"), true)
      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
      expect(hso?.permissionDecision).toBe("allow")
    })

    test("allows edits on non-default branch when trunk mode is disabled", async () => {
      const cwd = await createTempDir()
      await initGitRepoWithBranch(cwd, "main", "feature-branch")

      const result = await runHookWithTrunkMode(cwd, join(cwd, "src", "app.ts"), false)
      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
      expect(hso?.permissionDecision).toBe("allow")
    })
  })

  describe("swiz config file protection", () => {
    test("blocks Edit to .swiz/config.json within cwd when sandbox is enabled", async () => {
      const cwd = await createTempDir()
      const result = await runHook(cwd, "Edit", join(cwd, ".swiz", "config.json"))
      expect(result.exitCode).toBe(0)
      const decision = (result.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision
      expect(decision).toBe("deny")
    })

    test("blocks Write to .swiz/config.json within cwd when sandbox is enabled", async () => {
      const cwd = await createTempDir()
      const result = await runHook(cwd, "Write", join(cwd, ".swiz", "config.json"))
      expect(result.exitCode).toBe(0)
      const decision = (result.json?.hookSpecificOutput as Record<string, any>)?.permissionDecision
      expect(decision).toBe("deny")
    })

    test("allows .swiz/config.json edits when sandboxedEdits is disabled", async () => {
      const cwd = await createTempDir()
      const result = await runHook(cwd, "Edit", join(cwd, ".swiz", "config.json"), {
        sandboxedEdits: false,
      })
      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any> | undefined
      expect(hso?.permissionDecision).toBe("allow")
    })
  })
})
