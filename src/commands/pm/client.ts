import { once } from "node:events"
import { PM_PROTOCOL, type PmEvent, pmEventSchema, pmHeaders } from "./protocol.ts"

export interface PmClientOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  origin?: string
  signal?: AbortSignal
  stdin?: ReadableStream<Uint8Array> | null
  stdout?: (data: Uint8Array) => Promise<void>
  stderr?: (data: Uint8Array) => Promise<void>
  onStart?: (id: string, pid: number) => void
}

function daemonOrigin(options: PmClientOptions): string {
  const env = options.env ?? process.env
  const url = new URL(
    options.origin ?? env.SWIZ_DAEMON_ORIGIN ?? `http://127.0.0.1:${env.SWIZ_DAEMON_PORT ?? 7943}`
  )
  if (!isLoopbackUrl(url))
    throw new Error("swiz pm requires a loopback daemon at http://127.0.0.1:<port>")
  return url.origin
}

function isLoopbackUrl(url: URL): boolean {
  return !(
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
}

async function writeOutput(stream: NodeJS.WriteStream, data: Uint8Array): Promise<void> {
  if (!stream.write(data)) await once(stream, "drain")
}

async function sendInput(
  origin: string,
  id: string,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal
): Promise<void> {
  const send = async (data: object) => {
    const response = await fetch(`${origin}/pm/input`, {
      method: "POST",
      headers: pmHeaders(),
      body: JSON.stringify({ id, ...data }),
      signal,
    })
    if (response.status === 410) return false
    if (!response.ok) throw new Error(`Daemon rejected package-manager stdin (${response.status})`)
    return true
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      await send({ end: true })
      return
    }
    for (let offset = 0; offset < value.length; offset += 65536)
      if (
        !(await send({
          data: Buffer.from(value.subarray(offset, offset + 65536)).toString("base64"),
        }))
      )
        return
  }
}

async function readEvents(
  response: Response,
  receive: (event: PmEvent) => Promise<void>
): Promise<void> {
  if (!response.body) throw new Error("Package-manager daemon returned an empty response")
  const decoder = new TextDecoder()
  let pending = ""
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true })
    if (pending.length > 1024 * 1024) throw new Error("Invalid package-manager response size")
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline < 0) break
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      await receive(pmEventSchema.parse(JSON.parse(line)))
    }
  }
  if (pending || decoder.decode()) throw new Error("Truncated package-manager daemon response")
}

async function startRequest(
  args: string[],
  options: PmClientOptions,
  origin: string,
  controller: AbortController
): Promise<Response> {
  const timer = setTimeout(
    () => controller.abort(new Error("Package-manager daemon did not respond")),
    3000
  )
  try {
    const request = {
      method: "POST",
      headers: pmHeaders(),
      signal: controller.signal,
      // Quiet installs can exceed Bun's socket idle deadline; cancellation still owns their lifetime.
      timeout: false,
      body: JSON.stringify({
        args,
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
      }),
    }
    const response = await fetch(`${origin}/pm/run`, request)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Package-manager daemon returned HTTP ${response.status}`)
    }
    if (response.headers.get("x-swiz-pm-protocol") !== PM_PROTOCOL) {
      await response.body?.cancel()
      throw new Error("Package-manager daemon protocol is incompatible")
    }
    return response
  } catch (error) {
    throw new Error(
      `swiz pm requires a current running daemon; run swiz daemon restart. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  } finally {
    clearTimeout(timer)
  }
}

function watchCancellation(controller: AbortController, signal?: AbortSignal) {
  const state = {
    interrupted: undefined as number | undefined,
    close: () => {
      signal?.removeEventListener("abort", abort)
      process.removeListener("SIGINT", interrupt)
      process.removeListener("SIGTERM", terminate)
    },
  }
  const abort = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  const interrupt = () => {
    state.interrupted = 130
    controller.abort()
  }
  const terminate = () => {
    state.interrupted = 143
    controller.abort()
  }
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", terminate)
  return state
}

class ClientJob {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private input?: Promise<void>
  private started = false
  private exitCode?: number
  inputError: unknown

  constructor(
    private readonly options: PmClientOptions,
    private readonly origin: string,
    private readonly controller: AbortController
  ) {
    const stdin =
      options.stdin === null ? new Blob([]).stream() : (options.stdin ?? Bun.stdin.stream())
    this.reader = stdin.getReader()
  }

  async receive(event: PmEvent): Promise<void> {
    if (this.exitCode !== undefined)
      throw new Error("Daemon sent output after package-manager exit")
    if (event.type === "start") {
      this.start(event)
      return
    }
    if (!this.started) throw new Error("Daemon did not identify the package-manager job")
    if (event.type === "exit") this.exitCode = event.code
    else await this.output(event)
  }

  private start(event: Extract<PmEvent, { type: "start" }>): void {
    if (this.started) throw new Error("Daemon sent duplicate package-manager job")
    this.started = true
    this.options.onStart?.(event.id, event.pid)
    this.input = sendInput(this.origin, event.id, this.reader, this.controller.signal)
    void this.input.catch((error: unknown) => {
      this.inputError = error
      this.controller.abort(error)
    })
  }

  private async output(event: Extract<PmEvent, { type: "stdout" | "stderr" }>): Promise<void> {
    const write =
      event.type === "stdout"
        ? (this.options.stdout ?? ((data) => writeOutput(process.stdout, data)))
        : (this.options.stderr ?? ((data) => writeOutput(process.stderr, data)))
    await write(Buffer.from(event.data, "base64"))
  }

  result(): number {
    if (this.exitCode === undefined)
      throw new Error(
        "Daemon connection ended before completion; inspect the project before retrying"
      )
    return this.exitCode
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {})
    await this.input?.catch(() => {})
  }
}

/** Transport only. Package files, registry traffic, cache and subprocesses belong to the daemon. */
export async function runPmViaDaemon(
  args: string[],
  options: PmClientOptions = {}
): Promise<number> {
  const origin = daemonOrigin(options)
  const controller = new AbortController()
  const cancellation = watchCancellation(controller, options.signal)
  const job = new ClientJob(options, origin, controller)
  try {
    const response = await startRequest(args, options, origin, controller)
    await readEvents(response, (event) => job.receive(event))
    return job.result()
  } catch (error) {
    if (cancellation.interrupted !== undefined) return cancellation.interrupted
    throw job.inputError ?? error
  } finally {
    controller.abort()
    await job.close()
    cancellation.close()
  }
}
