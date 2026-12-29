import { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { evaluatePosttooluseSessionEdits } from "../hooks/posttooluse-session-edits.ts"
import { evaluatePretooluseSessionEdits } from "../hooks/pretooluse-session-edits.ts"
import { getGitClient } from "./git/client.ts"
import { getIssueStore, resetIssueStore } from "./issue-store.ts"
import { SessionEditObservationStore } from "./session-edit-observations.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "./session-file-claims.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-observation-contention-")
afterEach(resetIssueStore)

async function fixture() {
  const directory = await temp.create()
  const cwd = canonicalClaimPath(join(directory, "repo"))
  expect((await getGitClient().run(["init", "-q", cwd], { cwd: directory })).exitCode).toBe(0)
  const dbPath = join(directory, "issues.db")
  const store = getIssueStore(dbPath)
  const input = {
    cwd,
    session_id: "contention-owner",
    tool_use_id: "contention-call",
    tool_name: "Bash",
    tool_input: { command: "bun script.ts" },
  }
  return { cwd, dbPath, store, input, project: fileClaimProjectKey(cwd) }
}

function lockWriter(writer: Database) {
  writer.exec("BEGIN IMMEDIATE")
  let locked = true
  return () => {
    if (locked) writer.exec("ROLLBACK")
    locked = false
  }
}

describe("edit observation database contention", () => {
  test("allows a timer to release another writer before capturing the baseline", async () => {
    const directory = await temp.create()
    const cwd = join(directory, "repo")
    expect((await getGitClient().run(["init", "-q", cwd], { cwd: directory })).exitCode).toBe(0)
    const dbPath = join(directory, "issues.db")
    const store = getIssueStore(dbPath)
    const writer = new Database(dbPath)
    const begin = store.editObservations.begin.bind(store.editObservations)
    let locked = false
    let released = false
    let started = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const observed = spyOn(store.editObservations, "begin").mockImplementation((...args) => {
      if (!started) {
        started = true
        writer.exec("BEGIN IMMEDIATE")
        locked = true
        timer = setTimeout(() => {
          writer.exec("ROLLBACK")
          locked = false
          released = true
        }, 25)
      }
      return begin(...args)
    })
    const input = {
      cwd,
      session_id: "contention-owner",
      tool_use_id: "contention-call",
      tool_name: "Bash",
      tool_input: { command: "bun script.ts" },
    }
    try {
      const result = await evaluatePretooluseSessionEdits(input)
      expect(released).toBe(true)
      expect(result).toEqual({})
      expect(
        store.editObservations.get(fileClaimProjectKey(cwd), input.session_id, input.tool_use_id)
          ?.snapshot
      ).toBe("{}")
    } finally {
      clearTimeout(timer)
      if (locked) writer.exec("ROLLBACK")
      observed.mockRestore()
      writer.close()
    }
  }, 10_000)

  test.each(["timeout", "abort", "non-busy"] as const)(
    "%s restores the connection timeout and leaves no baseline",
    async (failure) => {
      const { dbPath } = await fixture()
      const db = new Database(dbPath)
      const writer = new Database(dbPath)
      const observations = new SessionEditObservationStore(db)
      db.exec("PRAGMA busy_timeout = 1234")
      const release = lockWriter(writer)
      const controller = new AbortController()
      let attempts = 0
      const timer =
        failure === "abort"
          ? setTimeout(() => controller.abort(new Error("caller cancelled")), 10)
          : undefined
      try {
        await expect(
          observations.retryBusy(
            () => {
              attempts++
              if (failure === "non-busy") throw new Error("not a database lock")
              return observations.begin("project", "owner", "call")
            },
            { signal: controller.signal, timeoutMs: failure === "abort" ? 1000 : 50 }
          )
        ).rejects.toThrow(
          failure === "abort"
            ? "cancelled"
            : failure === "non-busy"
              ? "not a database lock"
              : /busy|database is locked/
        )
        expect(db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(1234)
        expect(observations.get("project", "owner", "call")).toBeNull()
        if (failure === "non-busy") expect(attempts).toBe(1)
      } finally {
        clearTimeout(timer)
        release()
        writer.close()
        db.close()
      }
    }
  )

  test.each(["begin", "saveWithRetry"] as const)(
    "cancellation during %s does not leave an unfinished observation",
    async (method) => {
      const { store, input, project, dbPath } = await fixture()
      const writer = new Database(dbPath)
      const controller = new AbortController()
      let release = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      let abortTimer: ReturnType<typeof setTimeout> | undefined
      let started = false
      const startLock = () => {
        if (started) return
        started = true
        release = lockWriter(writer)
        abortTimer = setTimeout(() => controller.abort(), 10)
        timer = setTimeout(release, 30)
      }
      const begin = store.editObservations.begin.bind(store.editObservations)
      const save = store.editObservations.saveWithRetry.bind(store.editObservations)
      const observed =
        method === "begin"
          ? spyOn(store.editObservations, "begin").mockImplementation((...args) => {
              startLock()
              return begin(...args)
            })
          : spyOn(store.editObservations, "saveWithRetry").mockImplementation((...args) => {
              startLock()
              return save(...args)
            })
      try {
        expect(
          JSON.stringify(await evaluatePretooluseSessionEdits(input, { signal: controller.signal }))
        ).toContain("incomplete")
        expect(started).toBe(true)
        expect(store.editObservations.get(project, input.session_id, input.tool_use_id)).toBeNull()
        expect(store.listSessionEdits(project, input.session_id)).toEqual([])
      } finally {
        clearTimeout(timer)
        clearTimeout(abortTimer)
        release()
        observed.mockRestore()
        writer.close()
      }
    }
  )

  test("late sibling cancellation yields until cleanup can delete the baseline", async () => {
    const { store, input, project, dbPath } = await fixture()
    const writer = new Database(dbPath)
    const controller = new AbortController()
    await evaluatePretooluseSessionEdits(input, { signal: controller.signal })
    expect(store.editObservations.get(project, input.session_id, input.tool_use_id)?.snapshot).toBe(
      "{}"
    )
    const release = lockWriter(writer)
    const timer = setTimeout(release, 25)
    try {
      controller.abort()
      const deadline = performance.now() + 500
      while (
        store.editObservations.get(project, input.session_id, input.tool_use_id) &&
        performance.now() < deadline
      ) {
        await Bun.sleep(10)
      }
      expect(store.editObservations.get(project, input.session_id, input.tool_use_id)).toBeNull()
    } finally {
      clearTimeout(timer)
      release()
      writer.close()
    }
  })

  test("restores the shared connection timeout while waiting and after success", async () => {
    const { dbPath } = await fixture()
    const db = new Database(dbPath)
    const writer = new Database(dbPath)
    const observations = new SessionEditObservationStore(db)
    db.exec("PRAGMA busy_timeout = 1234")
    const release = lockWriter(writer)
    let whileWaiting: number | undefined
    const timer = setTimeout(() => {
      whileWaiting = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout
      release()
    }, 25)
    try {
      expect(
        await observations.retryBusy(() => observations.begin("project", "owner", "call"))
      ).toBe(true)
      expect(whileWaiting).toBe(1234)
      expect(db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(1234)
    } finally {
      clearTimeout(timer)
      release()
      writer.close()
      db.close()
    }
  })

  test("cancelling a duplicate pre event preserves the original observer", async () => {
    const { store, input, project } = await fixture()
    const original = new AbortController()
    const duplicate = new AbortController()
    await evaluatePretooluseSessionEdits(input, { signal: original.signal })
    await evaluatePretooluseSessionEdits(input, { signal: duplicate.signal })
    duplicate.abort()
    await Bun.sleep(0)
    expect(store.editObservations.get(project, input.session_id, input.tool_use_id)?.snapshot).toBe(
      "{}"
    )
    original.abort()
    await Bun.sleep(0)
    expect(store.editObservations.get(project, input.session_id, input.tool_use_id)).toBeNull()
  })

  test.each([false, true])(
    "a contended finish preserves attribution with overlap=%s",
    async (overlap) => {
      const { store, input, project, dbPath, cwd } = await fixture()
      const peer = { ...input, session_id: "peer", tool_use_id: "peer-call" }
      await evaluatePretooluseSessionEdits(input)
      if (overlap) await evaluatePretooluseSessionEdits(peer)
      await Bun.write(join(cwd, "shared.ts"), "unknown writer")
      const writer = new Database(dbPath)
      const finish = store.editObservations.finish.bind(store.editObservations)
      let release = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      let started = false
      const observed = spyOn(store.editObservations, "finish").mockImplementation((...args) => {
        if (!started) {
          started = true
          release = lockWriter(writer)
          timer = setTimeout(release, 25)
        }
        return finish(...args)
      })
      try {
        const result = await evaluatePosttooluseSessionEdits(input)
        if (overlap) expect(JSON.stringify(result)).toContain("uncertain")
        else expect(result).toEqual({})
        expect(started).toBe(true)
        expect(
          store.listSessionEdits(project, input.session_id).map((row) => row.file_path)
        ).toEqual(overlap ? [] : [join(cwd, "shared.ts")])
        expect(store.listSessionEdits(project, peer.session_id)).toEqual([])
        expect(
          store.editObservations.get(project, input.session_id, input.tool_use_id)?.finished_at
        ).toBeNumber()
      } finally {
        clearTimeout(timer)
        release()
        observed.mockRestore()
        writer.close()
      }
    }
  )

  test("a failed finish rolls back attribution and completion together", async () => {
    const { dbPath, store } = await fixture()
    const db = new Database(dbPath)
    const observations = new SessionEditObservationStore(db)
    observations.begin("project", "owner", "call")
    observations.save("project", "owner", "call", {})
    db.exec(`CREATE TRIGGER reject_second_edit BEFORE INSERT ON session_edits
      WHEN NEW.file_path = 'second.ts' BEGIN SELECT RAISE(ABORT, 'fixture rejects second edit'); END`)
    try {
      await expect(
        observations.retryBusy(() =>
          observations.finish("project", "owner", "call", {
            "first.ts": "changed",
            "second.ts": "changed",
          })
        )
      ).rejects.toThrow("fixture rejects second edit")
      expect(observations.get("project", "owner", "call")?.finished_at).toBeNull()
      expect(observations.get("project", "owner", "call")?.snapshot).toBe("{}")
      expect(store.listSessionEdits("project", "owner")).toEqual([])
    } finally {
      db.close()
    }
  })

  test("a delayed finish cannot outrank a newer peer edit", async () => {
    const { store, input, project, dbPath, cwd } = await fixture()
    const path = join(cwd, "shared.ts")
    await evaluatePretooluseSessionEdits(input)
    await Bun.write(path, "captured change")
    const writer = new Database(dbPath)
    const finish = store.editObservations.finish.bind(store.editObservations)
    let locked = false
    let started = false
    let peerAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const observed = spyOn(store.editObservations, "finish").mockImplementation((...args) => {
      if (!started) {
        started = true
        writer.exec("BEGIN IMMEDIATE")
        locked = true
        timer = setTimeout(() => {
          peerAt = Date.now()
          writer
            .query(
              "INSERT INTO session_edits (project_key, session_id, file_path, updated_at) VALUES (?, ?, ?, ?)"
            )
            .run(project, "newer-peer", path, peerAt)
          writer.exec("COMMIT")
          locked = false
        }, 25)
      }
      return finish(...args)
    })
    try {
      expect(await evaluatePosttooluseSessionEdits(input)).toEqual({})
      expect(peerAt).toBeGreaterThan(0)
      const ownerAt = store.getSessionEditAt(project, input.session_id, path)
      expect(ownerAt).toBeNumber()
      expect(ownerAt!).toBeLessThan(peerAt)
      expect(store.getSessionEditAt(project, "newer-peer", path)).toBe(peerAt)
    } finally {
      clearTimeout(timer)
      if (locked) writer.exec("ROLLBACK")
      observed.mockRestore()
      writer.close()
    }
  })

  test("an older explicit fallback cannot replace its session's newer edit time", async () => {
    const { store, input, project, dbPath, cwd } = await fixture()
    const path = join(cwd, "explicit.ts")
    await Bun.write(path, "edited")
    const call = {
      ...input,
      tool_name: "Edit",
      tool_input: { file_path: path, old_string: "old", new_string: "edited" },
    }
    const writer = new Database(dbPath)
    const record = store.recordSessionEdit.bind(store)
    let locked = false
    let started = false
    let newerAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const observed = spyOn(store, "recordSessionEdit").mockImplementation((...args) => {
      if (!started) {
        started = true
        writer.exec("BEGIN IMMEDIATE")
        locked = true
        timer = setTimeout(() => {
          newerAt = Date.now()
          writer
            .query(
              "INSERT INTO session_edits (project_key, session_id, file_path, updated_at) VALUES (?, ?, ?, ?)"
            )
            .run(project, input.session_id, path, newerAt)
          writer.exec("COMMIT")
          locked = false
        }, 25)
      }
      return record(...args)
    })
    try {
      expect(await evaluatePosttooluseSessionEdits(call)).toEqual({})
      expect(newerAt).toBeGreaterThan(0)
      expect(store.getSessionEditAt(project, input.session_id, path)).toBe(newerAt)
    } finally {
      clearTimeout(timer)
      if (locked) writer.exec("ROLLBACK")
      observed.mockRestore()
      writer.close()
    }
  })
})
