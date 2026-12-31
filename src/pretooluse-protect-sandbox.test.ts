import { describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pretoolUseProtectSandbox, {
  isSandboxDisableCommand,
} from "../hooks/pretooluse-protect-sandbox.ts"
import {
  isProtectedTaskStoragePath,
  isProtectedTaskStoragePathResolved,
  isSafeReadOnlyShellCommand,
} from "../hooks/sandbox-path-utils.ts"
import { acquireEnvLock, releaseEnvLockFn } from "./utils/test-utils.ts"

describe("isSandboxDisableCommand", () => {
  // ── disable subcommand ────────────────────────────────────────────────────

  it("blocks: swiz settings disable sandboxed-edits", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxed-edits")).toBe(true)
  })

  it("blocks: swiz settings disable sandboxededits", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxededits")).toBe(true)
  })

  it("blocks: swiz settings disable sandboxed_edits", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxed_edits")).toBe(true)
  })

  it("blocks: swiz settings disable sandboxedEdits", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxedEdits")).toBe(true)
  })

  // ── set … false path ──────────────────────────────────────────────────────

  it("blocks: swiz settings set sandboxed-edits false", () => {
    expect(isSandboxDisableCommand("swiz settings set sandboxed-edits false")).toBe(true)
  })

  it("blocks: swiz settings set sandboxededits false", () => {
    expect(isSandboxDisableCommand("swiz settings set sandboxededits false")).toBe(true)
  })

  it("blocks: swiz settings set sandboxed_edits false", () => {
    expect(isSandboxDisableCommand("swiz settings set sandboxed_edits false")).toBe(true)
  })

  it("blocks: swiz settings set sandboxedEdits false", () => {
    expect(isSandboxDisableCommand("swiz settings set sandboxedEdits false")).toBe(true)
  })

  // ── extra whitespace / flags ──────────────────────────────────────────────

  it("blocks command with trailing whitespace", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxed-edits  ")).toBe(true)
  })

  it("blocks command embedded in a longer script", () => {
    expect(isSandboxDisableCommand("swiz settings disable sandboxed-edits && echo done")).toBe(true)
  })

  // ── allowed commands ──────────────────────────────────────────────────────

  it("allows: swiz settings disable other-setting", () => {
    expect(isSandboxDisableCommand("swiz settings disable other-setting")).toBe(false)
  })

  it("allows: swiz settings enable sandboxed-edits", () => {
    expect(isSandboxDisableCommand("swiz settings enable sandboxed-edits")).toBe(false)
  })

  it("allows: swiz settings set sandboxed-edits true", () => {
    expect(isSandboxDisableCommand("swiz settings set sandboxed-edits true")).toBe(false)
  })

  it("allows: unrelated bash command", () => {
    expect(isSandboxDisableCommand("git status")).toBe(false)
  })

  it("allows: empty string", () => {
    expect(isSandboxDisableCommand("")).toBe(false)
  })
})

describe("isSafeReadOnlyShellCommand", () => {
  it("allows simple read-only inspection commands", () => {
    expect(isSafeReadOnlyShellCommand("cat ~/.swiz/settings.json")).toBe(true)
    expect(isSafeReadOnlyShellCommand("head -n 20 ~/.swiz/settings.json")).toBe(true)
    expect(isSafeReadOnlyShellCommand("tail -n 20 ~/.swiz/settings.json")).toBe(true)
    expect(isSafeReadOnlyShellCommand("grep foo ~/.swiz/settings.json | head -n 5")).toBe(true)
    expect(isSafeReadOnlyShellCommand("sed -n '1,10p' ~/.swiz/settings.json")).toBe(true)
    expect(isSafeReadOnlyShellCommand("rg foo ~/.swiz/settings.json")).toBe(true)
    expect(
      isSafeReadOnlyShellCommand(
        "awk 'NR>=251 && NR<=450 {print}' ~/.agents/skills/work-on-issue/SKILL.md"
      )
    ).toBe(true)
  })

  it("rejects awk execution and write-capable programs", () => {
    expect(
      isSafeReadOnlyShellCommand(
        "awk '{print > \"~/.agents/skills/work-on-issue/SKILL.md\"}' " +
          "~/.agents/skills/work-on-issue/SKILL.md"
      )
    ).toBe(false)
    expect(
      isSafeReadOnlyShellCommand(
        "awk 'BEGIN { system(\"touch /tmp/pwned\") } { print }' " +
          "~/.agents/skills/work-on-issue/SKILL.md"
      )
    ).toBe(false)
    expect(
      isSafeReadOnlyShellCommand(
        "awk -f ~/.agents/skills/work-on-issue/scripts/filter.awk " +
          "~/.agents/skills/work-on-issue/SKILL.md"
      )
    ).toBe(false)
  })

  it("allows && chains when every command remains read-only", () => {
    expect(
      isSafeReadOnlyShellCommand("ls -la ~/.agents && rg --files ~/.agents | head -n 40")
    ).toBe(true)
    expect(isSafeReadOnlyShellCommand("cat ~/.agents/AGENTS.md && head ~/.agents/README.md")).toBe(
      true
    )
  })

  it("allows semicolon chains when every command remains read-only", () => {
    expect(
      isSafeReadOnlyShellCommand(
        "wc -l ~/.agents/skills/example/one.md ~/.agents/skills/example/two.md; " +
          "find ~/.agents/skills/example/presets -maxdepth 1 -type f -print; " +
          "sed -n '1,320p' ~/.agents/skills/example/one.md"
      )
    ).toBe(true)
    expect(isSafeReadOnlyShellCommand("cat ~/.agents/AGENTS.md; head ~/.agents/README.md")).toBe(
      true
    )
  })

  it("rejects write-capable find actions", () => {
    expect(isSafeReadOnlyShellCommand("find ~/.agents/skills -type f -delete")).toBe(false)
    expect(isSafeReadOnlyShellCommand("find ~/.agents/skills -type f -exec echo {} +")).toBe(false)
    expect(
      isSafeReadOnlyShellCommand("find ~/.agents/skills -type f -fprint /tmp/skills.txt")
    ).toBe(false)
  })

  it("rejects unsafe chaining, redirects, and command substitution", () => {
    expect(isSafeReadOnlyShellCommand("cat ~/.swiz/settings.json && echo done")).toBe(false)
    expect(isSafeReadOnlyShellCommand("cat ~/.agents/AGENTS.md; echo done")).toBe(false)
    expect(isSafeReadOnlyShellCommand("cat ~/.agents/AGENTS.md || head ~/.agents/README.md")).toBe(
      false
    )
    expect(isSafeReadOnlyShellCommand("cat ~/.swiz/settings.json > /tmp/out")).toBe(false)
    expect(isSafeReadOnlyShellCommand("sed -i 's/foo/bar/' ~/.swiz/settings.json")).toBe(false)
    expect(isSafeReadOnlyShellCommand('cat $(printf "%s" "$HOME")/.swiz/settings.json')).toBe(false)
  })

  it("allows benign stderr/null redirections on read-only commands", () => {
    expect(isSafeReadOnlyShellCommand("ls -la ~/.gemini 2>&1 | head -50")).toBe(true)
    expect(isSafeReadOnlyShellCommand("ls -la ~/.gemini 2>/dev/null")).toBe(true)
    expect(isSafeReadOnlyShellCommand("rg --files ~/.gemini 2>/dev/null | head -100")).toBe(true)
    expect(isSafeReadOnlyShellCommand("cat ~/.swiz/settings.json 2>&1")).toBe(true)
    expect(isSafeReadOnlyShellCommand("ls ~/.gemini &>/dev/null")).toBe(true)
  })

  it("still rejects redirects that write to real files", () => {
    expect(isSafeReadOnlyShellCommand("ls -la ~/.gemini > /tmp/out")).toBe(false)
    expect(isSafeReadOnlyShellCommand("cat ~/.swiz/settings.json 2>/tmp/err")).toBe(false)
  })
})

describe("pretooluse-protect-sandbox hidden-home exceptions", () => {
  async function runSandboxHook(home: string, command: string, cwd = join(home, "project")) {
    await acquireEnvLock()
    const previousHome = process.env.HOME
    process.env.HOME = home
    try {
      return await pretoolUseProtectSandbox.run({
        cwd,
        tool_name: "Bash",
        tool_input: { command },
      })
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME
      } else {
        process.env.HOME = previousHome
      }
      releaseEnvLockFn()
    }
  }

  it("allows jq aggregation of the exact hook log", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-log-analysis-"))
    try {
      await mkdir(join(home, ".swiz"))
      await Bun.write(join(home, ".swiz", "hook-logs.jsonl"), "{}\n")
      for (const path of [
        "~/.swiz/hook-logs.jsonl",
        '"$HOME/.swiz/hook-logs.jsonl"',
        `'${join(home, ".swiz", "hook-logs.jsonl")}'`,
      ]) {
        const result = await runSandboxHook(
          home,
          `jq -sc '[.[] | select(.kind == "dispatch")] | length' ${path}`
        )
        expect(result).toEqual({})
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("keeps hook-log writes and other hidden files blocked", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-log-analysis-"))
    try {
      const log = "~/.swiz/hook-logs.jsonl"
      for (const command of [
        `jq '.' ${log} > ${log}`,
        `jq '.' ${log}; touch ${log}`,
        `jq '.' ${log} && touch ${log}`,
        `jq '.' ${log} | tee ${log}`,
        `jq '.' ${log} &`,
        `jq\n'.' ${log}`,
        `jq -f ${log} ${log}`,
        `jq --rawfile other ~/.swiz/settings.json '.' ${log}`,
        `jq '.' ${log} ~/.swiz/settings.json`,
        `jq 'include "other"; .' ${log}`,
        `jq '.' ${log}.bak`,
        `jq '.' ${log}/nested`,
        "jq '.' ~/.swiz/settings.json",
        "jq '.' ~/.claude/tasks/session/1.json",
        `bun -e 'await Bun.write("${join(home, ".swiz", "hook-logs.jsonl")}", "")'`,
      ]) {
        const result = await runSandboxHook(home, command)
        expect(JSON.stringify(result), command).toContain('"permissionDecision":"deny"')
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("does not allow a hook-log symlink to another hidden file", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-log-analysis-"))
    try {
      await mkdir(join(home, ".swiz"))
      await Bun.write(join(home, ".swiz", "settings.json"), "{}")
      await symlink("settings.json", join(home, ".swiz", "hook-logs.jsonl"))
      const result = await runSandboxHook(home, "jq '.' ~/.swiz/hook-logs.jsonl")
      expect(JSON.stringify(result)).toContain('"permissionDecision":"deny"')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("allows sourcing nvm from tilde paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-nvm-home-"))
    try {
      await mkdir(join(home, ".nvm"), { recursive: true })
      await writeFile(join(home, ".nvm", "nvm.sh"), "nvm() { :; }\n")
      await mkdir(join(home, "project"), { recursive: true })

      const result = await runSandboxHook(home, "source ~/.nvm/nvm.sh")

      expect(result).toEqual({})
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("allows dot-sourcing nvm from HOME paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-nvm-home-"))
    try {
      await mkdir(join(home, ".nvm"), { recursive: true })
      await writeFile(join(home, ".nvm", "nvm.sh"), "nvm() { :; }\n")
      await mkdir(join(home, "project"), { recursive: true })

      const result = await runSandboxHook(home, '. "$HOME/.nvm/nvm.sh"')

      expect(result).toEqual({})
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("continues blocking arbitrary hidden-home sourcing", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-hidden-home-"))
    try {
      await mkdir(join(home, ".swiz"), { recursive: true })
      await writeFile(join(home, ".swiz", "settings.json"), "{}")
      await mkdir(join(home, "project"), { recursive: true })

      const result = await runSandboxHook(home, "source ~/.swiz/settings.json")

      expect(JSON.stringify(result)).toContain('"permissionDecision":"deny"')
      expect(JSON.stringify(result)).toContain("Hidden home-directory path references")
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("allows shell access inside ~/.cache while blocking symlink escapes and traversal", async () => {
    const home = await mkdtemp(join(tmpdir(), "swiz-cache-home-"))
    try {
      await mkdir(join(home, ".cache", "basic_pitch"), { recursive: true })
      await mkdir(join(home, ".ssh"), { recursive: true })
      await writeFile(join(home, ".ssh", "config"), "Host example\n")
      await symlink(join(home, ".ssh"), join(home, ".cache", "escape"))
      await mkdir(join(home, "project"), { recursive: true })

      for (const command of [
        "ls -la ~/.cache/basic_pitch",
        "mkdir -p ~/.cache/basic_pitch && touch ~/.cache/basic_pitch/model.onnx",
        `touch ${join(home, ".cache", "basic_pitch", "weights.bin")}`,
      ]) {
        const allowed = await runSandboxHook(home, command)
        expect(allowed, command).toEqual({})
      }
      expect(
        await runSandboxHook(home, "touch model.onnx", join(home, ".cache", "basic_pitch"))
      ).toEqual({})

      for (const command of [
        "tee ~/.cache/escape/config",
        "tee ~/.cache/../.ssh/config",
        "tee ~/.cache-evil/file",
      ]) {
        const blocked = await runSandboxHook(home, command)
        expect(JSON.stringify(blocked), command).toContain('"permissionDecision":"deny"')
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("isProtectedTaskStoragePath", () => {
  it("matches agent task storage roots", () => {
    expect(isProtectedTaskStoragePath("/Users/dev/.claude/tasks/session/1.json")).toBe(true)
    expect(isProtectedTaskStoragePath("/Users/dev/.codex/tasks/session/1.json")).toBe(true)
    expect(isProtectedTaskStoragePath("/Users/dev/.Codex/tasks/session/1.json")).toBe(true)
  })

  it("does not match non-task hidden home paths", () => {
    expect(isProtectedTaskStoragePath("/Users/dev/.swiz/settings.json")).toBe(false)
    expect(isProtectedTaskStoragePath("/Users/dev/.claude/skills/commit/SKILL.md")).toBe(false)
  })
})

describe("isProtectedTaskStoragePathResolved", () => {
  it("keeps matching literal task paths via the sync fast path", async () => {
    expect(await isProtectedTaskStoragePathResolved("/Users/dev/.claude/tasks/1.json")).toBe(true)
    expect(await isProtectedTaskStoragePathResolved("~/.claude/tasks/1.json")).toBe(true)
  })

  it("returns false for empty input", async () => {
    expect(await isProtectedTaskStoragePathResolved("")).toBe(false)
  })

  it("resolves a symlink whose target is inside the tasks dir", async () => {
    const base = await mkdtemp(join(tmpdir(), "swiz-guard-"))
    try {
      const realTasks = join(base, ".claude", "tasks")
      await mkdir(realTasks, { recursive: true })
      await writeFile(join(realTasks, "1.json"), "{}")
      const link = join(base, "link")
      await symlink(realTasks, link)
      // The link path has no literal `.claude/tasks` segment; only realpath reveals it.
      expect(link.includes(".claude/tasks")).toBe(false)
      expect(await isProtectedTaskStoragePathResolved(join(link, "1.json"))).toBe(true)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it("does not match a symlink to an unrelated directory", async () => {
    const base = await mkdtemp(join(tmpdir(), "swiz-guard-"))
    try {
      const realDir = join(base, "data", "store")
      await mkdir(realDir, { recursive: true })
      const link = join(base, "link")
      await symlink(realDir, link)
      expect(await isProtectedTaskStoragePathResolved(join(link, "1.json"))).toBe(false)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
