import { afterAll, describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  executeMcpTool,
  resetMcpToolDaemonBackoff,
  setMcpFallbackOptionsForTest,
} from "../commands/mcp.ts"
import { runMcpTool } from "../mcp-tool-core.ts"
import { canonicalClaimPath } from "../session-file-claims.ts"
import { createDefaultTaskStore } from "../task-roots.ts"
import { useTempDir, withSandboxHome } from "../utils/test-utils.ts"
import { readAuditLog } from "./task-audit-verification.ts"
import { DuplicateTaskError } from "./task-collisions.ts"
import { projectStoreKey, readTaskStore } from "./task-repository.ts"
import {
  createTaskWithOutcome,
  IDEMPOTENT_CREATE_WINDOW_MS,
  mergeIntoTasks,
  updateStatus,
} from "./task-service.ts"

const tmp = useTempDir("swiz-task-create-idempotency-")
const clients: Client[] = []

afterAll(async () => {
  for (const client of clients) await client.close().catch(() => {})
})

function extractTaskId(text: string): string {
  return /(?:Created|Recovered) #(\S+)/.exec(text)?.[1] ?? ""
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n")
}

async function createIsolatedProject(): Promise<string> {
  return canonicalClaimPath(await tmp.create())
}

describe("TaskCreate concurrency and short-window idempotency (#993)", () => {
  test("two concurrent identical runMcpTool creates produce one task, one create audit entry, and no error", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const input = {
        subject: "File dispatch-timeout follow-up issues on GitHub",
        description: "Track remaining timeout follow-up items",
      }

      const [first, second] = await Promise.all([
        runMcpTool("TaskCreate", input, cwd),
        runMcpTool("TaskCreate", input, cwd),
      ])

      expect(first.isError).toBeUndefined()
      expect(second.isError).toBeUndefined()

      const firstId = extractTaskId(resultText(first))
      const secondId = extractTaskId(resultText(second))
      expect(firstId).not.toBe("")
      expect(secondId).toBe(firstId)

      const changedFlags = [
        first.structuredContent?.taskMutation?.changed,
        second.structuredContent?.taskMutation?.changed,
      ].sort()
      expect(changedFlags).toEqual([false, true])

      const storeKey = projectStoreKey(cwd)
      const tasks = await readTaskStore(storeKey)
      expect(tasks).toHaveLength(1)
      expect(tasks[0]?.id).toBe(firstId)

      const audit = await readAuditLog(storeKey.key, createDefaultTaskStore().tasksDir)
      expect(audit.filter((entry) => entry.action === "create")).toHaveLength(1)
    }))

  test("two concurrent identical creates over real swiz mcp stdio produce one task and both return it", async () => {
    const home = canonicalClaimPath(await tmp.create())
    const tempDir = canonicalClaimPath(await tmp.create())
    const cwd = join(home, "workspace")
    await mkdir(cwd, { recursive: true })

    const transport = new StdioClientTransport({
      command: "bun",
      args: [join(process.cwd(), "index.ts"), "mcp"],
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: tempDir,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
        AI_TEST_NO_BACKEND: "1",
      },
      stderr: "pipe",
    })
    const client = new Client({ name: "idempotency-e2e", version: "0" })
    clients.push(client)
    await client.connect(transport)

    const args = {
      subject: "File dispatch-timeout follow-up issues on GitHub",
      description: "Verify concurrent MCP create idempotency",
    }
    const [first, second] = await Promise.all([
      client.callTool({ name: "TaskCreate", arguments: args }),
      client.callTool({ name: "TaskCreate", arguments: args }),
    ])

    expect(first.isError).toBeUndefined()
    expect(second.isError).toBeUndefined()
    const firstId = extractTaskId(
      resultText(first as { content: Array<{ type: string; text?: string }> })
    )
    const secondId = extractTaskId(
      resultText(second as { content: Array<{ type: string; text?: string }> })
    )
    expect(firstId).not.toBe("")
    expect(secondId).toBe(firstId)

    const tasksDir = join(home, ".claude", "tasks")
    const storeKey = projectStoreKey(cwd)
    const tasks = await readTaskStore(storeKey, tasksDir)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.id).toBe(firstId)

    const audit = await readAuditLog(storeKey.key, tasksDir)
    expect(audit.filter((entry) => entry.action === "create")).toHaveLength(1)
  }, 30_000)

  test("daemon write followed by HTTP failure and in-process fallback never reports self-collision", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const input = {
        subject: "File dispatch-timeout follow-up issues on GitHub",
        description: "Daemon writes before failing to answer",
      }
      const server = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const body = (await req.json()) as {
            tool: "TaskCreate"
            input: Record<string, unknown>
            cwd: string
          }
          await runMcpTool(body.tool, body.input, body.cwd)
          return new Response("daemon interrupted after write", { status: 500 })
        },
      })
      const priorPort = process.env.SWIZ_DAEMON_PORT
      const priorNoDaemon = process.env.SWIZ_NO_DAEMON
      delete process.env.SWIZ_NO_DAEMON
      process.env.SWIZ_DAEMON_PORT = String(server.port)
      try {
        resetMcpToolDaemonBackoff()
        const result = await executeMcpTool("TaskCreate", input, cwd)
        expect(result.isError).toBeUndefined()
        const tasks = await readTaskStore(projectStoreKey(cwd))
        expect(tasks).toHaveLength(1)
        expect(extractTaskId(resultText(result))).toBe(tasks[0]!.id)
        const audit = await readAuditLog(
          projectStoreKey(cwd).key,
          createDefaultTaskStore().tasksDir
        )
        expect(audit.filter((entry) => entry.action === "create")).toHaveLength(1)
      } finally {
        if (priorPort === undefined) delete process.env.SWIZ_DAEMON_PORT
        else process.env.SWIZ_DAEMON_PORT = priorPort
        if (priorNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
        else process.env.SWIZ_NO_DAEMON = priorNoDaemon
        resetMcpToolDaemonBackoff()
        await server.stop(true)
      }
    }))

  test("daemon write followed by restart disconnect and retry recovers the created task", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const input = {
        subject: "File dispatch-timeout follow-up issues on GitHub",
        description: "Daemon restarts after persisting",
      }
      let attempts = 0
      let restarted: ReturnType<typeof Bun.serve> | undefined
      const initial = Bun.serve({
        port: 0,
        fetch: async (req) => {
          attempts += 1
          const body = (await req.json()) as {
            tool: "TaskCreate"
            input: Record<string, unknown>
            cwd: string
          }
          await runMcpTool(body.tool, body.input, body.cwd)
          const port = initial.port
          setTimeout(async () => {
            await initial.stop(true)
            restarted = Bun.serve({
              port,
              fetch: async (retryReq) => {
                attempts += 1
                const retryBody = (await retryReq.json()) as {
                  tool: "TaskCreate"
                  input: Record<string, unknown>
                  cwd: string
                }
                return Response.json(
                  await runMcpTool(retryBody.tool, retryBody.input, retryBody.cwd)
                )
              },
            })
          }, 10)
          return new Promise<Response>(() => {})
        },
      })
      const priorPort = process.env.SWIZ_DAEMON_PORT
      const priorNoDaemon = process.env.SWIZ_NO_DAEMON
      delete process.env.SWIZ_NO_DAEMON
      process.env.SWIZ_DAEMON_PORT = String(initial.port)
      try {
        resetMcpToolDaemonBackoff()
        setMcpFallbackOptionsForTest({ restartRetryMs: 150 })
        const result = await executeMcpTool("TaskCreate", input, cwd)
        expect(attempts).toBe(2)
        expect(result.isError).toBeUndefined()
        const tasks = await readTaskStore(projectStoreKey(cwd))
        expect(tasks).toHaveLength(1)
        expect(extractTaskId(resultText(result))).toBe(tasks[0]!.id)
        const audit = await readAuditLog(
          projectStoreKey(cwd).key,
          createDefaultTaskStore().tasksDir
        )
        expect(audit.filter((entry) => entry.action === "create")).toHaveLength(1)
      } finally {
        setMcpFallbackOptionsForTest(null)
        if (priorPort === undefined) delete process.env.SWIZ_DAEMON_PORT
        else process.env.SWIZ_DAEMON_PORT = priorPort
        if (priorNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
        else process.env.SWIZ_NO_DAEMON = priorNoDaemon
        resetMcpToolDaemonBackoff()
        await initial.stop(true).catch(() => {})
        await restarted?.stop(true).catch(() => {})
      }
    }))

  test("concurrent distinct creates allocate unique IDs without overwriting each other", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const [alpha, beta, gamma] = await Promise.all([
        runMcpTool("TaskCreate", { subject: "Audit alpha handler", description: "alpha" }, cwd),
        runMcpTool("TaskCreate", { subject: "Document beta handler", description: "beta" }, cwd),
        runMcpTool("TaskCreate", { subject: "Refactor gamma parser", description: "gamma" }, cwd),
      ])

      for (const result of [alpha, beta, gamma]) {
        expect(result.isError).toBeUndefined()
      }
      const ids = [alpha, beta, gamma].map((res) => extractTaskId(resultText(res)))
      expect(new Set(ids).size).toBe(3)

      const tasks = await readTaskStore(projectStoreKey(cwd))
      expect(tasks.map((task) => task.subject).sort()).toEqual([
        "Audit alpha handler",
        "Document beta handler",
        "Refactor gamma parser",
      ])
    }))

  test("recovers an identical retry even if the created task already moved to in_progress", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const storeKey = projectStoreKey(cwd)
      const baseTime = 1_700_000_000_000

      const first = await createTaskWithOutcome({
        sessionId: storeKey.key,
        storeKey,
        subject: "Investigate flaky webhook",
        description: "Capture failing trace",
        cwd,
        nowMs: baseTime,
      })
      expect(first.created).toBe(true)

      await updateStatus(storeKey, first.task.id, "in_progress", { filterCwd: cwd })

      const retry = await createTaskWithOutcome({
        sessionId: storeKey.key,
        storeKey,
        subject: "Investigate flaky webhook",
        description: "Capture failing trace",
        cwd,
        nowMs: baseTime + 5_000,
      })
      expect(retry.created).toBe(false)
      expect(retry.task.id).toBe(first.task.id)
      expect(retry.task.status).toBe("in_progress")
    }))

  test("rejects genuine duplicates after window expiry, with different fields, or colliding subjects", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const storeKey = projectStoreKey(cwd)
      const baseTime = 1_700_000_000_000

      const first = await createTaskWithOutcome({
        sessionId: storeKey.key,
        storeKey,
        subject: "Publish release notes",
        description: "Draft changelog summary",
        activeForm: "Publishing release notes",
        cwd,
        nowMs: baseTime,
      })
      expect(first.created).toBe(true)

      // Expired window -> genuine duplicate rejection
      await expect(
        createTaskWithOutcome({
          sessionId: storeKey.key,
          storeKey,
          subject: "Publish release notes",
          description: "Draft changelog summary",
          activeForm: "Publishing release notes",
          cwd,
          nowMs: baseTime + IDEMPOTENT_CREATE_WINDOW_MS + 1,
        })
      ).rejects.toThrow(DuplicateTaskError)

      // Different description within window -> genuine duplicate rejection
      await expect(
        createTaskWithOutcome({
          sessionId: storeKey.key,
          storeKey,
          subject: "Publish release notes",
          description: "Different description",
          activeForm: "Publishing release notes",
          cwd,
          nowMs: baseTime + 1_000,
        })
      ).rejects.toThrow(DuplicateTaskError)

      // Different activeForm within window -> genuine duplicate rejection
      await expect(
        createTaskWithOutcome({
          sessionId: storeKey.key,
          storeKey,
          subject: "Publish release notes",
          description: "Draft changelog summary",
          activeForm: "Drafting release notes",
          cwd,
          nowMs: baseTime + 1_000,
        })
      ).rejects.toThrow(DuplicateTaskError)

      // Semantically colliding distinct subject within window -> genuine duplicate rejection
      await expect(
        createTaskWithOutcome({
          sessionId: storeKey.key,
          storeKey,
          subject: "Release notes to publish",
          description: "Draft changelog summary",
          activeForm: "Publishing release notes",
          cwd,
          nowMs: baseTime + 1_000,
        })
      ).rejects.toThrow(DuplicateTaskError)

      // After cancelling, creating with the same fields creates a brand new task
      await updateStatus(storeKey, first.task.id, "cancelled", { filterCwd: cwd })
      const recreated = await createTaskWithOutcome({
        sessionId: storeKey.key,
        storeKey,
        subject: "Publish release notes",
        description: "Draft changelog summary",
        activeForm: "Publishing release notes",
        cwd,
        nowMs: baseTime + 2_000,
      })
      expect(recreated.created).toBe(true)
      expect(recreated.task.id).not.toBe(first.task.id)
    }))

  test("mergeIntoTasks reports only newly created tasks when steps repeat", () =>
    withSandboxHome(async () => {
      const cwd = await createIsolatedProject()
      const created = await mergeIntoTasks(
        `merge-session-${crypto.randomUUID()}`,
        [
          { subject: "Verify deployment", description: "Check rollout health" },
          { subject: "Verify deployment", description: "Check rollout health" },
        ],
        cwd,
        { translateToolNames: false }
      )
      expect(created).toHaveLength(1)
    }))
})
