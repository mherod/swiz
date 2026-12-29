import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { evaluatePretooluseConcurrentSessionEdits } from "../../hooks/pretooluse-concurrent-session-edits.ts"
import { manageFileOwnership, renderFileOwnership } from "../file-ownership-tool.ts"
import { getIssueStore, resetIssueStore } from "../issue-store.ts"
import { mcpCallerCwdRegistry } from "../mcp-caller-cwd.ts"
import { mcpToolResultSchema, runMcpTool } from "../mcp-tool-core.ts"
import { projectKeyFromCwd } from "../project-key.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "../session-file-claims.ts"
import { resolveSessionFileOwnershipResult } from "../utils/session-file-ownership.ts"
import { acquireEnvLock, releaseEnvLockFn, runGit, useTempDir } from "../utils/test-utils.ts"
import { handleMcpToolRoute } from "./daemon/mcp-tool-routes.ts"
import {
  executeMcpTool,
  executeProjectTool,
  registerFileOwnershipTool,
  resetMcpToolDaemonBackoff,
} from "./mcp.ts"

const tmp = useTempDir("swiz-file-ownership-")
let cwd: string
let dbPath: string
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
let originalNoDaemon: string | undefined

beforeEach(async () => {
  await acquireEnvLock()
  cwd = canonicalClaimPath(await tmp.create())
  dbPath = join(await tmp.create(), "issues.db")
  resetIssueStore()
  getIssueStore(dbPath)
  originalNoDaemon = process.env.SWIZ_NO_DAEMON
  delete process.env.SWIZ_NO_DAEMON
  resetMcpToolDaemonBackoff()
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("Daemon unavailable")
      },
      { preconnect() {} }
    )
  )
})

afterEach(() => {
  fetchSpy.mockRestore()
  resetIssueStore()
  resetMcpToolDaemonBackoff()
  if (originalNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
  else process.env.SWIZ_NO_DAEMON = originalNoDaemon
  releaseEnvLockFn()
})

function call(
  action: string,
  sessionId = "session-a",
  paths = ["file.ts"],
  extra = {},
  now = 1000
) {
  return manageFileOwnership({ action, sessionId, paths, ...extra }, cwd, now)
}

async function filesystemIsInsensitive(): Promise<boolean> {
  await Bun.write(join(cwd, "CaseProbe"), "probe")
  return existsSync(join(cwd, "caseprobe"))
}

describe("FileOwnership leases", () => {
  test("case aliases of missing files follow the target filesystem", async () => {
    const insensitive = await filesystemIsInsensitive()
    const first = call("claim", "session-a", ["NewFolder/NewFile.ts"])
    const second = call("claim", "session-b", ["newfolder/newfile.ts", "other.ts"])
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(!insensitive)
    if (insensitive) {
      expect(second.conflicts[0]?.session_id).toBe("session-a")
      expect(manageFileOwnership({}, cwd, 1000).claims).toHaveLength(1)
    }
    expect(readdirSync(cwd)).toEqual(["CaseProbe"])
  })

  test("deduplicates case aliases in a batch only on insensitive filesystems", async () => {
    const insensitive = await filesystemIsInsensitive()
    const result = call("claim", "session-a", ["NewFile.ts", "newfile.ts"])
    expect(result.claims).toHaveLength(insensitive ? 1 : 2)
    expect(result.duplicates).toHaveLength(insensitive ? 1 : 0)
    expect(result.claims[0]?.file_path).toBe(join(cwd, "NewFile.ts"))
    expect(call("list", "session-b", ["newfile.ts"]).claims).toHaveLength(1)
  })

  test("keeps the owner across file creation and case-variant guard lookups", async () => {
    const insensitive = await filesystemIsInsensitive()
    await runGit(cwd, ["init"])
    call("claim", "session-a", ["NewFile.ts"])
    const written = insensitive ? "newfile.ts" : "NewFile.ts"
    const input = {
      cwd,
      session_id: "session-b",
      tool_name: "Write",
      tool_input: { file_path: join(cwd, written) },
    }
    expect(await evaluatePretooluseConcurrentSessionEdits(input, 1000)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    })
    await Bun.write(join(cwd, written), "created")
    expect(call("hold", "session-a", ["NewFile.ts"]).claims[0]).toMatchObject({
      file_path: join(cwd, "NewFile.ts"),
      session_id: "session-a",
      claimed_at: 1000,
    })
    expect(call("hold", "session-b", [written]).ok).toBe(false)
    expect(call("release", "session-b", [written]).ok).toBe(false)
    expect(
      await resolveSessionFileOwnershipResult(cwd, "session-b", [written], 1000)
    ).toMatchObject({
      known: true,
      ownership: { editedByOthers: [written] },
    })
    expect(call("release", "session-a", [written]).released).toEqual([join(cwd, "NewFile.ts")])
    expect(call("claim", "session-b", [written]).ok).toBe(true)
  })

  test("never chooses an owner from overlapping legacy rows", async () => {
    const insensitive = await filesystemIsInsensitive()
    await runGit(cwd, ["init"])
    const db = new Database(dbPath)
    try {
      const insert = db.query(
        "INSERT INTO session_file_claims VALUES (?, ?, ?, '', 1000, 1000, 61000)"
      )
      insert.run(fileClaimProjectKey(cwd), join(cwd, "Legacy.ts"), "session-a")
      insert.run(fileClaimProjectKey(cwd), join(cwd, "legacy.ts"), "session-b")
    } finally {
      db.close()
    }
    expect(call("claim", "session-a", ["Legacy.ts"]).ok).toBe(!insensitive)
    expect(call("hold", "session-b", ["legacy.ts"]).ok).toBe(!insensitive)
    if (insensitive) {
      expect(
        await resolveSessionFileOwnershipResult(cwd, "session-a", ["Legacy.ts"], 1000)
      ).toEqual({
        known: false,
        reason: "query-failed",
      })
    }
    expect(call("release", "session-a", ["Legacy.ts"]).released).toEqual([join(cwd, "Legacy.ts")])
    expect(manageFileOwnership({}, cwd, 1000).claims).toHaveLength(1)
    expect(call("hold", "session-b", ["legacy.ts"]).ok).toBe(true)
  })

  test("refuses uncertain missing Unicode identity without mutating any lease", async () => {
    const insensitive = await filesystemIsInsensitive()
    if (insensitive) {
      expect(() => call("claim", "session-a", ["valid.ts", "café.ts"])).toThrow("case equivalence")
      expect(manageFileOwnership({}, cwd, 1000).claims).toEqual([])
    } else {
      expect(call("claim", "session-a", ["café.ts"]).ok).toBe(true)
    }
    expect(readdirSync(cwd)).toEqual(["CaseProbe"])
  })

  test("claims exact canonical files without inventing edit records", () => {
    const result = call("claim", "session-a", ["src/../file.ts", join(cwd, "file.ts")], {
      lane: "api",
    })
    expect(result.claims).toHaveLength(1)
    expect(result.claims[0]).toMatchObject({
      file_path: join(cwd, "file.ts"),
      session_id: "session-a",
      lane: "api",
      expires_at: 1801000,
    })
    expect(result.recentEdits).toEqual([])
    expect(getIssueStore().listSessionEdits(projectKeyFromCwd(cwd), "session-a")).toEqual([])
  })

  test.each([false, true])(
    "coordinates literal bracket routes with existing=%s",
    async (existing) => {
      const paths = ["[id].ts", "app/[id]/page.tsx", "{layout}.ts"]
      mkdirSync(join(cwd, "app/[id]"), { recursive: true })
      if (existing) for (const path of paths) await Bun.write(join(cwd, path), "route")
      await Bun.write(join(cwd, "i.ts"), "neighbour")
      for (const action of ["claim", "hold", "list", "release"]) {
        const result = call(action, "session-a", paths)
        expect(result.ok).toBe(true)
        expect(action === "release" ? result.released : result.claims).toHaveLength(3)
        expect(result.claims.some((claim) => claim.file_path === join(cwd, "i.ts"))).toBe(false)
      }
      expect(() => call("claim", "session-a", ["*.ts"])).toThrow("exact files")
      expect(manageFileOwnership({}, cwd, 1000).claims).toHaveLength(0)
    }
  )

  test("warns about planned files without creating them", async () => {
    await Bun.write(join(cwd, "exists.ts"), "existing")
    const selected = ["exists.ts", "planned/new.ts"]
    const result = call("claim", "session-a", selected)
    expect(result.ok).toBe(true)
    expect(result.nonexistentPaths).toEqual([join(cwd, "planned/new.ts")])
    expect(renderFileOwnership(result)).toContain("check the spelling")
    expect(existsSync(join(cwd, "planned"))).toBe(false)
    await Bun.write(join(cwd, "planned/new.ts"), "created")
    expect(call("hold", "session-a", selected).nonexistentPaths).toEqual([])
  })

  test("warns on redundant normalised selections for every action", () => {
    const variants = ["file.ts", "./file.ts", join(cwd, "file.ts"), "file.ts/"]
    for (const action of ["claim", "hold", "list", "release"]) {
      const result = call(action, "session-a", variants)
      expect(result.ok).toBe(true)
      expect(result.duplicates).toEqual(variants.slice(1))
      expect(renderFileOwnership(result)).toContain("Duplicate paths ignored")
      expect(action === "release" ? result.released : result.claims).toHaveLength(1)
    }
  })

  test("rejects peer claims and releases atomically across a batch", () => {
    call("claim", "session-a", ["a.ts"])
    call("claim", "session-b", ["b.ts"])
    for (const action of ["claim", "hold", "release"]) {
      const result = call(action, "session-a", ["a.ts", "b.ts", "c.ts"])
      expect(result.ok).toBe(false)
      expect(result.conflicts[0]?.session_id).toBe("session-b")
      expect(manageFileOwnership({}, cwd, 1000).claims.map((claim) => claim.file_path)).toEqual([
        join(cwd, "a.ts"),
        join(cwd, "b.ts"),
      ])
    }
  })

  test("renews only owned active holds and allows takeover after expiry", () => {
    call("claim", "session-a", ["file.ts"], { leaseSeconds: 60, lane: "api" })
    const renewed = call("hold", "session-a", ["file.ts"], { leaseSeconds: 60 }, 30000)
    expect(renewed.claims[0]).toMatchObject({ claimed_at: 1000, expires_at: 90000, lane: "api" })
    expect(call("claim", "session-b", ["file.ts"], {}, 89999).ok).toBe(false)
    expect(call("hold", "session-a", ["file.ts"], {}, 90000).missing).toEqual([
      join(cwd, "file.ts"),
    ])
    expect(manageFileOwnership({}, cwd, 90000).claims).toEqual([])
    expect(call("claim", "session-b", ["file.ts"], {}, 90000).claims[0]?.session_id).toBe(
      "session-b"
    )
  })

  test.each(["hold", "claim"])(
    "evaluates queued %s after acquiring the write lock",
    async (action) => {
      manageFileOwnership({ action: "claim", sessionId: "session-a", paths: ["file.ts"] }, cwd)
      const source = `import { Database } from "bun:sqlite";
      const db = new Database(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
      const expiry = Date.now() + 700;
      db.query("UPDATE session_file_claims SET expires_at = ?").run(expiry);
      process.stdout.write(String(expiry) + "\\n");
      await Bun.sleep(1400);
      db.exec("COMMIT"); db.close();`
      const proc = Bun.spawn([process.execPath, "-e", source, dbPath], {
        cwd,
        env: { ...process.env, HOME: cwd, AI_TEST_NO_BACKEND: "1" },
        stdout: "pipe",
        stderr: "pipe",
      })
      const stderr = new Response(proc.stderr).text()
      const output = proc.stdout.getReader()
      const first = await output.read()
      const expiry = Number(new TextDecoder().decode(first.value))
      const remaining = (async () => {
        while (!(await output.read()).done) {
          /* Drain the child before checking its exit. */
        }
      })()
      let result: ReturnType<typeof manageFileOwnership>
      try {
        expect(Date.now()).toBeLessThan(expiry)
        result = manageFileOwnership(
          {
            action,
            sessionId: action === "hold" ? "session-a" : "session-b",
            paths: ["file.ts"],
            leaseSeconds: 60,
          },
          cwd
        )
      } finally {
        await remaining
        await proc.exited
        expect(await stderr).toBe("")
        expect(proc.exitCode).toBe(0)
      }
      if (action === "hold") {
        expect(result.ok).toBe(false)
        expect(result.missing).toEqual([join(cwd, "file.ts")])
      } else {
        expect(result.ok).toBe(true)
        const claim = result.claims[0]!
        expect(claim.updated_at).toBeGreaterThanOrEqual(expiry)
        expect(claim.claimed_at).toBe(claim.updated_at)
        expect(claim.expires_at - claim.updated_at).toBe(60_000)
      }
    }
  )

  test("release is idempotent and preserves edit history for handoff", () => {
    call("claim")
    getIssueStore().recordSessionEdit(
      projectKeyFromCwd(cwd),
      "session-a",
      join(cwd, "file.ts"),
      1000
    )
    expect(call("release").released).toEqual([join(cwd, "file.ts")])
    expect(call("release").released).toEqual([])
    expect(call("claim", "session-b").recentEdits[0]?.session_id).toBe("session-a")
  })

  test.each(["ELOOP", "EACCES"])(
    "isolates %s in historical edits from selected leases",
    async (code) => {
      const blocked = join(cwd, "blocked")
      const historical = join(blocked, "history.ts")
      mkdirSync(blocked)
      await Bun.write(historical, "history")
      const broken = code === "ELOOP" ? join(cwd, "loop.ts") : historical
      if (code === "ELOOP") symlinkSync(broken, broken)
      else chmodSync(blocked, 0)
      try {
        const store = getIssueStore()
        store.recordSessionEdit(projectKeyFromCwd(cwd), "session-b", broken, 1000)
        expect(call("claim").ok).toBe(true)
        expect(call("hold").ok).toBe(true)
        const listed = manageFileOwnership({}, cwd, 1000)
        expect(listed.claims).toHaveLength(1)
        expect(listed.unresolvedEdits).toEqual([{ file_path: broken, error: code }])
        expect(renderFileOwnership(listed)).toContain("history is incomplete")
        expect(() => call("release", "session-a", ["file.ts", broken])).toThrow()
        expect(manageFileOwnership({}, cwd, 1000).claims).toHaveLength(1)
        const released = call("release")
        expect(released.released).toEqual([join(cwd, "file.ts")])
        expect(released.unresolvedEdits).toHaveLength(1)
        expect(store.listSessionEdits(projectKeyFromCwd(cwd), "session-b")).toHaveLength(1)
      } finally {
        chmodSync(blocked, 0o700)
      }
    }
  )

  test("does not mutate on invalid identities, paths or lease lengths", async () => {
    for (const input of [
      { action: "claim", paths: ["file.ts"] },
      { action: "release", sessionId: "a" },
      { action: "claim", sessionId: " " },
      { action: "force" },
      ...[[], ["../escape.ts"], [cwd], ["*.ts"], ["?.ts"], ["\0.ts"], [" "]].map((paths) => ({
        action: "claim",
        sessionId: "a",
        paths,
      })),
      { action: "claim", sessionId: "a", paths: ["file.ts"], leaseSeconds: 0 },
      { action: "claim", sessionId: "a", paths: ["file.ts"], leaseSeconds: 7201 },
      { action: "release", sessionId: "a", paths: ["file.ts"], force: true },
    ]) {
      expect((await runMcpTool("FileOwnership", input, cwd)).isError).toBe(true)
    }
    expect(manageFileOwnership({}, cwd).claims).toEqual([])
  })

  test("normalises symlink aliases and rejects paths escaping through them", async () => {
    await Bun.write(join(cwd, "file.ts"), "original")
    symlinkSync(join(cwd, "file.ts"), join(cwd, "alias.ts"))
    call("claim")
    expect(call("claim", "session-b", ["alias.ts"]).ok).toBe(false)
    const outside = await tmp.create()
    symlinkSync(outside, join(cwd, "outside"))
    expect(() => call("claim", "session-b", ["valid.ts", "outside/new.ts"])).toThrow("outside")
    expect(manageFileOwnership({}, cwd, 1000).claims).toHaveLength(1)
    expect(manageFileOwnership({}, outside, 1000).claims).toEqual([])
  })

  test.each([false, true])(
    "competing processes serialize claims with case variants=%s",
    async (variants) => {
      const insensitive = await filesystemIsInsensitive()
      const modulePath = join(import.meta.dir, "../issue-store.ts")
      const source = `import { IssueStore } from ${JSON.stringify(modulePath)};
      const store = new IssueStore(process.argv[1]);
      const result = store.fileClaims.mutate({projectKey:"race",sessionId:process.argv[2],paths:[process.argv[3]],action:"claim",leaseMs:60000,clock:()=>1000});
      store.close(); process.stdout.write(JSON.stringify(result));`
      const results = await Promise.all(
        ["a", "b"].map(async (session) => {
          const path = variants && session === "a" ? "Shared.ts" : "shared.ts"
          const proc = Bun.spawn([process.execPath, "-e", source, dbPath, session, path], {
            cwd,
            env: { ...process.env, HOME: cwd, AI_TEST_NO_BACKEND: "1" },
            stdout: "pipe",
            stderr: "pipe",
          })
          const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ])
          await proc.exited
          expect(stderr).toBe("")
          expect(proc.exitCode).toBe(0)
          return JSON.parse(stdout) as { ok: boolean }
        })
      )
      expect(results.filter((result) => result.ok)).toHaveLength(variants && !insensitive ? 2 : 1)
    }
  )

  test("samples the mutation clock once for a coherent batch", () => {
    let samples = 0
    const result = getIssueStore().fileClaims.mutate({
      projectKey: fileClaimProjectKey(cwd),
      sessionId: "session-a",
      paths: [join(cwd, "a.ts"), join(cwd, "b.ts")],
      action: "claim",
      leaseMs: 60_000,
      clock: () => 1000 + samples++,
    })
    expect(samples).toBe(1)
    expect(result.claims).toHaveLength(2)
    for (const claim of result.claims) {
      expect(claim).toMatchObject({ claimed_at: 1000, updated_at: 1000, expires_at: 61000 })
    }
  })
})

describe("FileOwnership integration", () => {
  test("feeds explicit claims into edit guards and dirty-file ownership", async () => {
    await runGit(cwd, ["init"])
    await Bun.write(join(cwd, "file.ts"), "work")
    call("claim")
    const input = {
      cwd,
      session_id: "session-b",
      tool_name: "Edit",
      tool_input: { file_path: join(cwd, "file.ts") },
    }
    const denied = await evaluatePretooluseConcurrentSessionEdits(input, 1000)
    expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    expect(
      await evaluatePretooluseConcurrentSessionEdits({ ...input, session_id: "session-a" }, 1000)
    ).toEqual({})
    expect(
      await resolveSessionFileOwnershipResult(cwd, "session-b", ["file.ts"], 1000)
    ).toMatchObject({ known: true, ownership: { editedByOthers: ["file.ts"] } })
    call("release")
    expect(await evaluatePretooluseConcurrentSessionEdits(input, 1000)).toEqual({})
    expect(
      await resolveSessionFileOwnershipResult(cwd, "session-b", ["file.ts"], 1000)
    ).toMatchObject({ known: true, ownership: { unattributed: ["file.ts"] } })
  })

  test("preserves structured responses over daemon transport and local fallback", async () => {
    const input = { action: "claim", sessionId: "session-a", paths: ["file.ts"] }
    const fallback = await executeMcpTool("FileOwnership", input, cwd)
    expect(fallback.structuredContent?.fileOwnership?.claims).toHaveLength(1)
    expect(fallback.structuredContent?.fileOwnership?.nonexistentPaths).toEqual([
      join(cwd, "file.ts"),
    ])
    resetMcpToolDaemonBackoff()
    fetchSpy.mockImplementation(
      Object.assign(
        async (_url: unknown, init?: RequestInit) =>
          handleMcpToolRoute(new Request("http://localhost/mcp/tool", init)),
        { preconnect() {} }
      )
    )
    const viaDaemon = await executeMcpTool(
      "FileOwnership",
      { paths: ["file.ts", "./file.ts"] },
      cwd
    )
    expect(
      mcpToolResultSchema.parse(viaDaemon).structuredContent?.fileOwnership?.claims
    ).toHaveLength(1)
    expect(viaDaemon.structuredContent?.fileOwnership?.duplicates).toEqual(["./file.ts"])
    expect(viaDaemon.structuredContent?.fileOwnership?.nonexistentPaths).toEqual([
      join(cwd, "file.ts"),
    ])
    const conflict = await executeMcpTool(
      "FileOwnership",
      { ...input, sessionId: "session-b" },
      cwd
    )
    expect(conflict.isError).toBe(true)
    expect(conflict.structuredContent?.fileOwnership?.conflicts[0]?.session_id).toBe("session-a")
  })

  test("refuses rootless calls unless the caller's project is recovered", async () => {
    expect((await executeProjectTool("FileOwnership", {}, async () => null)).isError).toBe(true)
    const post = () =>
      new Request("http://localhost/mcp/tool", {
        method: "POST",
        body: JSON.stringify({ tool: "FileOwnership", cwd: "/", input: {} }),
      })
    expect((await (await handleMcpToolRoute(post())).json()).isError).toBe(true)
    mcpCallerCwdRegistry.record("mcp__swiz__FileOwnership", {}, cwd, Date.now())
    expect(
      (await (await handleMcpToolRoute(post())).json()).structuredContent.fileOwnership.cwd
    ).toBe(cwd)
  })

  test("advertises and executes the tool through the MCP protocol", async () => {
    process.env.SWIZ_NO_DAEMON = "1"
    const server = new McpServer({ name: "test", version: "0" })
    const client = new Client({ name: "test", version: "0" })
    registerFileOwnershipTool(server, cwd)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const { tools } = await client.listTools()
      expect(tools[0]?.name).toBe("FileOwnership")
      expect(tools[0]?.annotations?.readOnlyHint).toBe(false)
      const result = await client.callTool({
        name: "FileOwnership",
        arguments: { action: "claim", sessionId: "session-a", paths: ["file.ts"] },
      })
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toMatchObject({
        fileOwnership: { ok: true, action: "claim" },
      })
      const invalid = await client.callTool({
        name: "FileOwnership",
        arguments: { action: "release" },
      })
      expect(invalid.isError).toBe(true)
    } finally {
      await client.close()
      await server.close()
    }
  })
})
