import manifest from "../../../../package.json" with { type: "json" }
import { type DaemonStatus, probeDaemonStatus } from "../../daemon/daemon-admin.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"

export function diagnoseBunRuntime(daemon: DaemonStatus | null): CheckResult {
  const expected = manifest.packageManager.slice("bun@".length)
  const versions = `CLI v${Bun.version}, project v${expected}`
  const name = "Bun runtime"
  if (!daemon) {
    return {
      name,
      status: "warn",
      detail: `${versions}, daemon status unknown (could not inspect the LaunchAgent)`,
    }
  }
  if (!daemon.healthy) {
    const state = !daemon.installed
      ? "not installed"
      : !daemon.loaded
        ? "not loaded"
        : "unreachable"
    return { name, status: "warn", detail: `${versions}, daemon ${state}` }
  }
  if (!daemon.bunVersion) {
    return {
      name,
      status: "warn",
      detail: `${versions}, daemon version unknown — run swiz daemon --restart`,
    }
  }
  const detail = `${versions}, daemon v${daemon.bunVersion}`
  if (daemon.bunVersion !== expected) {
    return {
      name,
      status: "fail",
      detail: `${detail} — run bun install --frozen-lockfile then swiz daemon --install`,
    }
  }
  return { name, status: "pass", detail }
}

export const bunRuntimeCheck: DiagnosticCheck = {
  name: "bun-runtime",
  async run() {
    return diagnoseBunRuntime(await probeDaemonStatus())
  },
}
