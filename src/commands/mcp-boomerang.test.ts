import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { mcpToolResultSchema, runMcpTool } from "../mcp-tool-core.ts"
import { acquireEnvLock, releaseEnvLockFn, useTempDir } from "../utils/test-utils.ts"
import { handleMcpToolRoute } from "./daemon/mcp-tool-routes.ts"
import { executeMcpTool, registerBoomerangTool, resetMcpToolDaemonBackoff } from "./mcp.ts"

const tmp = useTempDir("swiz-mcp-boomerang-")
let cwd: string
let originalNoDaemon: string | undefined
let spawn: ReturnType<typeof spyOn<typeof Bun, "spawn">>
let spawnSync: ReturnType<typeof spyOn<typeof Bun, "spawnSync">>
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>

beforeEach(async () => {
  await acquireEnvLock()
  cwd = await tmp.create()
  originalNoDaemon = process.env.SWIZ_NO_DAEMON
  delete process.env.SWIZ_NO_DAEMON
  resetMcpToolDaemonBackoff()
  spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("MCP must not execute commands")
  })
  spawnSync = spyOn(Bun, "spawnSync").mockImplementation(() => {
    throw new Error("MCP must not execute commands")
  })
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("Daemon unavailable")
      },
      { preconnect: () => {} }
    )
  )
})

afterEach(() => {
  spawn.mockRestore()
  spawnSync.mockRestore()
  fetchSpy.mockRestore()
  if (originalNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
  else process.env.SWIZ_NO_DAEMON = originalNoDaemon
  resetMcpToolDaemonBackoff()
  releaseEnvLockFn()
})

function request(input: object, project = cwd): Request {
  return new Request("http://localhost/mcp/tool", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "SwizBoomerang", input, cwd: project }),
  })
}

describe("SwizBoomerang MCP boundary", () => {
  test("daemon and fallback prepare without executing or granting approval", async () => {
    const input = { command: ["/bin/echo", "hello"], timeoutSeconds: 15 }
    const route = mcpToolResultSchema.parse(await (await handleMcpToolRoute(request(input))).json())
    expect(route.isError).toBeUndefined()
    expect(route.structuredContent?.boomerang).toMatchObject({
      state: "prepared",
      command: input.command,
      timeoutSeconds: 15,
    })
    expect(route.structuredContent?.summary).toContain("not executed")
    const fallback = await executeMcpTool("SwizBoomerang", input, cwd)
    expect(fallback.structuredContent?.boomerang?.state).toBe("prepared")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(spawn).not.toHaveBeenCalled()
    expect(spawnSync).not.toHaveBeenCalled()
  })

  test.each([
    { action: "execute", command: ["/bin/echo"] },
    { command: ["/bin/echo"], approved: true },
    { command: ["/bin/echo"], sandbox_permissions: "require_escalated" },
    { action: "collect", requestId: "../../receipt" },
  ])("the host daemon rejects execution or forged permission fields: %j", async (input) => {
    const result = await (await handleMcpToolRoute(request(input))).json()
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("SwizBoomerang failed:")
    expect(spawn).not.toHaveBeenCalled()
  })

  test("does not default to a shared root project", async () => {
    const result = await (await handleMcpToolRoute(request({ command: ["/bin/echo"] }, "/"))).json()
    expect(result.isError).toBe(true)
    expect(spawn).not.toHaveBeenCalled()
  })

  test("collect reports pending instead of pretending a prepared command ran", async () => {
    const result = await runMcpTool(
      "SwizBoomerang",
      { action: "collect", requestId: crypto.randomUUID() },
      cwd
    )
    expect(result.structuredContent?.boomerang?.state).toBe("pending")
    expect(result.content[0]?.text).toContain("do not launch a duplicate")
    expect(spawn).not.toHaveBeenCalled()
  })

  test("registers the actual prepare/collect tool over the MCP protocol", async () => {
    process.env.SWIZ_NO_DAEMON = "1"
    const server = new McpServer({ name: "swiz-test", version: "0" })
    const client = new Client({ name: "test", version: "0" })
    registerBoomerangTool(server, cwd)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name)).toEqual(["SwizBoomerang"])
      expect(tools[0]?.annotations?.readOnlyHint).toBe(true)
      const result = await client.callTool({
        name: "SwizBoomerang",
        arguments: { command: ["/bin/echo", "round trip"] },
      })
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toMatchObject({
        boomerang: { state: "prepared", command: ["/bin/echo", "round trip"] },
      })
      expect(spawn).not.toHaveBeenCalled()
      const invalid = await client.callTool({
        name: "SwizBoomerang",
        arguments: { action: "execute", command: ["/bin/echo"] },
      })
      expect(invalid.isError).toBe(true)
    } finally {
      await client.close()
      await server.close()
    }
  })
})
