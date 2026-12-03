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

async function copyDirectory(
  project: Project,
  source: string,
  destination: string,
  patterns: string[] | undefined
): Promise<void> {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    pmRuntime().signal.throwIfAborted()
    if ([".npmignore", ".gitignore"].includes(entry.name))
      throw new Error(
        `Local package ignore files are not yet supported: ${join(source, entry.name)}`
      )
    if (omitted.has(entry.name) || entry.name.startsWith(".swiz-pm-")) continue
    const path = join(source, entry.name)
    const local = relative(project.dir, path).split(sep).join("/")
    if (entry.isDirectory()) await copyDirectory(project, path, destination, patterns)
    else if (entry.isFile() && selectedFile(local, project, patterns)) {
      await Bun.write(join(destination, local), Bun.file(path))
      chmodSync(join(destination, local), lstatSync(path).mode & 0o777)
    } else if (entry.isSymbolicLink() && selectedFile(local, project, patterns))
      throw new Error(`Local package symlinks are not supported: ${path}`)
  }
}

/** Frozen directory snapshots only; keep copies isolated from workspace edits and builds. */
export async function copyLocalPackage(project: Project, destination: string): Promise<void> {
  for (const path of [".npmignore", ".gitignore"])
    if (await Bun.file(join(project.dir, path)).exists())
      throw new Error(
        `Local package ignore files are not yet supported: ${join(project.dir, path)}`
      )
  const patterns = z.array(z.string()).optional().parse(project.manifest.files)
  await copyDirectory(project, project.dir, destination, patterns)
}
