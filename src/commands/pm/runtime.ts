import { AsyncLocalStorage } from "node:async_hooks"
import { homedir } from "node:os"

type Output = (data: string | Uint8Array) => Promise<void>

/** Input belongs to one request, never to the daemon's own terminal. */
export class PmInput {
  private sink?: Bun.FileSink
  private pending: Uint8Array[] = []
  private size = 0
  private ended = false
  private operations = Promise.resolve()

  private serialize(action: () => Promise<void>): Promise<void> {
    const result = this.operations.then(action)
    this.operations = result.catch(() => {})
    return result
  }

  async write(data: Uint8Array): Promise<void> {
    return this.serialize(() => this.writeToSink(data))
  }

  private async writeToSink(data: Uint8Array): Promise<void> {
    if (this.ended) throw new Error("Package-manager input is already closed")
    if (this.sink) {
      await this.sink.write(data)
      await this.sink.flush()
    } else {
      this.size += data.length
      if (this.size > 1024 * 1024) throw new Error("Package-manager stdin buffer exceeds 1 MiB")
      this.pending.push(data)
    }
  }

  async attach(sink: Bun.FileSink): Promise<void> {
    return this.serialize(async () => {
      this.sink = sink
      for (const data of this.pending) await sink.write(data)
      this.pending = []
      this.size = 0
      await sink.flush()
      if (this.ended) await sink.end()
    })
  }

  async detach(): Promise<void> {
    return this.serialize(async () => {
      this.sink = undefined
    })
  }

  async end(): Promise<void> {
    return this.serialize(async () => {
      if (this.ended) return
      this.ended = true
      await this.sink?.end()
    })
  }
}

export interface PmRuntime {
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  stdout: Output
  stderr: Output
  input?: PmInput
}

const runtimes = new AsyncLocalStorage<PmRuntime>()
const localSignal = new AbortController().signal

/** Core tests may supply a runtime directly; the production CLI only uses transport. */
export function pmRuntime(): PmRuntime {
  return (
    runtimes.getStore() ?? {
      cwd: process.cwd(),
      env: process.env,
      signal: localSignal,
      stdout: async (data) => {
        process.stdout.write(data)
      },
      stderr: async (data) => {
        process.stderr.write(data)
      },
    }
  )
}

export function pmHome(): string {
  return pmRuntime().env.HOME ?? homedir()
}

export function withPmRuntime<T>(runtime: PmRuntime, action: () => Promise<T>): Promise<T> {
  return runtimes.run(runtime, action)
}
