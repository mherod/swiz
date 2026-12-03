import { chmodSync, lstatSync, realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import { z } from "zod"
import { type LockedPackage, type Project, packageIdentity, type Workspace } from "./model.ts"
import { pmRuntime } from "./runtime.ts"

export function lockedLocalProject(
  workspace: Workspace,
  key: string,
  pkg: LockedPackage
): Project | undefined {
  const identity = packageIdentity(key)
  if (!identity.version.startsWith("file:")) {
    if (pkg.resolution.type || pkg.resolution.directory)
      throw new Error(`Unsupported package resolution: ${key}`)
    return undefined
  }
  const path = identity.version.slice(5)
  if (pkg.resolution.type !== "directory" || pkg.resolution.directory !== path)
    throw new Error(`Inconsistent local package resolution: ${key}`)
  const target = resolve(workspace.root, path)
  const project = workspace.projects.find((entry) => entry.dir === target)
  if (!project || project.manifest.name !== identity.name || realpathSync(target) !== target)
    throw new Error(`Local package must name an included workspace project: ${key}`)
  return project
}

const omitted = new Set([
  "node_modules",
  ".git",
  ".npmrc",
  ".npmignore",
  ".gitignore",
  "package-lock.json",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "npm-debug.log",
])

function selectedFile(path: string, project: Project, patterns: string[] | undefined): boolean {
  if (path === "package.json" || /^(?:readme|licen[cs]e|copying|notice)(?:\..*)?$/i.test(path))
    return true
  if (path === String(project.manifest.main ?? "").replace(/^\.\//, "")) return true
  if (!patterns) return true
  const matches = (pattern: string) => {
    const normalized = pattern.replace(/^\.\//, "").replace(/\/$/, "")
    return (
      path === normalized ||
      path.startsWith(`${normalized}/`) ||
      new Bun.Glob(normalized).match(path)
    )
  }
  return (
    patterns.filter((pattern) => !pattern.startsWith("!")).some(matches) &&
    !patterns
      .filter((pattern) => pattern.startsWith("!"))
      .some((pattern) => matches(pattern.slice(1)))
  )
}

function checkIgnoreFile(
  name: string,
  source: string,
  project: Project,
  patterns?: string[]
): void {
  if ([".npmignore", ".gitignore"].includes(name) && !(source === project.dir && patterns))
    throw new Error(`Local package ignore files are not yet supported: ${join(source, name)}`)
}

async function visitFiles(
  project: Project,
  source: string,
  patterns: string[] | undefined,
  visit: (path: string, local: string) => Promise<void>
): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    pmRuntime().signal.throwIfAborted()
    checkIgnoreFile(entry.name, source, project, patterns)
    if (omitted.has(entry.name) || entry.name.startsWith(".swiz-pm-")) continue
    const path = join(source, entry.name)
    const local = relative(project.dir, path).split(sep).join("/")
    if (entry.isDirectory()) await visitFiles(project, path, patterns, visit)
    else if (entry.isFile() && selectedFile(local, project, patterns)) await visit(path, local)
    else if (entry.isSymbolicLink() && selectedFile(local, project, patterns))
      throw new Error(`Local package symlinks are not supported: ${path}`)
  }
}

/** Frozen directory snapshots only; keep copies isolated from workspace edits and builds. */
export async function copyLocalPackage(project: Project, destination: string): Promise<void> {
  const patterns = z.array(z.string()).optional().parse(project.manifest.files)
  await visitFiles(project, project.dir, patterns, async (path, local) => {
    await Bun.write(join(destination, local), Bun.file(path))
    chmodSync(join(destination, local), lstatSync(path).mode & 0o777)
  })
}

/** Hash exactly the files copied into a locked file: snapshot, including executable modes. */
export async function localPackageFingerprint(project: Project): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256")
  const patterns = z.array(z.string()).optional().parse(project.manifest.files)
  await visitFiles(project, project.dir, patterns, async (path, local) => {
    const bytes = await Bun.file(path).bytes()
    hash.update(JSON.stringify([local, lstatSync(path).mode & 0o777, bytes.length]))
    hash.update(bytes)
  })
  return hash.digest("hex")
}
