import { resolve } from "node:path"
import { type BoomerangRequest, boomerangRequestSchema } from "../boomerang.ts"
import { runBoomerang } from "../boomerang-runner.ts"
import { claimShutdownSignals } from "../shutdown-claim.ts"
import type { Command } from "../types.ts"

export function parseBoomerangArgs(args: string[], cwd = process.cwd()): BoomerangRequest {
  const request: BoomerangRequest = {
    requestId: crypto.randomUUID(),
    cwd,
    timeoutSeconds: 60,
    env: {},
    command: [],
  }
  let index = 0
  for (; index < args.length; index++) {
    const flag = args[index]!
    if (flag === "--") {
      request.command = args.slice(index + 1)
      break
    }
    if (!["--request-id", "--cwd", "--timeout", "--env"].includes(flag))
      throw new Error(
        `Unknown Boomerang option: ${flag}. Put the absolute executable and its arguments after --.`
      )
    const value = args[++index]
    if (value === undefined) throw new Error(`Missing value for ${flag}`)
    if (flag === "--request-id") request.requestId = value
    else if (flag === "--cwd") request.cwd = resolve(cwd, value)
    else if (flag === "--timeout") request.timeoutSeconds = Number(value)
    else {
      const separator = value.indexOf("=")
      if (separator < 1) throw new Error("--env requires KEY=VALUE")
      request.env[value.slice(0, separator)] = value.slice(separator + 1)
    }
  }
  return boomerangRequestSchema.parse(request)
}

export const boomerangCommand: Command = {
  name: "boomerang",
  description: "Run an approved command through a temporary same-user macOS LaunchAgent",
  usage:
    "swiz boomerang [--request-id <id>] [--cwd <dir>] [--timeout <seconds>] [--env KEY=VALUE] -- <absolute-executable> [args...]",
  passthroughOptions: true,
  options: [
    {
      flags: "--request-id <id>",
      description: "Receipt ID from SwizBoomerang prepare (otherwise generated)",
    },
    { flags: "--cwd <dir>", description: "Working directory; defaults to the caller's directory" },
    { flags: "--timeout <seconds>", description: "Command timeout, 1–900 seconds; default 60" },
    { flags: "--env KEY=VALUE", description: "Explicit child environment override; repeatable" },
  ],
  async run(args) {
    const request = parseBoomerangArgs(args)
    const controller = new AbortController()
    const interrupt = () => controller.abort("SIGINT")
    const terminate = () => controller.abort("SIGTERM")
    const release = claimShutdownSignals()
    process.on("SIGINT", interrupt)
    process.on("SIGTERM", terminate)
    try {
      const result = await runBoomerang(request, {
        signal: controller.signal,
        output: (stream, chunk) =>
          new Promise<void>((resolveWrite, reject) => {
            process[stream].write(chunk, (error) => (error ? reject(error) : resolveWrite()))
          }),
      })
      process.stderr.write(
        `\nSwizBoomerang ${result.requestId}: exit ${result.exitCode}; cleanup ${result.cleanup}; ${result.service}\n`
      )
      if (result.error) process.stderr.write(`${result.error}\n`)
      if (result.retainedDirectory)
        process.stderr.write(`Retained diagnostics: ${result.retainedDirectory}\n`)
      process.exitCode = result.exitCode
    } finally {
      process.removeListener("SIGINT", interrupt)
      process.removeListener("SIGTERM", terminate)
      release()
    }
  },
}
