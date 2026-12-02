import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import {
  boomerangInvocation,
  boomerangRequestSchema,
  boomerangTool,
  readBoomerangReceipt,
} from "./boomerang.ts"
import { BOOMERANG_WRAPPER, runBoomerang } from "./boomerang-runner.ts"
import { parseBoomerangArgs } from "./commands/boomerang.ts"
import type { LaunchAgentRuntime } from "./launch-agents.ts"
import { tokenizeShellSegment } from "./utils/shell-patterns.ts"
import { useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-boomerang-test-")
const uid = process.getuid!()

function xmlText(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
}

/** A local test process exercises the generated plist argv without touching launchd. */
function fakeLaunchd(
  options: {
    bootstrapExit?: number
    kickstartExit?: number
    cleanupFails?: boolean
    hang?: boolean
    afterBootstrap?: () => void
    afterKickstart?: () => Promise<void> | void
  } = {}
) {
  let loaded = false
  let plist = ""
  let child: ReturnType<typeof Bun.spawn> | undefined
  const calls: string[][] = []
  const readString = (key: string) =>
    xmlText(
      plist.match(new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`))?.[1] ?? ""
    )
  const runtime: LaunchAgentRuntime = {
    getUid: () => uid,
    kill: () => {
      throw new Error("Do not kill unrelated processes")
    },
    async run(command) {
      calls.push(command)
      const action = command[1]
      if (action === "bootstrap") {
        if (options.bootstrapExit)
          return {
            exitCode: options.bootstrapExit,
            stdout: "",
            stderr: "Bootstrap failed: 5: Input/output error",
          }
        plist = await Bun.file(command[3]!).text()
        loaded = true
        options.afterBootstrap?.()
      } else if (action === "kickstart") {
        if (options.kickstartExit)
          return { exitCode: options.kickstartExit, stdout: "", stderr: "kickstart failed" }
        if (!options.hang) {
          const array =
            plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? ""
          const args = [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) =>
            xmlText(match[1]!)
          )
          const environment =
            plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1] ?? ""
          const env = Object.fromEntries(
            [...environment.matchAll(/<key>(.*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map(
              (match) => [xmlText(match[1]!), xmlText(match[2]!)]
            )
          )
          child = Bun.spawn(args, {
            cwd: readString("WorkingDirectory"),
            env: { PATH: "/usr/bin:/bin", ...env },
            stdout: Bun.file(readString("StandardOutPath")),
            stderr: Bun.file(readString("StandardErrorPath")),
          })
        }
        await options.afterKickstart?.()
      } else if (action === "bootout") {
        if (options.cleanupFails) return { exitCode: 5, stdout: "", stderr: "bootout failed" }
        if (child && child.exitCode === null) child.kill()
        if (child) await child.exited
        loaded = false
      } else if (action === "print" && !loaded) {
        const label = command[2]!.split("/").at(-1)
        return {
          exitCode: 113,
          stdout: "",
          stderr: `Could not find service "${label}" in domain for user gui: ${uid}`,
        }
      }
      return { exitCode: 0, stdout: loaded ? "pid = 123\n" : "", stderr: "" }
    },
  }
  return {
    runtime,
    calls,
    get plist() {
      return plist
    },
  }
}

async function fixture(command = ["/bin/echo", "hello"]) {
  const cwd = await realpath(await tmp.create())
  const root = join(cwd, "receipts")
  const request = boomerangRequestSchema.parse({
    requestId: crypto.randomUUID(),
    cwd,
    command,
    timeoutSeconds: 5,
  })
  return { cwd, root, request }
}

describe("Boomerang command contract", () => {
  test("prepare is a quoted native-tool round trip, not execution", async () => {
    const { cwd } = await fixture()
    const result = await boomerangTool(
      {
        command: ["/bin/echo", "$(touch should-not-exist)", "' quoted & < >"],
        env: { NOTE: "a=b $HOME" },
      },
      cwd
    )
    expect(result.state).toBe("prepared")
    if (result.state !== "prepared") throw new Error("Expected prepared command")
    const argv = tokenizeShellSegment(result.invocation)
    expect(argv.slice(0, 2)).toEqual(["swiz", "boomerang"])
    expect(parseBoomerangArgs(argv.slice(2))).toMatchObject({
      command: result.command,
      env: result.env,
      cwd,
    })
    expect(result.guidance).toContain("not approval")
    expect(result.guidance).toContain("resource/network denials")
    expect(await Bun.file(join(cwd, "should-not-exist")).exists()).toBe(false)
  })

  test.each([
    { action: "execute", command: ["/bin/echo"] },
    { command: ["/bin/echo"], approved: true },
    { command: ["echo"] },
    { command: ["/bin/echo", "nul\0"] },
    { command: ["/bin/echo", "\ud800"] },
    { command: ["/bin/echo"], timeoutSeconds: 0 },
    { command: ["/bin/echo"], timeoutSeconds: 901 },
    { command: ["/bin/echo"], env: { "INVALID=KEY": "value" } },
    { action: "collect", requestId: "../../elsewhere" },
    { action: "collect", requestId: crypto.randomUUID(), command: ["/bin/echo"] },
  ])("rejects invalid or execution-authorizing input: %j", async (input) => {
    await expect(boomerangTool(input, await tmp.create())).rejects.toThrow()
  })

  test("CLI parsing preserves cwd overrides and all child flags after --", async () => {
    const cwd = await tmp.create()
    const parsed = parseBoomerangArgs(
      [
        "--cwd",
        "subdir",
        "--env",
        "NOTE=a=b",
        "--timeout",
        "15",
        "--",
        "/bin/echo",
        "--timeout",
        "999",
      ],
      cwd
    )
    expect(parsed.cwd).toBe(join(cwd, "subdir"))
    expect(parsed.command).toEqual(["/bin/echo", "--timeout", "999"])
    expect(parsed.env).toEqual({ NOTE: "a=b" })
    expect(parsed.timeoutSeconds).toBe(15)
    expect(() => parseBoomerangArgs(["--bogus", "value"])).toThrow("Unknown")
    expect(() => parseBoomerangArgs(["--timeout"])).toThrow("Missing")
  })

  test("bounds the aggregate command and explicit environment", async () => {
    const cwd = await tmp.create()
    await expect(
      boomerangTool({ command: ["/bin/echo", ...Array(3).fill("x".repeat(32_768))] }, cwd)
    ).rejects.toThrow("64 KiB")
    await expect(
      boomerangTool(
        {
          command: ["/bin/echo"],
          env: Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`VAR_${index}`, "x"])),
        },
        cwd
      )
    ).rejects.toThrow("128 entries")
  })
})

describe("temporary LaunchAgent lifecycle", () => {
  test("returns literal argv, cwd, both streams and a nonzero child exit after verified unload", async () => {
    const { cwd, root, request } = await fixture()
    const script = join(cwd, "fixture.ts")
    await Bun.write(
      script,
      'process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),env:process.env.BOOMERANG_TEST}));process.stderr.write("stderr-data");process.exitCode=7'
    )
    request.env = { BOOMERANG_TEST: "quoted & < > $HOME" }
    request.command = [
      process.execPath,
      script,
      "$(touch not-run)",
      "quoted ' & < >",
      "line\nbreak",
    ]
    const launchd = fakeLaunchd()
    const chunks: string[] = []
    const result = await runBoomerang(request, {
      root,
      runtime: launchd.runtime,
      platform: "darwin",
      output: (_stream, chunk) => {
        chunks.push(Buffer.from(chunk).toString())
      },
    })
    expect(result).toMatchObject({
      exitCode: 7,
      commandExitCode: 7,
      started: true,
      cleanup: "unloaded",
      stderr: "stderr-data",
      timedOut: false,
    })
    expect(JSON.parse(result.stdout)).toEqual({
      args: request.command.slice(2),
      cwd,
      env: request.env.BOOMERANG_TEST,
    })
    expect(chunks.join("")).toContain("stderr-data")
    expect(launchd.calls.map((call) => call[1])).toEqual([
      "bootstrap",
      "kickstart",
      "print",
      "bootout",
      "print",
    ])
    expect(launchd.plist).toContain("<key>KeepAlive</key>\n<false/>")
    expect(launchd.plist).toContain("<key>RunAtLoad</key>\n<false/>")
    expect(await Bun.file(join(cwd, "not-run")).exists()).toBe(false)
    expect(await readBoomerangReceipt(request.requestId, cwd, root)).toEqual(result)
    expect((await lstat(join(root, `${request.requestId}.json`))).mode & 0o777).toBe(0o600)
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("already executed")
    await expect(readBoomerangReceipt(request.requestId, await tmp.create(), root)).rejects.toThrow(
      "project directory"
    )
  })

  test("timeout stops and verifies the temporary service", async () => {
    const { request, root } = await fixture()
    request.timeoutSeconds = 1
    const launchd = fakeLaunchd({ hang: true })
    const result = await runBoomerang(request, {
      root,
      runtime: launchd.runtime,
      platform: "darwin",
    })
    expect(result).toMatchObject({ exitCode: 124, timedOut: true, cleanup: "unloaded" })
  })

  test("interruption after bootstrap unloads without starting the command", async () => {
    const { request, root } = await fixture()
    const controller = new AbortController()
    const launchd = fakeLaunchd({ afterBootstrap: () => controller.abort("SIGTERM") })
    const result = await runBoomerang(request, {
      root,
      runtime: launchd.runtime,
      platform: "darwin",
      signal: controller.signal,
    })
    expect(result).toMatchObject({
      exitCode: 143,
      interrupted: true,
      started: false,
      cleanup: "unloaded",
    })
    expect(launchd.calls.some((call) => call[1] === "kickstart")).toBe(false)
  })

  test("bootstrap failures retain their code and permit an exact normally approved retry", async () => {
    const { request, root } = await fixture()
    const failed = fakeLaunchd({ bootstrapExit: 5 })
    const first = await runBoomerang(request, { root, runtime: failed.runtime, platform: "darwin" })
    expect(first).toMatchObject({ exitCode: 5, started: false, cleanup: "not-loaded" })
    expect(first.error).toContain("Exit 5 alone does not establish a sandbox restriction")
    const success = fakeLaunchd()
    expect(
      (await runBoomerang(request, { root, runtime: success.runtime, platform: "darwin" })).exitCode
    ).toBe(0)
  })

  test("kickstart failure still unloads; failed cleanup is never success", async () => {
    const one = await fixture()
    const failedStart = fakeLaunchd({ kickstartExit: 6 })
    expect(
      await runBoomerang(one.request, {
        root: one.root,
        runtime: failedStart.runtime,
        platform: "darwin",
      })
    ).toMatchObject({ exitCode: 6, cleanup: "unloaded" })
    const two = await fixture()
    const failedCleanup = fakeLaunchd({ cleanupFails: true })
    const result = await runBoomerang(two.request, {
      root: two.root,
      runtime: failedCleanup.runtime,
      platform: "darwin",
    })
    expect(result).toMatchObject({ exitCode: 1, commandExitCode: 0, cleanup: "failed" })
    expect(result.retainedDirectory).toBeDefined()
    expect(result.error).toContain("Cleanup failed")
  })

  test("rejects a simultaneous request before it can launch a duplicate", async () => {
    const { request, root } = await fixture()
    await mkdir(root, { mode: 0o700 })
    await mkdir(join(root, `${request.requestId}.lock`), { mode: 0o700 })
    const launchd = fakeLaunchd()
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("already running")
    expect(launchd.calls).toEqual([])
  })

  test("keeps the duplicate-execution lock if a completed receipt cannot be persisted", async () => {
    const { request, root } = await fixture()
    const launchd = fakeLaunchd({
      afterKickstart: () => mkdir(join(root, `${request.requestId}.json`)),
    })
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow()
    expect((await lstat(join(root, `${request.requestId}.lock`))).isDirectory()).toBe(true)
    expect(launchd.calls.at(-1)?.[1]).toBe("print")
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("already running")
  })

  test("forwards full output while bounding the MCP receipt", async () => {
    const { request, root, cwd } = await fixture([
      process.execPath,
      "-e",
      'process.stdout.write("a".repeat(100_000))',
    ])
    const launchd = fakeLaunchd()
    let forwarded = 0
    const result = await runBoomerang(request, {
      root,
      runtime: launchd.runtime,
      platform: "darwin",
      output: (_stream, chunk) => {
        forwarded += chunk.byteLength
      },
    })
    expect(result).toMatchObject({
      exitCode: 0,
      commandExitCode: 0,
      stdoutTruncated: true,
      stderrTruncated: false,
    })
    expect(result.stdout).toHaveLength(65_536)
    expect(forwarded).toBe(100_000)
    expect(await readBoomerangReceipt(request.requestId, cwd, root)).toEqual(result)
  })

  test("the CLI preserves install registry enforcement even without an outer hook", async () => {
    const { request, root } = await fixture([process.execPath, "install"])
    const launchd = fakeLaunchd()
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("preserves the install guard")
    expect(launchd.calls).toEqual([])
  })

  test("refuses root, unsupported platforms and insecure receipt roots", async () => {
    const { request, root } = await fixture()
    const launchd = fakeLaunchd()
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "linux" })
    ).rejects.toThrow("macOS")
    await expect(
      runBoomerang(request, {
        root,
        runtime: { ...launchd.runtime, getUid: () => 0 },
        platform: "darwin",
      })
    ).rejects.toThrow("not root")
    await mkdir(root, { mode: 0o700 })
    await chmod(root, 0o755)
    await expect(
      runBoomerang(request, { root, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("not private")
    const link = join(await tmp.create(), "link")
    await symlink(await tmp.create(), link)
    await expect(
      runBoomerang(request, { root: link, runtime: launchd.runtime, platform: "darwin" })
    ).rejects.toThrow("not private")
    expect(launchd.calls).toEqual([])
  })

  test("the wrapper source is constant regardless of supplied arguments", () => {
    const request = boomerangRequestSchema.parse({
      requestId: crypto.randomUUID(),
      cwd: "/",
      command: ["/bin/echo", "`arbitrary`"],
      env: {},
    })
    expect(BOOMERANG_WRAPPER).toContain('"$@"')
    expect(boomerangInvocation(request)).toContain("'`arbitrary`'")
  })
})
