import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  getIssueStore,
  ISSUE_STORE_RETENTION,
  resetIssueStore,
  startIssueStoreMaintenance,
} from "./issue-store.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-maintenance-contention-")

test("scheduled maintenance leaves the event loop responsive while a writer holds the database", async () => {
  const path = join(await temp.create(), "issues.db")
  const store = getIssueStore(path)
  const old = Date.now() - ISSUE_STORE_RETENTION.staleRowMaxAgeMs - 1000
  store.recordSessionEdit("project", "stale", "/stale.ts", old)
  const writer = new Database(path)
  writer.exec("BEGIN IMMEDIATE")
  const stop = startIssueStoreMaintenance(path, 0)
  try {
    const started = performance.now()
    await Bun.sleep(500)
    writer.exec("ROLLBACK")
    expect(performance.now() - started).toBeLessThan(2_500)
    const deadline = performance.now() + 4_000
    while (store.listSessionEdits("project", "stale").length && performance.now() < deadline) {
      await Bun.sleep(25)
    }
    expect(store.listSessionEdits("project", "stale")).toHaveLength(0)
  } finally {
    stop()
    writer.close()
    resetIssueStore()
  }
}, 10_000)
