import { lstatSync, realpathSync, unlinkSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { type Lockfile, packageIdentity, type Workspace } from "./model.ts"

interface Hunk {
  start: number
  before: string[]
  lines: { kind: string; text: string; endsFile?: boolean }[]
}
interface FilePatch {
  from: string | null
  to: string | null
  hunks: Hunk[]
}
interface Patch {
  path: string
  text: string
  hash: string
  files: FilePatch[]
}

function safeRelative(path: string): boolean {
  return (
    !!path &&
    !isAbsolute(path) &&
    !path.includes("\\") &&
    path.split("/").every((part) => part !== ".." && part !== ".git" && part !== "")
  )
}

export function readPatchSettings(value: unknown): Record<string, string> {
  const settings = z.record(z.string(), z.string()).parse(value ?? {})
  for (const [key, path] of Object.entries(settings)) {
    if (packageIdentity(key).id !== key || packageIdentity(key).version.startsWith("file:"))
      throw new Error(`Unsupported patch selector: ${key}; use name@exact-version`)
    if (!safeRelative(path)) throw new Error(`Unsafe patch file path: ${path}`)
  }
  return settings
}

function patchPath(header: string): string | null {
  if (header === "/dev/null") return null
  const path = header.slice(2)
  if (!/^[ab]\//.test(header) || !safeRelative(path) || /[\t\r\n"]/.test(path))
    throw new Error(`Unsafe or unsupported patch target: ${header}`)
  return path
}

function hunkHeader(line: string): { start: number; oldCount: number; newCount: number } {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(line)
  if (!match) throw new Error("Invalid patch hunk header")
  const oldCount = Number(match[2] ?? 1)
  return {
    start: oldCount === 0 ? Number(match[1]) : Math.max(0, Number(match[1]) - 1),
    oldCount,
    newCount: Number(match[4] ?? 1),
  }
}

function parseHunk(lines: string[], offset: number): { hunk: Hunk; next: number } {
  const { start, oldCount, newCount } = hunkHeader(lines[offset]!)
  const before: string[] = []
  const after: string[] = []
  const operations: Hunk["lines"] = []
  let next = offset + 1
  let previous = ""
  while (next < lines.length) {
    const line = lines[next]!
    if (line === "\\ No newline at end of file") {
      if (!previous) throw new Error("Invalid patch newline marker")
      if (previous !== " ") operations.at(-1)!.endsFile = true
      previous = ""
      next++
      continue
    }
    if (before.length === oldCount && after.length === newCount) break
    previous = appendHunkLine(line, before, after)
    operations.push({ kind: previous, text: line.slice(1) })
    next++
  }
  if (before.length !== oldCount || after.length !== newCount)
    throw new Error("Patch hunk line counts do not match")
  return { hunk: { start, before, lines: operations }, next }
}

function appendHunkLine(line: string, before: string[], after: string[]): string {
  const operation = line[0] ?? " "
  if (![" ", "+", "-"].includes(operation)) throw new Error("Invalid patch hunk body")
  if (operation !== "+") before.push(`${line.slice(1)}\n`)
  if (operation !== "-") after.push(`${line.slice(1)}\n`)
  return operation
}

function fileHeader(from: string, to: string | undefined): FilePatch {
  if (!to?.startsWith("+++ ")) throw new Error("Missing patch target header")
  const file: FilePatch = { from: patchPath(from.slice(4)), to: patchPath(to.slice(4)), hunks: [] }
  if ((!file.from && !file.to) || (file.from && file.to && file.from !== file.to))
    throw new Error("Patch renames are not supported")
  return file
}

function parsePatch(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const files: FilePatch[] = []
  let file: FilePatch | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (/^(diff --git |index |new file mode 100644$|deleted file mode 100644$)/.test(line) || !line)
      continue
    if (line.startsWith("--- ")) {
      file = fileHeader(line, lines[++index])
      files.push(file)
    } else if (line.startsWith("@@ ") && file) {
      const parsed = parseHunk(lines, index)
      file.hunks.push(parsed.hunk)
      index = parsed.next - 1
    } else throw new Error(`Unsupported patch instruction: ${line.slice(0, 100)}`)
  }
  if (!files.length || files.some((entry) => !entry.hunks.length))
    throw new Error("Patch must contain text hunks")
  return files
}

type Modification =
  | { kind: "splice"; at: number; remove: number; insert: string[] }
  | { kind: "push" }
  | { kind: "pop" }

function locateHunk(hunk: Hunk, lines: string[]): number {
  const offsets = [0, ...Array.from({ length: 20 }, (_, index) => [-index - 1, index + 1]).flat()]
  for (const offset of offsets) {
    const at = hunk.start + offset
    if (
      at >= 0 &&
      at + hunk.before.length <= lines.length &&
      hunk.before.every((line, index) => lines[at + index]?.trimEnd() === line.trimEnd())
    )
      return at
  }
  throw new Error("Patch hunk does not match within 20 lines")
}

function planHunk(hunk: Hunk, lines: string[]): Modification[] {
  let at = locateHunk(hunk, lines)
  const changes: Modification[] = []
  for (const line of hunk.lines) {
    if (line.kind === "-") {
      changes.push({ kind: "splice", at, remove: 1, insert: [] })
      if (line.endsFile) changes.push({ kind: "push" })
    } else if (line.kind === "+") {
      changes.push({ kind: "splice", at, remove: 0, insert: [line.text] })
      if (line.endsFile) changes.push({ kind: "pop" })
    }
    if (line.kind !== "+") at++
  }
  return changes
}

function applyHunks(text: string, hunks: Hunk[]): string {
  const lines = text.split("\n")
  // Match every hunk against the original, preserving untouched line endings.
  const changes = hunks.flatMap((hunk) => planHunk(hunk, lines))
  let offset = 0
  for (const change of changes) {
    if (change.kind === "pop") lines.pop()
    else if (change.kind === "push") lines.push("")
    else {
      const at = Math.max(0, Math.min(lines.length, change.at + offset))
      lines.splice(at, change.remove, ...change.insert)
      offset += change.insert.length - change.remove
    }
  }
  return lines.join("\n")
}

function safeTarget(root: string, path: string): string {
  const target = resolve(root, path)
  const rel = relative(root, target)
  if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel))
    throw new Error(`Patch target escapes package: ${path}`)
  for (let current = target; current !== root; current = dirname(current))
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Patch target traverses a symlink: ${path}`)
  return target
}

async function applyFile(root: string, file: FilePatch): Promise<void> {
  const target = safeTarget(root, (file.to ?? file.from)!)
  const existing = Bun.file(target)
  if (!file.from && (await existing.exists())) throw new Error(`Patch would overwrite ${target}`)
  const text = file.from
    ? new TextDecoder("utf-8", { fatal: true }).decode(await existing.bytes())
    : ""
  if (text.includes("\0")) throw new Error("Binary patches are not supported")
  const patched = applyHunks(text, file.hunks)
  if (file.to) await Bun.write(target, patched)
  else {
    if (patched) throw new Error("Deleted patch target still contains content")
    unlinkSync(target)
  }
}

export class Patches {
  readonly hashes: Record<string, string> = {}
  private readonly patches = new Map<string, Patch>()

  static async load(workspace: Workspace): Promise<Patches> {
    const result = new Patches()
    const root = workspace.projects.find((project) => project.id === ".")!
    const settings = readPatchSettings(
      workspace.config.patchedDependencies ?? root.manifest.pnpm?.patchedDependencies
    )
    for (const [key, relativePath] of Object.entries(settings)) {
      const path = safeTarget(workspace.root, relativePath)
      // Resolve the file as well as checking every parent before reading it.
      if (realpathSync(path) !== path) throw new Error(`Unsafe patch file: ${relativePath}`)
      const text = await Bun.file(path).text()
      const hash = new Bun.CryptoHasher("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex")
      result.hashes[key] = hash
      result.patches.set(key, { path, text, hash, files: parsePatch(text) })
    }
    return result
  }

  matches(lock: Lockfile): boolean {
    const locked = z
      .record(z.string(), z.union([z.string(), z.object({ hash: z.string(), path: z.string() })]))
      .parse(lock.patchedDependencies ?? {})
    return isDeepStrictEqual(
      this.hashes,
      Object.fromEntries(
        Object.entries(locked).map(([key, value]) => [
          key,
          typeof value === "string" ? value : value.hash,
        ])
      )
    )
  }

  validateKey(key: string): Patch | undefined {
    const patch = this.patches.get(packageIdentity(key).id)
    const hash = /^[^(]+\(patch_hash=([^)]*)\)/.exec(key)?.[1]
    if (hash !== patch?.hash) throw new Error(`Lockfile patch hash does not match ${key}`)
    return patch
  }

  async apply(key: string, root: string): Promise<void> {
    const patch = this.validateKey(key)
    for (const file of patch?.files ?? []) {
      try {
        await applyFile(root, file)
      } catch (error) {
        throw new Error(
          `Cannot apply patch for ${key} to ${file.to ?? file.from}: ${String(error)}`
        )
      }
    }
  }

  async assertUnchanged(): Promise<void> {
    for (const patch of this.patches.values())
      if ((await Bun.file(patch.path).text()) !== patch.text)
        throw new Error(`Patch changed during installation: ${patch.path}`)
  }
}
