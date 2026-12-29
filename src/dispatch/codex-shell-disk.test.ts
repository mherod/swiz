import { expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import { join, resolve } from "node:path"
import { MIN_AVAILABLE_MEMORY_BYTES } from "../utils/available-memory.ts"
import { MIN_FREE_DISK_BYTES } from "../utils/disk-space.ts"
import { spawnWithTimeout } from "../utils/process-utils.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"

const tmp = useTempDir("swiz-codex-shell-")
const shim = resolve(import.meta.dir, "../../hooks/shim.sh")
const memoryPath = resolve(import.meta.dir, "../utils/available-memory.ts")

async function executable(dir: string, name: string, body: string) {
  const path = join(dir, name)
  await Bun.write(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
}

// PROCESS_CONTRACT_TEST: run the real startup files before the shell executes
// the first command. No installed project tool, Git remote or model is used.
async function shellProbe(shell: string) {
  const cwd = await tmp.create()
  await Bun.write(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: 9.0\n")
  const startup = join(cwd, ".zshenv")
  const preload = join(cwd, "disk.ts")
  await Bun.write(startup, `source ${quotePosixShellArg(shim)}\n`)
  await Bun.write(
    preload,
    `
    import { spyOn } from "bun:test"
    import * as fs from "node:fs/promises"
    import * as memory from ${JSON.stringify(memoryPath)}
    const lowRam = process.env.LOW_RAM_AT
    const probe = spyOn(memory,"getAvailableMemoryBytes").mockResolvedValue(
      ${MIN_AVAILABLE_MEMORY_BYTES} - Number(lowRam === "initial" || Bun.argv.includes(lowRam))
    )
    if (lowRam === "once") probe.mockResolvedValueOnce(0)
    if (lowRam === "unavailable") probe.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    if (lowRam === "retry") probe.mockResolvedValueOnce(null)
    const low = process.env.LOW_AT
    const available = ${MIN_FREE_DISK_BYTES}
    spyOn(fs,"statfs").mockImplementation(async dir=>({
      bsize:1, bavail:available - Number(low === "initial" || Bun.argv.includes(low) || dir.endsWith("/small"))
    }))
  `
  )
  await executable(cwd, "ps", 'echo "/fixture/${PARENT_NAME:-codex}"')
  await executable(
    cwd,
    "bun",
    `case "$1" in
    */codex-shell-disk.ts) exec ${quotePosixShellArg(process.execPath)} --preload ${quotePosixShellArg(preload)} "$@" ;;
    *) exec ${quotePosixShellArg(process.execPath)} "$@" ;;
  esac`
  )
  for (const tool of ["pnpm", "git", "tsc", "npm", "yarn"])
    await executable(cwd, tool, 'echo "ran $*"')
  return async (
    command: string,
    low = "initial",
    extra: Record<string, string | undefined> = {}
  ) => {
    const request = command.replace("<fixture-home>", cwd)
    const result = await spawnWithTimeout([shell, "-c", request], {
      cwd,
      timeoutMs: 10000,
      env: neutralAgentEnv({
        HOME: cwd,
        CODEX_HOME: join(cwd, ".codex"),
        ZDOTDIR: cwd,
        BASH_ENV: startup,
        PATH: `${cwd}:${process.env.PATH}`,
        CODEX_THREAD_ID: "swiz-shell-test",
        CODEX_TOOL_CALL_ID: "swiz-launch",
        LOW_AT: low,
        SWIZ_CAPTURE_INCOMING: "0",
        SWIZ_NO_DAEMON: "1",
        AI_TEST_NO_BACKEND: "1",
        ...extra,
      }),
    })
    expect(result.timedOut, `Timed out running ${shell} fixture: ${command}`).toBe(false)
    return result
  }
}

for (const shell of [Bun.which("bash"), Bun.which("zsh")]) {
  if (!shell) continue
  test(`${shell} checks the whole command inside a Codex snapshot launch`, async () => {
    const run = await shellProbe(shell)
    const snapshot = [
      '__CODEX_SNAPSHOT_OVERRIDE_SET_0="${CODEX_THREAD_ID+x}"',
      '__CODEX_SNAPSHOT_OVERRIDE_0="${CODEX_THREAD_ID-}"',
      '__CODEX_SNAPSHOT_PROXY_ENV_SET="${CODEX_NETWORK_PROXY_ACTIVE+x}"',
      '__CODEX_SNAPSHOT_PROXY_GIT_SSH_COMMAND="${GIT_SSH_COMMAND-}"',
      'case "$__CODEX_SNAPSHOT_PROXY_GIT_SSH_COMMAND" in',
      "  CODEX_PROXY_GIT_SSH_COMMAND=1\\ *) __CODEX_SNAPSHOT_PROXY_GIT_SSH_COMMAND_LIVE_MARKED=1 ;;",
      "  *) __CODEX_SNAPSHOT_PROXY_GIT_SSH_COMMAND_LIVE_MARKED= ;;",
      "esac",
      "",
      "if . '<fixture-home>/.codex/shell_snapshots/swiz-shell-test.123.sh' >/dev/null 2>&1; then :; fi",
      "",
      'if [ -n "${__CODEX_SNAPSHOT_OVERRIDE_SET_0}" ]; then',
      '  if [ -z "${CODEX_THREAD_ID+x}" ] || [ "${CODEX_THREAD_ID-}" != "${__CODEX_SNAPSHOT_OVERRIDE_0}" ]; then export CODEX_THREAD_ID="${__CODEX_SNAPSHOT_OVERRIDE_0}"; else export CODEX_THREAD_ID; fi',
      "else builtin unset CODEX_THREAD_ID 2>/dev/null || command unset CODEX_THREAD_ID; fi",
      "builtin unset __CODEX_SNAPSHOT_OVERRIDE_SET_0 __CODEX_SNAPSHOT_OVERRIDE_0 2>/dev/null || command unset __CODEX_SNAPSHOT_OVERRIDE_SET_0 __CODEX_SNAPSHOT_OVERRIDE_0",
      `if [ -n "\${PATH:-}" ]; then export PATH='/fixture/codex-path':"$PATH"; else export PATH='/fixture/codex-path'; fi`,
      "",
    ].join("\n")
    const wrap = (body: string) => `${snapshot}\nexec '/bin/sh' -c ${quotePosixShellArg(body)}`
    for (const body of [
      "df -h .",
      'command df -h "$HOME"',
      "du -sh . | head -1",
      "df -h '.' && pnpm store prune",
    ]) {
      const result = await run(wrap(body))
      expect(result.exitCode, result.stderr).toBe(0)
      expect(result.stdout).not.toBe("")
    }
    for (const request of [
      wrap("df -h && pnpm build"),
      wrap("df -h\npnpm build"),
      wrap("df -h $(pnpm build)"),
      wrap("df -h").replace("swiz-shell-test.123.sh", "other.123.sh"),
      wrap("df -h").replace("${CODEX_THREAD_ID-}", "$(pnpm build)"),
      wrap("df -h").replace("\n\nexec", "\npnpm build\n\nexec"),
      wrap("df -h").replace("'df -h'", '"df -h $(pnpm build)"'),
      `${wrap("df -h")} && pnpm build`,
    ]) {
      const result = await run(request)
      expect(result.exitCode, result.stderr).toBe(1)
      expect(result.stderr).toContain("Low disk space")
      expect(result.stdout).toBe("")
    }
  }, 30000)

  test.each([
    "printf already-started && command tsc",
    "git push origin main",
    "pnpm run custom",
    "pnpm cache prune && pnpm build",
  ])(
    `${shell} blocks the full Codex launch on low disk: %s`,
    async (command) => {
      const run = await shellProbe(shell)
      const result = await run(command)
      expect(result.exitCode, result.stderr).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("5 GiB")
    },
    30000
  )

  test(`${shell} rechecks the disk for chained work and nested volumes`, async () => {
    const run = await shellProbe(shell)
    const chain = await run("pnpm lint && pnpm typecheck", "typecheck")
    expect(chain.exitCode, chain.stderr).not.toBe(0)
    expect(chain.stdout.trim()).toBe("ran lint")
    expect(chain.stderr).toContain("typecheck")
    const differentVolume = await run("pnpm --dir small build", "healthy")
    expect(differentVolume.exitCode).not.toBe(0)
    expect(differentVolume.stdout).toBe("")
  }, 30000)

  test(`${shell} checks RAM at launch and before each wrapped command`, async () => {
    const run = await shellProbe(shell)
    const initial = await run("printf already-started && command tsc", "healthy", {
      LOW_RAM_AT: "initial",
    })
    expect(initial.exitCode).toBe(1)
    expect(initial.stdout).toBe("")
    expect(initial.stderr).toContain("Low memory")
    expect(initial.stderr).toContain("2 GiB")
    expect(initial.stderr).not.toContain("Low disk")
    const chain = await run("pnpm lint && pnpm typecheck", "healthy", { LOW_RAM_AT: "typecheck" })
    expect(chain.exitCode).not.toBe(0)
    expect(chain.stdout.trim()).toBe("ran lint")
    expect(chain.stderr).toContain("Low memory")
  }, 30000)

  test(`${shell} keeps the original RAM decision when applying settings`, async () => {
    const run = await shellProbe(shell)
    for (const sample of ["once", "unavailable"]) {
      const blocked = await run("command tsc", "healthy", { LOW_RAM_AT: sample })
      expect(blocked.exitCode, blocked.stderr).toBe(1)
      expect(blocked.stdout).toBe("")
      expect(blocked.stderr).toContain(sample === "once" ? "Low memory" : "could not verify")
    }
    const recovered = await run("command tsc", "healthy", { LOW_RAM_AT: "retry" })
    expect(recovered.exitCode, recovered.stderr).toBe(0)
    expect(recovered.stdout.trim()).toBe("ran")
  }, 30000)

  test(`${shell} reports both shortfalls and preserves recovery`, async () => {
    const run = await shellProbe(shell)
    const both = await run("pnpm build", "initial", { LOW_RAM_AT: "initial" })
    expect(both.exitCode).not.toBe(0)
    expect(both.stderr).toContain("Low memory")
    expect(both.stderr).toContain("Low disk space")
    expect(both.stdout).toBe("")
    const recovery = await run("df -k . && pnpm store prune", "initial", { LOW_RAM_AT: "initial" })
    expect(recovery.exitCode, recovery.stderr).toBe(0)
    expect(recovery.stdout).toContain("ran store prune")
  }, 30000)

  test(`${shell} preserves recovery commands, the exact boundary and non-Codex shells`, async () => {
    const run = await shellProbe(shell)
    for (const command of [
      "df -k .",
      "pnpm store prune",
      "pnpm cache prune --yes",
      "npm cache verify --offline",
      "yarn cache clean",
    ]) {
      const result = await run(command)
      expect(result.exitCode, result.stderr).toBe(0)
    }
    const incompatible = await run("npm install", "healthy")
    expect(incompatible.exitCode).not.toBe(0)
    expect(incompatible.stdout).toBe("")
    const healthy = await run("pnpm run custom", "healthy")
    expect(healthy.stdout.trim()).toBe("ran run custom")
    for (const extra of [
      { PARENT_NAME: "other" },
      { CODEX_THREAD_ID: "" },
      { CODEX_TOOL_CALL_ID: "" },
    ]) {
      const outside = await run("pnpm run custom", "initial", extra)
      expect(outside.stdout.trim()).toBe("ran run custom")
    }
  }, 30000)
}
