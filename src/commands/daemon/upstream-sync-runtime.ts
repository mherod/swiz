import type { UpstreamSyncResult } from "../../issue-store.ts"
import { PendingRequestRegistry, RpcFailure } from "./cache/worker-rpc.ts"

export type UpstreamWorkerRequest =
  | { type: "sync"; id: string; repo: string; cwd: string }
  | { type: "cancel"; id: string }
  | { type: "close" }

export type UpstreamWorkerResponse =
  | { id: string; ok: true; result: UpstreamSyncResult }
  | { id: string; ok: false }

/** GitHub process launches and SQLite refreshes must not block the HTTP event loop. */
export class UpstreamSyncRuntime {
  private worker: Worker | null = null
  private closed = false
  private readonly requests = new PendingRequestRegistry({
    defaultTimeoutMs: 35_000,
    maxPending: 32,
  })

  constructor(private readonly workerUrl = new URL("./upstream-sync-worker.ts", import.meta.url)) {}

  async run(repo: string, cwd: string, signal?: AbortSignal): Promise<UpstreamSyncResult> {
    if (this.closed) throw new RpcFailure("CLOSED")
    if (signal?.aborted) throw new RpcFailure("ABORTED")
    const worker = this.ensureWorker()
    let requestId: string | undefined
    try {
      return await this.requests.request<UpstreamSyncResult>(
        (id) => {
          requestId = id
          worker.postMessage({ type: "sync", id, repo, cwd } satisfies UpstreamWorkerRequest)
        },
        { signal, label: "upstream-sync" }
      )
    } finally {
      if (requestId && this.worker === worker) {
        worker.postMessage({ type: "cancel", id: requestId } satisfies UpstreamWorkerRequest)
      }
    }
  }

  close(): void {
    this.closed = true
    this.requests.close()
    const worker = this.worker
    this.worker = null
    if (worker) {
      worker.postMessage({ type: "close" } satisfies UpstreamWorkerRequest)
      /** Give cancellation a turn to terminate child processes before retiring the worker. */
      const timer = setTimeout(() => worker.terminate(), 1_000)
      timer.unref()
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const worker = new Worker(this.workerUrl, { type: "module" })
    worker.onmessage = (event: MessageEvent<UpstreamWorkerResponse>) => {
      if (this.worker !== worker) return
      const message = event.data
      if (message.ok) this.requests.resolve(message.id, message.result)
      else this.requests.reject(message.id, new RpcFailure("REMOTE"))
    }
    worker.onerror = () => {
      if (this.worker !== worker) return
      this.worker = null
      this.requests.rejectAll(new RpcFailure("WORKER_EXIT"))
      worker.terminate()
    }
    this.worker = worker
    return worker
  }
}
