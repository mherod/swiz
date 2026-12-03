import { debugLog } from "./debug.ts"
import { IssueStore } from "./issue-store.ts"

self.onmessage = (event: MessageEvent<string>) => {
  try {
    const store = new IssueStore(event.data)
    try {
      const result = store.maintain()
      debugLog(
        `[swiz] IssueStore maintenance: deleted ${result.deletedRows} rows, vacuumed=${result.vacuumed}, ${result.bytes} bytes`
      )
    } finally {
      store.close()
    }
  } catch (err) {
    debugLog(`[swiz] IssueStore maintenance failed: ${err}`)
  }
  self.postMessage(null)
}
