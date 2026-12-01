import { syncUpstreamState } from "../../issue-store.ts"
import type { UpstreamWorkerRequest, UpstreamWorkerResponse } from "./upstream-sync-runtime.ts"

const active = new Map<string, AbortController>()
let closing = false

async function runSync(message: Extract<UpstreamWorkerRequest, { type: "sync" }>): Promise<void> {
  const controller = new AbortController()
  active.set(message.id, controller)
  try {
    const result = await syncUpstreamState(message.repo, message.cwd, {
      signal: controller.signal,
    })
    if (!controller.signal.aborted) {
      self.postMessage({ id: message.id, ok: true, result } satisfies UpstreamWorkerResponse)
    }
  } catch {
    self.postMessage({ id: message.id, ok: false } satisfies UpstreamWorkerResponse)
  } finally {
    active.delete(message.id)
  }
}

self.onmessage = (event: MessageEvent<UpstreamWorkerRequest>) => {
  const message = event.data
  if (message.type === "close") {
    closing = true
    for (const controller of active.values()) controller.abort()
  } else if (message.type === "cancel") {
    active.get(message.id)?.abort()
  } else if (!closing) {
    void runSync(message)
  }
}
