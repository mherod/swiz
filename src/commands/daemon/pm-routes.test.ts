import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type PmClientOptions, runPmViaDaemon } from "../pm/client.ts"
import { pmHeaders } from "../pm/protocol.ts"
import { PmService } from "./pm-routes.ts"

let root: string
let service: PmService
let server: ReturnType<typeof Bun.serve>
let origin: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "swiz-pm-daemon-"))
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ name: "daemon-project", version: "1.0.0" })
  )
  service = new PmService()
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (req) => service.handle(req),
  })
  origin = `http://127.0.0.1:${server.port}`
})

afterEach(async () => {
  await service.close()
  await server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

async function invoke(args: string[], extra: PmClientOptions = {}) {
  const stdout: Uint8Array[] = []
  const stderr: Uint8Array[] = []
  let pid = 0
  const code = await runPmViaDaemon(args, {
    origin,
    cwd: root,
    env: { ...process.env, HOME: join(root, "home") },
    stdin: new Blob([]).stream(),
    stdout: async (chunk) => {
      stdout.push(chunk)
    },
    stderr: async (chunk) => {
      stderr.push(chunk)
    },
    onStart: (_id, daemonPid) => {
      pid = daemonPid
    },
    ...extra,
  })
  return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), pid }
}

describe("daemon package-manager IO", () => {
  it("installs and edits manifests inside a daemon job", async () => {
    const result = await invoke(["install", "--ignore-scripts"])
    expect(result.code).toBe(0)
    expect(result.pid).toBe(process.pid)
    expect(result.stdout.toString()).toContain("installed 0 package snapshots")
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(true)
    expect(existsSync(join(root, "node_modules/.pnpm/lock.yaml"))).toBe(true)
    expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
  })

  it("forwards binary stdin and stdout through daemon-owned executables", async () => {
    const bytes = new Uint8Array([0, 255, 1, 2, 10, 195, 169])
    const result = await invoke(["exec", "cat"], { stdin: new Blob([bytes]).stream() })
    expect(result.code).toBe(0)
    expect(result.stdout).toEqual(Buffer.from(bytes))
  })

  it("streams stderr and preserves a subprocess exit code", async () => {
    const result = await invoke(["exec", "sh", "-c", "printf 'failure detail' >&2; exit 7"])
    expect(result.code).toBe(7)
    expect(result.stderr.toString()).toContain("failure detail")
  })

  it("keeps quiet jobs alive beyond Bun's configured HTTP idle timeout", async () => {
    const script = `
      import { runPmViaDaemon } from ${JSON.stringify(join(import.meta.dir, "../pm/client.ts"))};
      process.exitCode = await runPmViaDaemon(
        ["exec", process.execPath, "-e", "await Bun.sleep(9000); process.stdout.write('finished')"],
        { origin: ${JSON.stringify(origin)}, cwd: ${JSON.stringify(root)}, stdin: null }
      );
    `
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: root,
      env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, stderr).toBe(0)
    expect(stdout).toBe("finished")
  }, 20_000)

  it("streams large binary input without buffering the full output", async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024).fill(201)
    const result = await invoke(["exec", "cat"], { stdin: new Blob([bytes]).stream() })
    expect(result.code).toBe(0)
    expect(result.stdout).toEqual(Buffer.from(bytes))
  })

  it("keeps the exit code when a subprocess closes stdin early", async () => {
    const result = await invoke(["exec", process.execPath, "-e", "process.exit(7)"], {
      stdin: new Blob([new Uint8Array(2 * 1024 * 1024)]).stream(),
    })
    expect(result.code).toBe(7)
  })

  it("cancels registry IO without leaving an installation lock or modified manifest", async () => {
    const controller = new AbortController()
    let requested = false
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requested = true
        controller.abort()
        await pending
        return new Response("cancelled", { status: 503 })
      },
    })
    const original = JSON.stringify({ name: "app", dependencies: { leaf: "1.0.0" } })
    await Bun.write(join(root, "package.json"), original)
    try {
      await expect(
        invoke(["--registry", `http://127.0.0.1:${registry.port}`, "install"], {
          signal: controller.signal,
        })
      ).rejects.toThrow()
      await service.close()
      expect(requested).toBe(true)
      expect(await Bun.file(join(root, "package.json")).text()).toBe(original)
      expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
      expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
    } finally {
      release()
      await registry.stop(true)
    }
  })

  it("isolates environments and working directories across concurrent requests", async () => {
    const originalCwd = process.cwd()
    const original = process.env.SWIZ_PM_CONTEXT_TEST
    const other = join(root, "other")
    await Bun.write(join(other, "package.json"), JSON.stringify({ name: "other" }))
    const script =
      "await Bun.sleep(30); process.stdout.write(JSON.stringify([process.env.SWIZ_PM_CONTEXT_TEST, process.cwd(), process.env.INIT_CWD, process.ppid]))"
    const results = await Promise.all([
      invoke(["exec", process.execPath, "-e", script], {
        env: { ...process.env, SWIZ_PM_CONTEXT_TEST: "first" },
      }),
      invoke(["exec", process.execPath, "-e", script], {
        cwd: other,
        env: { ...process.env, SWIZ_PM_CONTEXT_TEST: "second" },
      }),
    ])
    expect(JSON.parse(results[0]!.stdout.toString())).toEqual([
      "first",
      realpathSync(root),
      root,
      process.pid,
    ])
    expect(JSON.parse(results[1]!.stdout.toString())).toEqual([
      "second",
      realpathSync(other),
      other,
      process.pid,
    ])
    expect(process.cwd()).toBe(originalCwd)
    expect(process.env.SWIZ_PM_CONTEXT_TEST).toBe(original)
  })

  it("rejects browser requests and malformed requests before project IO", async () => {
    const body = JSON.stringify({ cwd: root, args: ["install"], env: {} })
    const browser = await fetch(`${origin}/pm/run`, {
      method: "POST",
      headers: { ...pmHeaders(), origin: "https://unrelated.example" },
      body,
    })
    expect(browser.status).toBe(403)
    const invalid = await fetch(`${origin}/pm/run`, {
      method: "POST",
      headers: pmHeaders(),
      body: JSON.stringify({ cwd: "relative", args: [], env: {} }),
    })
    expect(invalid.status).toBe(400)
    expect(existsSync(join(root, "node_modules"))).toBe(false)
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it("does not fall back to local IO when the daemon is unavailable", async () => {
    await server.stop(true)
    await expect(invoke(["install"])).rejects.toThrow("requires a current running daemon")
    expect(existsSync(join(root, "node_modules"))).toBe(false)
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
    await expect(invoke(["install"], { origin: "https://example.com" })).rejects.toThrow(
      "loopback daemon"
    )
  })

  it("cancels daemon subprocesses when the client disconnects", async () => {
    const controller = new AbortController()
    let childPid = 0
    const running = invoke(
      [
        "exec",
        process.execPath,
        "-e",
        "process.stdout.write(String(process.pid)); await Bun.sleep(60000)",
      ],
      {
        signal: controller.signal,
        stdout: async (data) => {
          childPid = Number(Buffer.from(data).toString())
          controller.abort()
        },
      }
    )
    await expect(running).rejects.toThrow()
    await service.close()
    expect(childPid).toBeGreaterThan(0)
    expect(() => process.kill(childPid, 0)).toThrow()
  })
})
