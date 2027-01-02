import type { BigIntStats } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, isAbsolute, normalize } from "node:path"
import { identicalFiles } from "../../../utils/identical-files.ts"
import { CappedMap } from "./capped-map.ts"

export function isBunPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    isAbsolute(path) &&
    !path.includes("\0") &&
    normalize(path) === path &&
    ["bun", "bun.exe"].includes(basename(path)) &&
    !!Bun.which(path)
  )
}

function version(file: BigIntStats): string {
  return [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(":")
}

async function pairVersion(left: string, right: string): Promise<string | boolean | undefined> {
  // Follow symlinks on every lookup. Neither a path nor the Bun version identifies a build.
  const files = await Promise.all([stat(left, { bigint: true }), stat(right, { bigint: true })])
  if (files.some((file) => !file.isFile() || !(file.mode & 0o111n))) return false
  if (files[0].size !== files[1].size) return false
  if (files.some((file) => file.ino <= 0n || !file.ctimeNs || !file.mtimeNs)) return undefined
  const versions = files.map(version).sort()
  return versions[0] === versions[1] || versions.join("|")
}

export interface BunComparisonStore {
  read(key: string, left: string, right: string, signal: AbortSignal): Promise<boolean | undefined>
  save?(key: string, equal: boolean): Promise<void>
}

interface PendingComparison {
  controller: AbortController
  work: Promise<boolean>
  waiters: number
}

/** One bounded cache for signing hooks and requests from short-lived CLI processes. */
export class BunComparisonCache {
  private readonly results = new CappedMap<string, boolean>(16)
  private readonly pending = new Map<string, PendingComparison>()

  constructor(
    private readonly store?: BunComparisonStore,
    private readonly compare = identicalFiles
  ) {}

  async get(
    left: string,
    right: string,
    signal?: AbortSignal,
    options?: { publish: boolean }
  ): Promise<boolean> {
    signal?.throwIfAborted()
    const key = await pairVersion(left, right)
    signal?.throwIfAborted()
    if (typeof key === "boolean") return key
    if (key === undefined) return this.compare(left, right, signal)
    const hit = this.results.get(key)
    if (hit !== undefined) {
      // A CLI miss can mean the private record disappeared while the daemon was up.
      if (options?.publish) await this.store?.save?.(key, hit)
      return hit
    }
    return this.load(key, left, right, signal)
  }

  private async load(key: string, left: string, right: string, signal?: AbortSignal) {
    let entry = this.pending.get(key)
    if (!entry) {
      const controller = new AbortController()
      const work = this.check(key, left, right, controller.signal)
      entry = { controller, work, waiters: 0 }
      this.pending.set(key, entry)
    }
    const equal = await this.wait(key, entry, signal)
    // A waiter can have reached the same two files through different symlinks.
    const valid = equal && key === (await pairVersion(left, right))
    signal?.throwIfAborted()
    return valid
  }

  private async wait(key: string, entry: PendingComparison, signal?: AbortSignal) {
    entry.waiters++
    const aborted = Promise.withResolvers<never>()
    const cancel = () => aborted.reject(signal?.reason)
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      return await Promise.race([entry.work, aborted.promise])
    } finally {
      signal?.removeEventListener("abort", cancel)
      if (--entry.waiters === 0) {
        this.pending.delete(key)
        entry.controller.abort()
      }
    }
  }

  private async check(key: string, left: string, right: string, signal: AbortSignal) {
    const saved = await this.store?.read(key, left, right, signal)
    signal.throwIfAborted()
    const equal = saved ?? (await this.compare(left, right, signal))
    if (key !== (await pairVersion(left, right))) return false
    signal.throwIfAborted()
    if (saved === undefined) await this.store?.save?.(key, equal)
    this.results.set(key, equal)
    return equal
  }
}
