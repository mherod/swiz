import { describe, expect, test } from "bun:test"
import { realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import { getGitClient } from "../../git/client.ts"
import { spawnWithTimeout } from "../../utils/process-utils.ts"
import { useTempDir } from "../../utils/test-utils.ts"
import { syncProjectGit } from "./git-sync.ts"
import {
  evictIdleProjects,
  PROJECT_IDLE_EVICTION_MS,
  type ProjectLifecycleCaches,
  setupWatchers,
  snapshotCacheKey,
} from "./project-lifecycle.ts"

function fixture(syncGit?: typeof syncProjectGit, maxWatchedProjects = 2) {
  const invalidations: string[] = []
  const callbacks = new Map<string, () => void>()
  const registrations: Array<{ cwd: string; signal?: AbortSignal }> = []
  const unregisters: string[] = []
  const syncs: string[] = []
  const checks: string[] = []
  const taskClears: string[] = []
  const closes: string[] = []
  const snapshots = new Map<string, boolean>()
  const projectLastSeen = new Map<string, number>()
  const projectMetrics = new Map<string, boolean>()
  const cache = (name: string) => ({
    invalidateProject: (cwd: string) => {
      invalidations.push(`${name}:${cwd}`)
    },
    invalidateAll: () => {
      invalidations.push(`${name}:all`)
    },
  })
  const caches: ProjectLifecycleCaches = {
    ghCache: cache("gh"),
    eligibilityCache: cache("eligibility"),
    gitStateCache: cache("git"),
    repositoryCapabilityCache: cache("capability"),
    projectSettingsCache: cache("settings"),
    manifestCache: cache("manifest"),
    transcriptIndex: cache("transcript"),
    cooldownRegistry: cache("cooldown"),
    lifecycleTaskRegistry: {
      clearProject: (cwd) => {
        taskClears.push(cwd)
      },
    },
    snapshots,
    watchers: {
      register: (_path, label, callback) => {
        callbacks.set(label, callback)
      },
      start: async () => {},
      unregisterByLabelSuffix: (suffix) => {
        for (const label of callbacks.keys()) if (label.endsWith(suffix)) callbacks.delete(label)
        return 0
      },
      close: () => {
        closes.push("watchers")
      },
    },
    upstreamSyncRegistry: {
      register: async (cwd, signal) => {
        registrations.push({ cwd, signal })
        return { deduped: false, registered: true }
      },
      syncNow: async (cwd) => {
        syncs.push(cwd)
        return null
      },
      unregister: (cwd) => {
        unregisters.push(cwd)
        return true
      },
      close: () => {
        closes.push("upstream")
      },
    },
  }
  const manager = setupWatchers(
    caches,
    {
      checkProject: async (cwd) => {
        checks.push(cwd)
      },
    },
    projectLastSeen,
    {
      invalidateHistory: (cwd) => {
        invalidations.push(`history:${cwd}`)
      },
      transcriptWatchPaths: (cwd) => [{ path: `${cwd}/transcripts`, label: `transcripts:${cwd}` }],
      // A small ceiling so capacity eviction is reachable with three projects.
      maxWatchedProjects,
      syncGit,
    }
  )
  return {
    manager,
    caches,
    callbacks,
    invalidations,
    registrations,
    unregisters,
    syncs,
    checks,
    taskClears,
    closes,
    snapshots,
    projectLastSeen,
    projectMetrics,
  }
}

describe("project lifetime", () => {
  test("Git sweeps are bounded, non-overlapping and cancelled on eviction or shutdown", async () => {
    const active = new Map<string, AbortSignal>()
    const release = Promise.withResolvers<void>()
    const f = fixture(async (cwd, signal) => {
      active.set(cwd, signal)
      await release.promise
      if (cwd === "/project-1") throw new Error("offline")
      return "fetched"
    }, 6)
    try {
      for (let i = 0; i < 6; i++) f.manager.registerProjectWatchers(`/project-${i}`)
      const sweep = f.manager.syncGitProjects()
      expect(active.size).toBe(4)
      await f.manager.syncGitProjects()
      f.manager.evictProject("/project-0")
      f.manager.evictProject("/project-4")
      expect(active.get("/project-0")?.aborted).toBe(true)
      f.snapshots.set(snapshotCacheKey("/project-2", "session"), true)
      f.snapshots.set(snapshotCacheKey("/other", "session"), true)
      f.invalidations.length = 0
      release.resolve()
      await sweep
      expect([...active.keys()]).toEqual([
        "/project-0",
        "/project-1",
        "/project-2",
        "/project-3",
        "/project-5",
      ])
      expect(f.invalidations).toHaveLength(4)
      expect(f.invalidations).toContain("git:/project-5")
      expect([...f.snapshots.keys()]).toEqual([snapshotCacheKey("/other", "session")])
      active.clear()
      await f.manager.syncGitProjects()
      expect(active.size).toBe(4)
      f.manager.close()
      expect([...active.values()].every((signal) => signal.aborted)).toBe(true)
      active.clear()
      await f.manager.syncGitProjects()
      expect(active.size).toBe(0)
    } finally {
      release.resolve()
      f.manager.close()
    }
  })

  test("invalidation retains activation and clears only the project's reconstructible state", async () => {
    const f = fixture()
    try {
      f.manager.registerProjectWatchers("/project-a")
      f.manager.registerProjectWatchers("/project-b")
      await Promise.resolve()
      f.snapshots.set(snapshotCacheKey("/project-a", "one"), true)
      f.snapshots.set(snapshotCacheKey("/project-b", "two"), true)
      f.manager.invalidateProject("/project-a")
      expect(f.invalidations).toHaveLength(9)
      expect(f.invalidations.every((value) => value.endsWith(":/project-a"))).toBe(true)
      expect([...f.snapshots.keys()]).toEqual([snapshotCacheKey("/project-b", "two")])
      expect([...f.manager.registeredProjects]).toEqual(["/project-a", "/project-b"])
      expect(f.unregisters).toEqual([])
      expect(f.taskClears).toEqual([])
      expect(f.registrations.every((entry) => !entry.signal?.aborted)).toBe(true)
    } finally {
      f.manager.close()
    }
  })

  test("capacity eviction cancels the oldest lifetime and suppresses its late callbacks", async () => {
    const f = fixture()
    try {
      f.projectLastSeen.set("/project-a", 1)
      f.projectLastSeen.set("/project-b", 2)
      f.manager.registerProjectWatchers("/project-a")
      const staleTranscriptCallback = f.callbacks.get("transcripts:/project-a")!
      f.manager.registerProjectWatchers("/project-b")
      f.manager.registerProjectWatchers("/project-c")
      const count = f.invalidations.length
      staleTranscriptCallback()
      await Promise.resolve()
      expect([...f.manager.registeredProjects]).toEqual(["/project-b", "/project-c"])
      expect(f.registrations[0]?.signal?.aborted).toBe(true)
      expect(f.unregisters).toEqual(["/project-a"])
      expect(f.taskClears).toEqual(["/project-a"])
      expect(f.invalidations).toHaveLength(count)
      expect(f.checks).toEqual([])
      expect(f.syncs).toEqual(["/project-b", "/project-c"])
    } finally {
      f.manager.close()
    }
  })

  test("idle eviction uses the same resource cleanup and permits reactivation", async () => {
    const f = fixture()
    try {
      f.projectLastSeen.set("/project-a", 0)
      f.projectLastSeen.set("/project-b", PROJECT_IDLE_EVICTION_MS + 1)
      f.projectMetrics.set("/project-a", true)
      f.projectMetrics.set("/project-b", true)
      f.manager.registerProjectWatchers("/project-a")
      f.manager.registerProjectWatchers("/project-b")
      evictIdleProjects(
        PROJECT_IDLE_EVICTION_MS + 1,
        f,
        f.manager.registeredProjects,
        f.manager.evictProject
      )
      expect(f.unregisters).toEqual(["/project-a"])
      expect(f.taskClears).toEqual(["/project-a"])
      expect([...f.projectMetrics.keys()]).toEqual(["/project-b"])
      expect(f.invalidations).toHaveLength(9)
      f.manager.registerProjectWatchers("/project-a/")
      await Promise.resolve()
      expect(f.registrations.map((entry) => entry.cwd)).toEqual([
        "/project-a",
        "/project-b",
        "/project-a",
      ])
      expect(f.registrations[2]?.signal?.aborted).toBe(false)
      expect(f.syncs).toEqual(["/project-b", "/project-a"])
    } finally {
      f.manager.close()
    }
  })

  test("close is idempotent and prevents queued activation or watcher work", async () => {
    const f = fixture()
    f.manager.registerProjectWatchers("/project-a")
    const staleGitCallback = f.callbacks.get("git:/project-a")!
    const staleGlobalCallback = f.callbacks.get("manifest")!
    f.manager.close()
    const count = f.invalidations.length
    f.manager.close()
    staleGitCallback()
    staleGlobalCallback()
    f.manager.registerProjectWatchers("/project-b")
    await Promise.resolve()
    expect(f.manager.registeredProjects.size).toBe(0)
    expect(f.invalidations).toHaveLength(count)
    expect(f.registrations).toHaveLength(1)
    expect(f.syncs).toEqual([])
    expect(f.closes).toEqual(["watchers", "upstream"])
  })
})

const temp = useTempDir("swiz-git-sync-")

async function git(cwd: string, ...args: string[]) {
  const result = await getGitClient().run(args, { cwd })
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

async function commit(cwd: string, file: string, value: string) {
  await Bun.write(join(cwd, file), value)
  await git(cwd, "add", "--", file)
  await git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    value
  )
  return git(cwd, "rev-parse", "HEAD")
}

async function checkout(autoPull: boolean | "tracked" = true) {
  const root = await realpath(await temp.create())
  const upstream = join(root, "local remote")
  const cwd = join(root, "project")
  await git(root, "init", "-b", "trunk", upstream)
  if (autoPull === "tracked") {
    await Bun.write(join(upstream, ".swiz/config.json"), '{"autoPull":true}')
    await git(upstream, "add", ".swiz/config.json")
  }
  const base = await commit(upstream, ".gitignore", ".swiz/\nignored\n")
  await git(root, "clone", "-o", "mirror", upstream, cwd)
  const tip = await commit(upstream, "file", "upstream")
  const config = join(cwd, ".swiz/config.json")
  if (autoPull === true) await Bun.write(config, JSON.stringify({ autoPull }))
  const controller = new AbortController()
  const sync = (spawn?: typeof spawnWithTimeout) => syncProjectGit(cwd, controller.signal, spawn)
  const ref = (name = "HEAD") => git(cwd, "rev-parse", name)
  return { cwd, upstream, base, tip, config, controller, sync, ref }
}

describe("daemon background Git sync", () => {
  test("fetches by default and picks up a local opt-in on the next pass", async () => {
    const { cwd, base, tip, config, sync, ref } = await checkout(false)
    const fetchHead = join(cwd, ".git/FETCH_HEAD")
    await Bun.write(fetchHead, "manual fetch\n")
    expect(await sync()).toBe("fetched")
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await ref()).toBe(base)
    await Bun.write(config, '{"autoPull":"true"}')
    expect(await sync()).toBe("fetched")
    expect(await ref()).toBe(base)
    await Bun.write(config, '{"autoPull":true}')
    expect(await sync()).toBe("fast-forwarded")
    expect(await ref()).toBe(tip)
    expect(await Bun.file(join(cwd, "file")).text()).toBe("upstream")
    expect(await Bun.file(fetchHead).text()).toBe("manual fetch\n")
    expect(await sync()).toBe("fetched")
  })

  test("advances a differently named local branch using its configured upstream", async () => {
    const { cwd, tip, sync, ref } = await checkout()
    await git(cwd, "branch", "-m", "local")
    await git(cwd, "config", "merge.ff", "false")
    await git(cwd, "config", "merge.autoStash", "true")
    expect(await sync()).toBe("fast-forwarded")
    expect(await ref()).toBe(tip)
    expect(await git(cwd, "branch", "--show-current")).toBe("local")
    expect(await git(cwd, "status", "--porcelain")).toBe("")
  })

  test.each(["tracked", "linked"])("ignores a %s project opt-in", async (kind) => {
    const { cwd, upstream, sync, ref, base, tip } = await checkout(
      kind === "tracked" ? "tracked" : false
    )
    if (kind === "linked") {
      await Bun.write(join(upstream, ".swiz/config.json"), '{"autoPull":true}')
      await symlink(join(upstream, ".swiz"), join(cwd, ".swiz"), "dir")
    }
    expect(await sync()).not.toBe("fast-forwarded")
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await ref()).toBe(base)
  })

  test("an opt-out during the clean check takes effect before merge", async () => {
    const { config, sync, ref, base } = await checkout()
    const result = await sync(async (args, options) => {
      const output = await spawnWithTimeout(args, options)
      if (args.includes("status")) await Bun.write(config, '{"autoPull":false}')
      return output
    })
    expect(result).toBe("fetched")
    expect(await ref()).toBe(base)
  })

  test.each(["untracked", "staged", "modified", "hidden", "sequencer", "index.lock"])(
    "refreshes tracking refs while preserving a checkout with %s work",
    async (state) => {
      const { cwd, base, tip, sync, ref } = await checkout()
      if (state === "hidden") await git(cwd, "update-index", "--assume-unchanged", ".gitignore")
      if (state === "untracked") await git(cwd, "config", "status.showUntrackedFiles", "no")
      const path =
        state === "untracked"
          ? "new"
          : ["sequencer", "index.lock"].includes(state)
            ? `.git/${state}`
            : ".gitignore"
      const file = join(cwd, path)
      await Bun.write(file, ".swiz/\nignored\nlocal\n")
      if (state === "staged") await git(cwd, "add", path)
      expect(await sync()).toBe("busy")
      expect(await ref("mirror/trunk")).toBe(tip)
      expect(await ref()).toBe(base)
      expect(await Bun.file(file).text()).toBe(".swiz/\nignored\nlocal\n")
      expect(await git(cwd, "stash", "list")).toBe("")
    }
  )

  test("leaves diverged history untouched", async () => {
    const { cwd, sync, ref, tip } = await checkout()
    const local = await commit(cwd, "local", "independent")
    expect(await sync()).toBe("diverged")
    expect(await ref()).toBe(local)
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await git(cwd, "status", "--porcelain")).toBe("")
  })

  test.each(["detached", "untracked branch"])("fetches without moving a %s", async (state) => {
    const { cwd, base, tip, sync, ref } = await checkout()
    if (state === "detached") await git(cwd, "switch", "--detach", "HEAD")
    else await git(cwd, "branch", "--unset-upstream")
    expect(await sync()).toBe("fetched")
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await ref()).toBe(base)
  })

  test("never integrates a stale ref after a failed fetch or upstream deletion", async () => {
    const { cwd, upstream, base, tip, sync, ref, config } = await checkout(false)
    await sync()
    await Bun.write(config, '{"autoPull":true}')
    await git(cwd, "remote", "set-url", "mirror", join(cwd, "missing"))
    await expect(sync()).rejects.toThrow("Background Git fetch failed")
    expect(await ref()).toBe(base)
    await git(cwd, "remote", "set-url", "mirror", upstream)
    await git(upstream, "branch", "-m", "renamed")
    expect(await sync()).toBe("fetched")
    expect(await ref("mirror/renamed")).toBe(tip)
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await ref()).toBe(base)
  })

  test("refuses to overwrite even an ignored local file", async () => {
    const { cwd, upstream, base, sync, ref } = await checkout()
    await Bun.write(join(cwd, "ignored"), "private")
    await Bun.write(join(upstream, "ignored"), "tracked upstream")
    await git(upstream, "add", "-f", "--", "ignored")
    await commit(upstream, "file", "incoming")
    await expect(sync()).rejects.toThrow("Background Git merge failed")
    expect(await ref()).toBe(base)
    expect(await Bun.file(join(cwd, "ignored")).text()).toBe("private")
    expect(await git(cwd, "status", "--porcelain")).toBe("")
  })

  test.each(["switch", "edit", "disable", "evict"])(
    "rechecks after a mid-fetch %s",
    async (event) => {
      const { cwd, base, config, controller, sync, ref } = await checkout()
      const calls: string[][] = []
      const result = sync(async (args, options) => {
        calls.push(args)
        const output = await spawnWithTimeout(args, options)
        if (args.includes("fetch")) {
          expect(options?.env?.GIT_TERMINAL_PROMPT).toBe("0")
          expect(options?.killProcessGroup).toBe(true)
          if (event === "switch") {
            await git(cwd, "switch", "-c", "other")
            await git(cwd, "branch", "--set-upstream-to", "mirror/trunk")
          }
          if (event === "edit") await Bun.write(join(cwd, "local"), "work")
          if (event === "disable") await Bun.write(config, '{"autoPull":false}')
          if (event === "evict") controller.abort()
        }
        return output
      })
      if (event === "evict") await expect(result).rejects.toThrow()
      else expect(await result).not.toBe("fast-forwarded")
      expect(calls.some((args) => args.includes("merge"))).toBe(false)
      expect(await ref()).toBe(base)
    }
  )

  test("fetches only into tracking refs even with extra refspecs", async () => {
    const { cwd, base, tip, sync, ref } = await checkout(false)
    await git(cwd, "branch", "keep")
    await git(cwd, "config", "--add", "remote.mirror.fetch", "+refs/heads/trunk:refs/heads/keep")
    await sync()
    expect(await ref("mirror/trunk")).toBe(tip)
    expect(await ref("keep")).toBe(base)
  })
})
