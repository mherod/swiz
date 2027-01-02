import { lstat, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { swizBunComparisonRoot } from "../../../temp-paths.ts"
import { writeJsonlTextAtomically } from "../../../utils/jsonl.ts"
import type { BunComparisonStore } from "./bun-comparison-cache.ts"

/** The daemon restarts on Swiz commits and pushes. Keep only the file versions and
 * comparison results across restarts, never paths, Git commands or push decisions. */
export class PrivateBunComparisons implements BunComparisonStore {
  private readonly file: string
  private writing = Promise.resolve()

  constructor(private readonly root: string) {
    this.file = join(root, "pairs-v1.json")
  }

  private async privateDirectory(): Promise<boolean> {
    const dir = await lstat(this.root)
    return dir.isDirectory() && dir.uid === process.getuid?.() && (dir.mode & 0o077) === 0
  }

  private async entries(): Promise<[string, boolean][]> {
    try {
      if (!(await this.privateDirectory())) return []
      const file = await lstat(this.file)
      if (
        !file.isFile() ||
        file.uid !== process.getuid?.() ||
        (file.mode & 0o022) !== 0 ||
        file.size > 8192
      )
        return []
      const pairs: unknown = await Bun.file(this.file).json()
      if (!Array.isArray(pairs)) return []
      return pairs.filter(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          typeof entry[1] === "boolean"
      )
    } catch {
      return []
    }
  }

  async read(key: string): Promise<boolean | undefined> {
    return (await this.entries()).find(([version]) => version === key)?.[1]
  }

  save(key: string, equal: boolean): Promise<void> {
    // Serialise different pairs completing together in the daemon.
    this.writing = this.writing.then(() => this.write(key, equal))
    return this.writing
  }

  private async write(key: string, equal: boolean): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if (!(await this.privateDirectory())) return
      const others = (await this.entries()).filter(([version]) => version !== key)
      const entries = [[key, equal], ...others.slice(0, 15)]
      await writeJsonlTextAtomically(this.file, JSON.stringify(entries))
    } catch {
      // An unavailable or read-only cache leaves the byte comparison authoritative.
    }
  }
}

export function bunComparisonStore(): PrivateBunComparisons | undefined {
  const uid = process.getuid?.()
  return uid === undefined ? undefined : new PrivateBunComparisons(swizBunComparisonRoot(uid))
}
