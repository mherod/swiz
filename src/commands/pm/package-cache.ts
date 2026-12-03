import { lstatSync, renameSync, rmSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { z } from "zod"
import type { LockedPackage, Manifest } from "./model.ts"
import { manifestSchema } from "./model.ts"
import type { RegistryConfig } from "./project.ts"
import { pmRuntime } from "./runtime.ts"
import { extractPackage, fetchPackage } from "./store.ts"
import { packageTreeFingerprint } from "./tree-state.ts"

type Clone = (source: string, target: string) => boolean
let clone: Promise<Clone | undefined> | undefined

async function directoryClone(): Promise<Clone | undefined> {
  if (process.platform !== "darwin") return undefined
  try {
    const { dlopen, FFIType } = await import("bun:ffi")
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.int], returns: FFIType.int },
    })
    // Keep the library alive with the callable. Each clone owns its inodes and writable data.
    return (source, target) =>
      library.symbols.clonefile(Buffer.from(`${source}\0`), Buffer.from(`${target}\0`), 1) === 0
  } catch {
    return undefined
  }
}

const receiptSchema = z.object({ version: z.literal(1), integrity: z.string(), tree: z.string() })
const cacheStorageErrors = new Set([
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
  "ENOTDIR",
  "EEXIST",
  "EXDEV",
])

function cacheStorageFailure(error: unknown): boolean {
  return cacheStorageErrors.has((error as NodeJS.ErrnoException)?.code ?? "")
}

function removeCacheStage(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    if (!cacheStorageFailure(error)) throw error
  }
}

interface Prepared {
  path: string
  manifest: Manifest
}

/** Cache pristine registry contents; patches and lifecycle scripts only touch installed copies. */
export class PackageCache {
  private readonly prepared = new Map<string, Promise<Prepared | undefined>>()
  private cloneFailed = false

  constructor(
    private readonly config: RegistryConfig,
    private readonly offline: boolean
  ) {}

  async install(key: string, pkg: LockedPackage, destination: string): Promise<Manifest> {
    clone ??= directoryClone()
    const copy = await clone
    if (!copy || this.cloneFailed)
      return extractPackage(await fetchPackage(key, pkg, this.config, this.offline), destination)
    const integrity = pkg.resolution.integrity
    if (!integrity) throw new Error(`Missing integrity for locked package ${key}`)
    let entry = this.prepared.get(integrity)
    if (!entry) {
      entry = this.prepare(key, pkg, integrity)
      this.prepared.set(integrity, entry)
    }
    const cached = await entry
    pmRuntime().signal.throwIfAborted()
    if (!cached) {
      this.cloneFailed = true
      return extractPackage(await fetchPackage(key, pkg, this.config, this.offline), destination)
    }
    await mkdir(dirname(destination), { recursive: true })
    if (!copy(cached.path, destination)) {
      this.cloneFailed = true
      return extractPackage(await fetchPackage(key, pkg, this.config, this.offline), destination)
    }
    return cached.manifest
  }

  private async read(path: string, integrity: string): Promise<Manifest | undefined> {
    try {
      const state = join(path, "state.json")
      const stat = lstatSync(state, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > 4096) return undefined
      const receipt = receiptSchema.parse(await Bun.file(state).json())
      if (receipt.integrity !== integrity) return undefined
      const contents = join(path, "package")
      if ((await packageTreeFingerprint(contents)) !== receipt.tree) return undefined
      return manifestSchema.parse(await Bun.file(join(contents, "package.json")).json())
    } catch {
      pmRuntime().signal.throwIfAborted()
      return undefined
    }
  }

  private async prepare(
    key: string,
    pkg: LockedPackage,
    integrity: string
  ): Promise<Prepared | undefined> {
    const bytes = await fetchPackage(key, pkg, this.config, this.offline)
    const digest = new Bun.CryptoHasher("sha256").update(integrity).digest("hex")
    const path = join(this.config.storeDir, ".extracted-v1", digest)
    const existing = await this.read(path, integrity)
    if (existing) return { path: join(path, "package"), manifest: existing }
    const staged = `${path}.${crypto.randomUUID()}.tmp`
    try {
      const contents = join(staged, "package")
      const manifest = await extractPackage(bytes, contents)
      const tree = await packageTreeFingerprint(contents)
      await Bun.write(join(staged, "state.json"), JSON.stringify({ version: 1, integrity, tree }))
      pmRuntime().signal.throwIfAborted()
      // A simultaneous request may have published this immutable entry while we extracted it.
      const published = await this.read(path, integrity)
      if (published) return { path: join(path, "package"), manifest: published }
      rmSync(path, { recursive: true, force: true })
      renameSync(staged, path)
      return { path: join(path, "package"), manifest }
    } catch (error) {
      pmRuntime().signal.throwIfAborted()
      if (!cacheStorageFailure(error)) throw error
      return undefined
    } finally {
      removeCacheStage(staged)
    }
  }
}
