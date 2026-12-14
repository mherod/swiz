import { once } from "node:events"
import { createReadStream } from "node:fs"
import { GH_CALL_LIMIT_EXIT_CODE, GhCallLimitReached, reserveGhCall } from "./gh-call-window.ts"
import { observeGhResult } from "./gh-response.ts"
import { GithubNetworkError } from "./github-network.ts"

const CAPTURE_BYTES = 16 * 1024

async function write(sink: NodeJS.WriteStream, bytes: Uint8Array): Promise<void> {
  if (bytes.length && !sink.write(bytes)) await once(sink, "drain")
}

/** Keep small noninteractive responses quiet until classified. Large payloads stream unchanged. */
async function capture(
  stream: AsyncIterable<Uint8Array>,
  sink: NodeJS.WriteStream,
  keep: "head" | "tail"
) {
  let sample = Buffer.alloc(0)
  let streaming = false
  for await (const chunk of stream) {
    // Prompts and carriage-return progress must reach a terminal before gh exits.
    const prompt = sink.isTTY && (chunk.at(-1) !== 10 || chunk.includes(13))
    if (!streaming && (prompt || sample.length + chunk.length > CAPTURE_BYTES)) {
      await write(sink, sample)
      streaming = true
    }
    if (streaming) await write(sink, chunk)
    if (keep === "head") {
      const prefix = chunk.subarray(0, CAPTURE_BYTES - sample.length)
      if (prefix.length) sample = Buffer.concat([sample, prefix])
    } else {
      sample = Buffer.concat([sample, chunk.subarray(-CAPTURE_BYTES)]).subarray(-CAPTURE_BYTES)
    }
  }
  return { text: sample.toString(), flush: () => (streaming ? undefined : write(sink, sample)) }
}

interface Options {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  stdin?: "inherit" | "ignore"
}

function isApiCommand(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--repo" || arg === "-R") i++
    else if (!arg.startsWith("-")) return arg === "api"
  }
  return false
}

async function finish(
  status: Promise<number>,
  stderr: AsyncIterable<Uint8Array>,
  stdout: AsyncIterable<Uint8Array> | undefined,
  included: boolean
): Promise<number> {
  const [exitCode, out, err] = await Promise.all([
    status,
    stdout ? capture(stdout, process.stdout, "head") : undefined,
    capture(stderr, process.stderr, "tail"),
  ])
  observeGhResult({ exitCode, stdout: out?.text ?? "", stderr: err.text }, included)
  await out?.flush()
  await err.flush()
  return exitCode
}

/** Caller reserves the subprocess once, after completing any identity checks. */
export async function runGhPassthrough(args: string[], options: Options = {}): Promise<number> {
  const api = isApiCommand(args)
  const included = api && (args.includes("--include") || args.includes("-i"))
  const proc = Bun.spawn(["gh", ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin ?? "inherit",
    stdout: api && !process.stdout.isTTY ? "pipe" : "inherit",
    stderr: "pipe",
  })
  const timer =
    options.timeoutMs === undefined ? undefined : setTimeout(() => proc.kill(), options.timeoutMs)
  try {
    return await finish(proc.exited, proc.stderr, proc.stdout ?? undefined, included)
  } finally {
    clearTimeout(timer)
  }
}

if (import.meta.main) {
  try {
    const [mode, ...args] = process.argv.slice(2)
    if (mode === "observe-chain") {
      const [statusPath, subcommand, ...ghArgs] = args
      // Use the shell's already-open descriptors. Reopening a named pipe after its
      // writer has exited would wait for another writer.
      const stderr = createReadStream("", { fd: 0, autoClose: false })
      const stdout =
        subcommand === "api" && !process.stdout.isTTY
          ? createReadStream("", { fd: 3, autoClose: false })
          : undefined
      // The shell writes the status before closing stderr.
      const status = once(stderr, "end").then(async () =>
        Number(await Bun.file(statusPath!).text())
      )
      process.exitCode = await finish(
        status,
        stderr,
        stdout,
        ghArgs.includes("--include") || ghArgs.includes("-i")
      )
    } else {
      reserveGhCall()
      process.exitCode = await runGhPassthrough(args)
    }
  } catch (error) {
    if (error instanceof GithubNetworkError) {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    } else if (error instanceof GhCallLimitReached) process.exitCode = GH_CALL_LIMIT_EXIT_CODE
    else throw error
  }
}
