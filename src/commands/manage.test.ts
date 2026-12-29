import { describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCommandInProcess } from "../utils/test-utils.ts"
import { manageCommand, parseManageArgs } from "./manage.ts"
import { readMcpFile } from "./mcp-config.ts"

const DESKTOP_CONFIG_SUBPATH = join(
  "Library",
  "Application Support",
  "Claude",
  "claude_desktop_config.json"
)

async function makeTempHome(prefix = "swiz-manage-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

async function runManage(
  args: string[],
  home: string,
  cwd?: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return runCommandInProcess(manageCommand, args, {
    commandOptions: {
      cwd: cwd ?? home,
      home,
      which: (command) => `/mock/bin/${command}`,
    },
    env: { HOME: home },
  })
}

describe("parseManageArgs", () => {
  it("parses list defaults to all agents including claude-desktop and windsurf", () => {
    const parsed = parseManageArgs(["mcp", "list"])
    expect(parsed.action).toBe("list")
    expect(parsed.targetAgents).toEqual([
      "antigravity",
      "codex",
      "cursor",
      "claude",
      "claude-desktop",
      "gemini",
      "junie",
      "ai",
      "windsurf",
    ])
  })

  it("parses install and uninstall actions", () => {
    const install = parseManageArgs(["mcp", "install", "--windsurf"])
    expect(install.action).toBe("install")
    expect(install.targetAgents).toEqual(["windsurf"])

    const uninstall = parseManageArgs(["mcp", "uninstall", "--windsurf", "--dry-run"])
    expect(uninstall.action).toBe("uninstall")
    expect(uninstall.targetAgents).toEqual(["windsurf"])
    expect(uninstall.dryRun).toBe(true)
  })

  it("parses --claude-desktop flag", () => {
    const parsed = parseManageArgs(["mcp", "list", "--claude-desktop"])
    expect(parsed.targetAgents).toEqual(["claude-desktop"])
  })

  it.each(["constructor", "__proto__"])(
    "treats Object prototype name %s as an MCP server name",
    (name) => {
      const parsed = parseManageArgs(["mcp", "show", name, "--cursor"])
      expect(parsed.name).toBe(name)
      expect(parsed.targetAgents).toEqual(["cursor"])
    }
  )

  it("parses merge action with --from flag", () => {
    const parsed = parseManageArgs(["mcp", "merge", "--from", "ai", "--junie"])
    expect(parsed.action).toBe("merge")
    expect(parsed.sourceAgents).toEqual(["ai"])
    expect(parsed.targetAgents).toEqual(["junie"])
  })

  it("parses add with command/arg/env", () => {
    const parsed = parseManageArgs([
      "mcp",
      "add",
      "figma",
      "--command",
      "npx",
      "--arg",
      "-y",
      "--arg",
      "server-figma",
      "--env",
      "FIGMA_TOKEN=test",
      "--cursor",
    ])
    expect(parsed.action).toBe("add")
    expect(parsed.name).toBe("figma")
    expect(parsed.command).toBe("npx")
    expect(parsed.args).toEqual(["-y", "server-figma"])
    expect(parsed.env).toEqual({ FIGMA_TOKEN: "test" })
    expect(parsed.targetAgents).toEqual(["cursor"])
  })
})

describe("manage mcp command", () => {
  it.each([false, true])(
    "adds and replaces remote JSON/TOML entries (project=%s)",
    async (project) => {
      const home = await makeTempHome()
      const cwd = await makeTempHome()
      const base = project ? cwd : home
      const targets = ["--cursor", "--agy", "--codex"]
      const scope = project ? ["--project"] : []
      const args = ["mcp", "add", "remote", ...targets, ...scope]
      expect(
        (
          await runManage(
            [...args, "--command", "bun", "--arg", "old", "--env", "OLD=yes"],
            home,
            cwd
          )
        ).exitCode
      ).toBe(0)
      const url = "https://example.com/mcp?region=eu"
      expect((await runManage([...args, "--url", url], home, cwd)).exitCode).toBe(0)
      const paths = [
        [join(base, ".cursor", "mcp.json"), "url"],
        [join(base, ".codex", "config.toml"), "url"],
        [
          project
            ? join(base, ".agents", "mcp_config.json")
            : join(base, ".gemini", "config", "mcp_config.json"),
          "serverUrl",
        ],
      ]
      for (const [path, key] of paths) {
        expect((await readMcpFile(path!)).mcpServers?.remote).toEqual({ [key!]: url })
      }
      expect((await runManage(["mcp", "validate", ...targets, ...scope], home, cwd)).exitCode).toBe(
        0
      )
      expect((await runManage(["mcp", "list", ...targets, ...scope], home, cwd)).stdout).toContain(
        url
      )
      expect((await runManage([...args, "--command", "bun"], home, cwd)).exitCode).toBe(0)
      for (const [path] of paths)
        expect((await readMcpFile(path!)).mcpServers?.remote).toEqual({ command: "bun" })
    }
  )

  it.each([
    [],
    ["--url"],
    ["--url", "relative/path"],
    ["--url", "https://"],
    ["--url", "file:///etc/hosts"],
    ["--url", "https://example.com/mcp", "--command", "bun"],
    ["--url", "https://example.com/mcp", "--arg", "ignored"],
    ["--url", "https://example.com/mcp", "--env", "IGNORED=yes"],
  ])("rejects invalid transports before changing any files: %j", async (...transport) => {
    const home = await makeTempHome()
    const path = join(home, ".cursor", "mcp.json")
    await mkdir(join(home, ".cursor"), { recursive: true })
    const original = '{"mcpServers":{"keep":{"command":"bun"}}}\n'
    await Bun.write(path, original)
    const result = await runManage(
      ["mcp", "add", "remote", "--cursor", "--codex", ...transport],
      home
    )
    expect(result.exitCode).toBe(1)
    expect(await Bun.file(path).text()).toBe(original)
    expect(await Bun.file(join(home, ".codex", "config.toml")).exists()).toBe(false)
  })

  it("adds and lists MCP servers for cursor", async () => {
    const home = await makeTempHome()
    const add = await runManage(
      [
        "mcp",
        "add",
        "figma",
        "--command",
        "npx",
        "--arg",
        "-y",
        "--arg",
        "@modelcontextprotocol/server-figma",
        "--env",
        "FIGMA_TOKEN=test-token",
        "--cursor",
      ],
      home
    )
    expect(add.exitCode).toBe(0)
    expect(add.stdout).toContain('Added "figma"')

    const configPath = join(home, ".cursor", "mcp.json")
    const jsonText = await readFile(configPath, "utf-8")
    const json = JSON.parse(jsonText) as {
      mcpServers?: Record<
        string,
        { command?: string; args?: string[]; env?: Record<string, string> }
      >
    }
    expect(json.mcpServers?.figma?.command).toBe("npx")
    expect(json.mcpServers?.figma?.args).toEqual(["-y", "@modelcontextprotocol/server-figma"])
    expect(json.mcpServers?.figma?.env).toEqual({ FIGMA_TOKEN: "test-token" })

    const list = await runManage(["mcp", "list", "--cursor"], home)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Cursor")
    expect(list.stdout).toContain("figma: npx")
  })

  it("removes MCP server entry", async () => {
    const home = await makeTempHome()
    const cursorDir = join(home, ".cursor")
    await mkdir(cursorDir, { recursive: true })
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          figma: { command: "npx", args: ["-y", "@modelcontextprotocol/server-figma"] },
        },
      })
    )

    const remove = await runManage(["mcp", "remove", "figma", "--cursor"], home)
    expect(remove.exitCode).toBe(0)
    expect(remove.stdout).toContain('Removed "figma"')

    const jsonText = await readFile(join(cursorDir, "mcp.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, any> }
    expect(json.mcpServers).toEqual({})
  })

  it("validate reports malformed server definitions", async () => {
    const home = await makeTempHome()
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          bad: { args: ["-y"] },
        },
      })
    )

    const result = await runManage(["mcp", "validate", "--claude"], home)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("missing a non-empty command")
    expect(result.stderr).toContain("MCP validation failed")
  })

  it("validate succeeds with valid config", async () => {
    const home = await makeTempHome()
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          figma: { command: "/usr/bin/env", args: ["bash", "-lc", "echo ok"] },
        },
      })
    )

    const result = await runManage(["mcp", "validate", "--claude"], home)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("MCP validation passed")
  })

  it("merges MCP servers from one agent to another", async () => {
    const home = await makeTempHome()
    const aiDir = join(home, ".ai", "mcp")
    const junieDir = join(home, ".junie", "mcp")
    await mkdir(aiDir, { recursive: true })
    await mkdir(junieDir, { recursive: true })

    await writeFile(
      join(aiDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          serverA: { command: "cmdA" },
          serverB: { command: "cmdB" },
        },
      })
    )
    await writeFile(
      join(junieDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          serverC: { command: "cmdC" },
        },
      })
    )

    const merge = await runManage(["mcp", "merge", "--from", "ai", "--junie"], home)
    expect(merge.exitCode).toBe(0)
    expect(merge.stdout).toContain("Merged 2 new and 0 updated servers into Junie")

    const junieJson = JSON.parse(await readFile(join(junieDir, "mcp.json"), "utf-8"))
    expect(junieJson.mcpServers.serverA.command).toBe("cmdA")
    expect(junieJson.mcpServers.serverB.command).toBe("cmdB")
    expect(junieJson.mcpServers.serverC.command).toBe("cmdC")
  })

  it("merges all agents into a specific target", async () => {
    const home = await makeTempHome()
    const aiDir = join(home, ".ai", "mcp")
    const junieDir = join(home, ".junie", "mcp")
    const cursorDir = join(home, ".cursor")
    await mkdir(aiDir, { recursive: true })
    await mkdir(junieDir, { recursive: true })
    await mkdir(cursorDir, { recursive: true })

    await writeFile(
      join(aiDir, "mcp.json"),
      JSON.stringify({ mcpServers: { aiS: { command: "aiC" } } })
    )
    await writeFile(
      join(junieDir, "mcp.json"),
      JSON.stringify({ mcpServers: { juS: { command: "juC" } } })
    )
    await writeFile(join(cursorDir, "mcp.json"), JSON.stringify({ mcpServers: {} }))

    const merge = await runManage(["mcp", "merge", "--from", "all", "--cursor"], home)
    expect(merge.exitCode).toBe(0)
    expect(merge.stdout).toContain("Merged 2 new and 0 updated servers into Cursor")

    const cursorJson = JSON.parse(await readFile(join(cursorDir, "mcp.json"), "utf-8"))
    expect(cursorJson.mcpServers.aiS.command).toBe("aiC")
    expect(cursorJson.mcpServers.juS.command).toBe("juC")
  })
})

describe("manage mcp --project (cursor: .cursor/mcp.json)", () => {
  it("adds and lists MCP servers in project .cursor/mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-cursor-"))
    const add = await runManage(
      [
        "mcp",
        "add",
        "my-server",
        "--command",
        "npx",
        "--arg",
        "server-pkg",
        "--cursor",
        "--project",
      ],
      home,
      projectDir
    )
    expect(add.exitCode).toBe(0)
    expect(add.stdout).toContain('Added "my-server"')

    const configPath = join(projectDir, ".cursor", "mcp.json")
    const jsonText = await readFile(configPath, "utf-8")
    const json = JSON.parse(jsonText) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>
    }
    expect(json.mcpServers?.["my-server"]?.command).toBe("npx")
    expect(json.mcpServers?.["my-server"]?.args).toEqual(["server-pkg"])

    const list = await runManage(["mcp", "list", "--cursor", "--project"], home, projectDir)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Cursor (project)")
    expect(list.stdout).toContain("my-server: npx")
  })

  it("removes MCP server from project .cursor/mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-cursor-rm-"))
    const cursorDir = join(projectDir, ".cursor")
    await mkdir(cursorDir, { recursive: true })
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({ mcpServers: { figma: { command: "npx" } } })
    )

    const remove = await runManage(
      ["mcp", "remove", "figma", "--cursor", "--project"],
      home,
      projectDir
    )
    expect(remove.exitCode).toBe(0)
    expect(remove.stdout).toContain('Removed "figma"')

    const jsonText = await readFile(join(cursorDir, "mcp.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, any> }
    expect(json.mcpServers).toEqual({})
  })

  it("validate reports malformed server in project .cursor/mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-cursor-val-"))
    const cursorDir = join(projectDir, ".cursor")
    await mkdir(cursorDir, { recursive: true })
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({ mcpServers: { bad: { args: ["-y"] } } })
    )

    const result = await runManage(["mcp", "validate", "--cursor", "--project"], home, projectDir)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("missing a non-empty command")
  })
})

describe("manage mcp --project (claude: .mcp.json)", () => {
  it("adds and lists MCP servers in project .mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-mcp-"))
    const add = await runManage(
      [
        "mcp",
        "add",
        "context7",
        "--command",
        "npx",
        "--arg",
        "context7-server",
        "--claude",
        "--project",
      ],
      home,
      projectDir
    )
    expect(add.exitCode).toBe(0)
    expect(add.stdout).toContain('Added "context7"')

    const jsonText = await readFile(join(projectDir, ".mcp.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, { command?: string }> }
    expect(json.mcpServers?.context7?.command).toBe("npx")

    const list = await runManage(["mcp", "list", "--claude", "--project"], home, projectDir)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Claude Code (project)")
    expect(list.stdout).toContain("context7: npx")
  })

  it("removes MCP server from project .mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-mcp-rm-"))
    await writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { context7: { command: "npx" } } })
    )

    const remove = await runManage(
      ["mcp", "remove", "context7", "--claude", "--project"],
      home,
      projectDir
    )
    expect(remove.exitCode).toBe(0)
    expect(remove.stdout).toContain('Removed "context7"')

    const jsonText = await readFile(join(projectDir, ".mcp.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, any> }
    expect(json.mcpServers).toEqual({})
  })
})

describe("manage mcp --project (gemini/vscode: .vscode/mcp.json)", () => {
  it("adds and lists MCP servers in project .vscode/mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-vscode-"))
    const add = await runManage(
      ["mcp", "add", "vscode-server", "--command", "node", "--gemini", "--project"],
      home,
      projectDir
    )
    expect(add.exitCode).toBe(0)
    expect(add.stdout).toContain('Added "vscode-server"')

    const jsonText = await readFile(join(projectDir, ".vscode", "mcp.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, { command?: string }> }
    expect(json.mcpServers?.["vscode-server"]?.command).toBe("node")

    const list = await runManage(["mcp", "list", "--gemini", "--project"], home, projectDir)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("VS Code / Gemini (project)")
    expect(list.stdout).toContain("vscode-server: node")
  })

  it("validate succeeds for valid project .vscode/mcp.json", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-vscode-val-"))
    const vscodeDir = join(projectDir, ".vscode")
    await mkdir(vscodeDir, { recursive: true })
    await writeFile(
      join(vscodeDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { myserver: { command: "/usr/bin/env", args: ["echo", "ok"] } },
      })
    )

    const result = await runManage(["mcp", "validate", "--gemini", "--project"], home, projectDir)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("MCP validation passed")
  })
})

describe("manage mcp --project (global behavior unchanged)", () => {
  it("global list still uses HOME-backed paths when no --project flag", async () => {
    const home = await makeTempHome()
    const projectDir = await mkdtemp(join(tmpdir(), "swiz-project-global-check-"))
    const cursorDir = join(home, ".cursor")
    await mkdir(cursorDir, { recursive: true })
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({ mcpServers: { global_server: { command: "npx" } } })
    )

    const list = await runManage(["mcp", "list", "--cursor"], home, projectDir)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("global_server: npx")
    // Path shown should be in home, not projectDir
    expect(list.stdout).toContain(home)
  })
})

describe("manage mcp --claude-desktop (global Claude Desktop config)", () => {
  it("resolves path to Library/Application Support/Claude/claude_desktop_config.json", async () => {
    const home = await makeTempHome()
    const list = await runManage(["mcp", "list", "--claude-desktop"], home)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Claude Desktop")
    expect(list.stdout).toContain(join(home, DESKTOP_CONFIG_SUBPATH))
  })

  it("adds and lists MCP servers in Claude Desktop config", async () => {
    const home = await makeTempHome()
    const add = await runManage(
      ["mcp", "add", "magic-ui", "--command", "npx", "--claude-desktop"],
      home
    )
    expect(add.exitCode).toBe(0)
    expect(add.stdout).toContain('Added "magic-ui"')
    expect(add.stdout).toContain("Claude Desktop")

    const configPath = join(home, DESKTOP_CONFIG_SUBPATH)
    const jsonText = await readFile(configPath, "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, { command?: string }> }
    expect(json.mcpServers?.["magic-ui"]?.command).toBe("npx")

    const list = await runManage(["mcp", "list", "--claude-desktop"], home)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Claude Desktop")
    expect(list.stdout).toContain("magic-ui: npx")
  })

  it("removes MCP server from Claude Desktop config", async () => {
    const home = await makeTempHome()
    const desktopDir = join(home, "Library", "Application Support", "Claude")
    await mkdir(desktopDir, { recursive: true })
    await writeFile(
      join(desktopDir, "claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { "magic-ui": { command: "npx" } } })
    )

    const remove = await runManage(["mcp", "remove", "magic-ui", "--claude-desktop"], home)
    expect(remove.exitCode).toBe(0)
    expect(remove.stdout).toContain('Removed "magic-ui"')

    const jsonText = await readFile(join(desktopDir, "claude_desktop_config.json"), "utf-8")
    const json = JSON.parse(jsonText) as { mcpServers?: Record<string, any> }
    expect(json.mcpServers).toEqual({})
  })

  it("validate reports malformed server in Claude Desktop config", async () => {
    const home = await makeTempHome()
    const desktopDir = join(home, "Library", "Application Support", "Claude")
    await mkdir(desktopDir, { recursive: true })
    await writeFile(
      join(desktopDir, "claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { bad: { args: ["-y"] } } })
    )

    const result = await runManage(["mcp", "validate", "--claude-desktop"], home)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("missing a non-empty command")
  })

  it("validate succeeds with valid Claude Desktop config", async () => {
    const home = await makeTempHome()
    const desktopDir = join(home, "Library", "Application Support", "Claude")
    await mkdir(desktopDir, { recursive: true })
    await writeFile(
      join(desktopDir, "claude_desktop_config.json"),
      JSON.stringify({
        mcpServers: { "my-server": { command: "/usr/bin/env", args: ["echo", "ok"] } },
      })
    )

    const result = await runManage(["mcp", "validate", "--claude-desktop"], home)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("MCP validation passed")
  })

  it("existing Claude Code --claude behavior unchanged", async () => {
    const home = await makeTempHome()
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "code-server": { command: "node" } } })
    )

    const list = await runManage(["mcp", "list", "--claude"], home)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("Claude Code")
    expect(list.stdout).toContain(join(home, ".claude.json"))
    expect(list.stdout).toContain("code-server: node")
  })

  it("mcp install and uninstall registers and removes swiz across target agents", async () => {
    const home = await makeTempHome()
    const windsurfPath = join(home, ".codeium", "windsurf", "mcp_config.json")

    // Dry-run install
    const dryInstall = await runManage(["mcp", "install", "--windsurf", "--dry-run"], home)
    expect(dryInstall.exitCode).toBe(0)
    expect(dryInstall.stdout).toContain("+ (would register) Windsurf")
    expect(await Bun.file(windsurfPath).exists()).toBe(false)

    // Real install
    const install = await runManage(["mcp", "install", "--windsurf"], home)
    expect(install.exitCode).toBe(0)
    expect(install.stdout).toContain("✓ Windsurf")
    expect(await Bun.file(windsurfPath).exists()).toBe(true)
    const json = await (await Bun.file(windsurfPath)).json()
    expect(json.mcpServers.swiz).toEqual({ command: "swiz", args: ["mcp"] })

    // Second install no-ops (already registered)
    const secondInstall = await runManage(["mcp", "install", "--windsurf"], home)
    expect(secondInstall.exitCode).toBe(0)
    expect(secondInstall.stdout).toContain("(already registered)")

    // Real uninstall
    const uninstall = await runManage(["mcp", "uninstall", "--windsurf"], home)
    expect(uninstall.exitCode).toBe(0)
    expect(uninstall.stdout).toContain("✗ Windsurf")
    const afterUninstall = await (await Bun.file(windsurfPath)).json()
    expect(afterUninstall.mcpServers.swiz).toBeUndefined()
  })
})
