import { lstatSync, readlinkSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { forEachConcurrent } from "./concurrency.ts"
import type { Workspace } from "./model.ts"
import { pmRuntime } from "./runtime.ts"

export interface TreeState {
  layout: string
  packages: Record<string, string>
}

interface Segments {
  roots: Map<string, string>
  hashes: Record<string, string>
}

const toolCaches = new Set([
  ".cache",
  ".vite",
  ".vite-temp",
  ".vitest-cache",
  ".pnpm-task-run-state-v1",
])

async function hashEntry(
  path: string,
  name: string,
  hash: Bun.CryptoHasher,
  segments?: Segments
): Promise<void> {
  const stat = lstatSync(path, { bigint: true })
  hash.update(JSON.stringify([name, String(stat.dev), String(stat.ino), String(stat.mode)]))
  if (stat.isDirectory()) await hashDirectory(path, hash, segments)
  else if (stat.isFile())
    hash.update(JSON.stringify([stat.size, stat.mtimeNs, stat.ctimeNs].map(String)))
  else if (stat.isSymbolicLink()) hash.update(JSON.stringify(readlinkSync(path)))
  else throw new Error(`Cannot reuse installation containing a special file: ${path}`)
}

async function hashDirectory(
  path: string,
  hash: Bun.CryptoHasher,
  segments?: Segments,
  importer = false,
  receipt = false
): Promise<void> {
  pmRuntime().signal.throwIfAborted()
  for (const name of (await readdir(path)).sort()) {
    if ((importer && toolCaches.has(name)) || (receipt && name === ".swiz-pm-state.json")) continue
    const target = join(path, name)
    const key = segments?.roots.get(target)
    if (key !== undefined) {
      hash.update(JSON.stringify(["package", key]))
      segments!.hashes[key] = ""
      continue
    }
    await hashEntry(target, name, hash, segments)
  }
  hash.update("end-directory")
}

function hashRoot(path: string, hash: Bun.CryptoHasher): void {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) throw new Error(`Expected an installed directory: ${path}`)
  hash.update(JSON.stringify([String(stat.dev), String(stat.ino), String(stat.mode)]))
}

export async function packageTreeFingerprint(path: string): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256")
  hashRoot(path, hash)
  await hashDirectory(path, hash)
  return hash.digest("hex")
}

/** Segment package contents so refreshing one package does not require recording every other file. */
export async function installationTree(
  workspace: Workspace,
  packages: Record<string, string>
): Promise<TreeState | undefined> {
  const hash = new Bun.CryptoHasher("sha256")
  const segments: Segments = {
    roots: new Map(Object.entries(packages).map(([key, path]) => [path, key])),
    hashes: {},
  }
  try {
    for (const project of workspace.projects) {
      const path = join(project.dir, "node_modules")
      hash.update(project.id)
      hashRoot(path, hash)
      await hashDirectory(path, hash, segments, true, project.id === ".")
    }
    if (Object.keys(segments.hashes).length !== segments.roots.size) return undefined
    await forEachConcurrent(Object.entries(packages), 8, async ([key, path]) => {
      segments.hashes[key] = await packageTreeFingerprint(path)
    })
    return { layout: hash.digest("hex"), packages: segments.hashes }
  } catch {
    pmRuntime().signal.throwIfAborted()
    return undefined
  }
}
