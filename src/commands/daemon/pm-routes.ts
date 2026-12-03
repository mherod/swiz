import { PmOutput } from "../pm/output.ts"
import {
  PM_PROTOCOL,
  type PmEvent,
  type PmRequest,
  pmInputSchema,
  pmRequestSchema,
} from "../pm/protocol.ts"
import { runPm } from "../pm/runner.ts"
import { PmInput, withPmRuntime } from "../pm/runtime.ts"
import { ScriptFailure } from "../pm/scripts.ts"

interface Job {
  controller: AbortController
  input: PmInput
  done: Promise<void>
}

function checkClient(req: Request): boolean {
  return (
    new URL(req.url).hostname === "127.0.0.1" &&
    !req.headers.has("origin") &&
    !["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site") ?? "") &&
    req.headers.get("x-swiz-pm-protocol") === PM_PROTOCOL &&
    req.headers.get("content-type")?.split(";")[0] === "application/json"
  )
}

async function readBody(req: Request): Promise<unknown> {
  if (!req.body) throw new Error("Missing request body")
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 1024 * 1024) throw new Error("Package-manager request exceeds 1 MiB")
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString())
  } finally {
    await reader.cancel()
  }
}

/** Owns package IO in the daemon process; no CLI subprocess or local fallback. */
export class PmService {
  private readonly jobs = new Map<string, Job>()
  private closing = false

  async handle(req: Request): Promise<Response> {
    if (!checkClient(req))
      return new Response("Local package-manager client required", { status: 403 })
    try {
      const body = await readBody(req)
      if (new URL(req.url).pathname === "/pm/input") return await this.input(body)
      const request = pmRequestSchema.parse(body)
      if (this.closing || this.jobs.size >= 4)
        return new Response("Package-manager daemon is busy; retry when a job finishes", {
          status: 503,
        })
      return this.start(req, request)
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400 }
      )
    }
  }

  private async input(body: unknown): Promise<Response> {
    const request = pmInputSchema.parse(body)
    const job = this.jobs.get(request.id)
    if (!job) return new Response("Package-manager job has finished", { status: 410 })
    try {
      if (request.data) await job.input.write(Buffer.from(request.data, "base64"))
      if (request.end) await job.input.end()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPIPE")
        return new Response("Package-manager subprocess closed stdin", { status: 410 })
      throw error
    }
    return new Response(null, { status: 204 })
  }

  private start(req: Request, request: PmRequest): Response {
    const id = crypto.randomUUID()
    const job: Job = {
      controller: new AbortController(),
      input: new PmInput(),
      done: Promise.resolve(),
    }
    const abort = () => job.controller.abort(new Error("Package-manager client disconnected"))
    const output = new PmOutput(abort)
    job.controller.signal.addEventListener("abort", () => output.close(), { once: true })
    req.signal.addEventListener("abort", abort, { once: true })
    if (req.signal.aborted) abort()
    this.jobs.set(id, job)
    job.done = this.execute(id, request, job, output).finally(() => {
      req.signal.removeEventListener("abort", abort)
      this.jobs.delete(id)
    })
    return new Response(output.stream, {
      headers: {
        "content-type": "application/x-ndjson",
        "cache-control": "no-store",
        "x-swiz-pm-protocol": PM_PROTOCOL,
      },
    })
  }

  private async execute(id: string, request: PmRequest, job: Job, writer: PmOutput): Promise<void> {
    const send = (event: PmEvent) => writer.write(event)
    const output = async (type: "stdout" | "stderr", data: string | Uint8Array) => {
      const bytes = typeof data === "string" ? Buffer.from(data) : data
      for (let offset = 0; offset < bytes.length; offset += 65536)
        await send({
          type,
          data: Buffer.from(bytes.subarray(offset, offset + 65536)).toString("base64"),
        })
    }
    let code = 0
    try {
      await send({ type: "start", id, pid: process.pid })
      await withPmRuntime(
        {
          cwd: request.cwd,
          env: request.env,
          signal: job.controller.signal,
          input: job.input,
          stdout: (data) => output("stdout", data),
          stderr: (data) => output("stderr", data),
        },
        () => runPm(request.args, request.cwd)
      )
    } catch (error) {
      code = error instanceof ScriptFailure ? error.exitCode : 1
      if (!job.controller.signal.aborted)
        await output("stderr", `${error instanceof Error ? error.message : String(error)}\n`).catch(
          () => {}
        )
    } finally {
      if (!job.controller.signal.aborted) await send({ type: "exit", code }).catch(() => {})
      writer.close()
    }
  }

  async close(): Promise<void> {
    this.closing = true
    const jobs = [...this.jobs.values()]
    for (const job of jobs) job.controller.abort(new Error("Package-manager daemon is stopping"))
    await Promise.all(jobs.map((job) => job.done))
  }
}

export const packageManagerService = new PmService()

export async function handlePmRoutes(req: Request, url: URL): Promise<Response | null> {
  if (!["/pm/run", "/pm/input"].includes(url.pathname)) return null
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  return packageManagerService.handle(req)
}
