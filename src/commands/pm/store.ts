import { chmodSync, renameSync, rmSync } from "node:fs"
import { join, posix } from "node:path"
import { forEachConcurrent } from "./concurrency.ts"
import { type LockedPackage, type Manifest, manifestSchema, packageIdentity } from "./model.ts"
import { type RegistryConfig, registryFor } from "./project.ts"
import { fetchBytes } from "./registry.ts"
import { pmRuntime } from "./runtime.ts"

export function verifyIntegrity(bytes: Uint8Array, integrity: string): void {
  const algorithms = ["sha512", "sha384", "sha256", "sha1"] as const
  for (const algorithm of algorithms) {
    const candidates = integrity.split(/\s+/).filter((entry) => entry.startsWith(`${algorithm}-`))
    if (!candidates.length) continue
    const actual = new Bun.CryptoHasher(algorithm).update(bytes).digest("base64")
    if (candidates.some((entry) => entry.slice(algorithm.length + 1).split("?")[0] === actual))
      return
    throw new Error(`Package integrity mismatch (${algorithm})`)
  }
  throw new Error("Package resolution has no supported integrity digest")
}

function tarContents(bytes: Uint8Array<ArrayBuffer>): {
  raw: Uint8Array<ArrayBuffer>
  modes: Map<string, number>
} {
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? Bun.gunzipSync(bytes) : bytes
  if (raw.length > 512 * 1024 * 1024) throw new Error("Unpacked package exceeds 512 MiB")
  const modes = new Map<string, number>()
  const decoder = new TextDecoder()
  const field = (start: number, length: number): string =>
    decoder.decode(raw.subarray(start, start + length)).replace(/\0.*$/s, "")
  for (let offset = 0; offset + 512 <= raw.length; ) {
    if (raw.subarray(offset, offset + 512).every((byte) => byte === 0)) break
    const sizeText = field(offset + 124, 12).trim()
    const size = tarSize(sizeText)
    if (offset + 512 + size > raw.length) throw new Error("Truncated package archive")
    const type = field(offset + 156, 1)
    validateTarType(type)
    const name = field(offset, 100)
    const prefix = field(offset + 345, 155)
    const path = prefix ? `${prefix}/${name}` : name
    if (type === "" || type === "0")
      modes.set(path, Number.parseInt(field(offset + 100, 8).trim(), 8) & 0o777)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return { raw, modes }
}

function tarSize(value: string): number {
  if (!/^[0-7]+$/.test(value)) throw new Error("Unsupported tar entry size")
  return Number.parseInt(value, 8)
}

function validateTarType(type: string): void {
  if (!["", "0", "5", "x", "g", "L"].includes(type))
    throw new Error(
      `Unsupported tar entry type ${type}; package links and special files are not supported`
    )
}

function archivePath(path: string, root: string): string {
  const parts = path.split("/").filter((part) => part !== ".")
  if (
    parts[0] !== root ||
    parts.length < 2 ||
    parts.some((part) => part === ".." || !part) ||
    /[\\:\0]/.test(path)
  )
    throw new Error(`Unsafe or unsupported package archive path: ${path}`)
  return posix.join(...parts.slice(1))
}

export async function extractPackage(
  bytes: Uint8Array<ArrayBuffer>,
  destination: string
): Promise<Manifest> {
  const { raw, modes } = tarContents(bytes)
  const files = await new Bun.Archive(raw).files()
  const paths = await archiveEntries(files, modes)
  const manifestPath = paths.find((entry) => entry.relative === "package.json")?.path
  const manifest = manifestPath ? files.get(manifestPath) : undefined
  if (!manifest) throw new Error("Package archive is missing its root package.json")
  const parsed = manifestSchema.parse(JSON.parse(await manifest.text()))
  await forEachConcurrent(paths, 8, async (entry) => {
    pmRuntime().signal.throwIfAborted()
    const target = join(destination, entry.relative)
    await Bun.write(target, files.get(entry.path)!)
    chmodSync(target, modes.get(entry.path) ?? 0o644)
  })
  return parsed
}

async function archiveEntries(files: Map<string, Blob>, modes: Map<string, number>) {
  const names = [...files.keys()]
  // npm tarballs strip one directory component; DefinitelyTyped uses the package
  // name instead of "package". Validate every path before writing any contents.
  const root = names[0]?.split("/").find((part) => part !== ".") ?? ""
  const paths = new Map<string, string>()
  for (const path of names) {
    const relative = archivePath(path, root)
    const previous = paths.get(relative)
    if (previous) {
      const first = Buffer.from(await files.get(previous)!.arrayBuffer())
      const next = Buffer.from(await files.get(path)!.arrayBuffer())
      if (!first.equals(next) || (modes.get(previous) ?? 0o644) !== (modes.get(path) ?? 0o644))
        throw new Error(`Package archive contains conflicting duplicate paths: ${relative}`)
    } else paths.set(relative, path)
  }
  return [...paths].map(([relative, path]) => ({ relative, path }))
}

export async function fetchPackage(
  key: string,
  pkg: LockedPackage,
  config: RegistryConfig,
  offline: boolean
): Promise<Uint8Array<ArrayBuffer>> {
  const { name, version } = packageIdentity(key)
  const integrity = pkg.resolution.integrity
  if (!integrity) throw new Error(`Missing integrity for locked package ${key}`)
  const digest = new Bun.CryptoHasher("sha256").update(integrity).digest("hex")
  const cache = join(config.storeDir, "tarballs", `${digest}.tgz`)
  if (await Bun.file(cache).exists()) {
    const bytes = new Uint8Array(await Bun.file(cache).arrayBuffer())
    try {
      verifyIntegrity(bytes, integrity)
      return bytes
    } catch (error) {
      if (offline) throw error
    }
  }
  if (offline) throw new Error(`Offline tarball cache miss: ${key}`)
  const registry = registryFor(name, config)
  const defaultTarball = `${name}/-/${name.split("/").at(-1)}-${version}.tgz`
  const url = new URL(pkg.resolution.tarball ?? defaultTarball, registry).href
  const bytes = await fetchBytes(url, config)
  verifyIntegrity(bytes, integrity)
  const temporary = `${cache}.${crypto.randomUUID()}.tmp`
  try {
    await Bun.write(temporary, bytes)
    pmRuntime().signal.throwIfAborted()
    renameSync(temporary, cache)
  } finally {
    rmSync(temporary, { force: true })
  }
  return bytes
}
