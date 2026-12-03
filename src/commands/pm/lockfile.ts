import { join, relative, sep } from "node:path"
import { parse, stringify } from "yaml"
import {
  dependencyGroups,
  type Lockfile,
  lockfileSchema,
  meaningful,
  type Workspace,
} from "./model.ts"
import { checkResolutionSettings, workspaceDependency } from "./project.ts"

export async function readLockfile(
  root: string
): Promise<{ lock: Lockfile | null; original: string | null }> {
  const file = Bun.file(join(root, "pnpm-lock.yaml"))
  if (!(await file.exists())) return { lock: null, original: null }
  const original = await file.text()
  const lock = lockfileSchema.parse(parse(original))
  if (String(lock.lockfileVersion) !== "9.0")
    throw new Error(
      `Unsupported pnpm lockfileVersion ${lock.lockfileVersion}; swiz pm currently supports 9.0`
    )
  checkResolutionSettings(lock)
  for (const key of [
    "packageExtensionsChecksum",
    "pnpmfileChecksum",
    "untrackedPnpmfileReadPackageHook",
  ]) {
    if (meaningful(lock[key])) throw new Error(`Unsupported pnpm lockfile feature: ${key}`)
  }
  if (lock.settings?.excludeLinksFromLockfile === true)
    throw new Error("swiz pm requires excludeLinksFromLockfile: false")
  return { lock, original }
}

export function lockfileMatches(lock: Lockfile, workspace: Workspace): boolean {
  if (Object.keys(lock.importers).length !== workspace.projects.length) return false
  return workspace.projects.every((project) => {
    const importer = lock.importers[project.id]
    if (!importer) return false
    return dependencyGroups.every((group) => {
      const expected = project.manifest[group] ?? {}
      const actual = importer[group] ?? {}
      const specsMatch =
        Object.keys(expected).length === Object.keys(actual).length &&
        Object.entries(expected).every(([name, specifier]) => actual[name]?.specifier === specifier)
      if (!specsMatch) return false
      return Object.entries(expected).every(([name, specifier]) => {
        if (!specifier.startsWith("workspace:")) return !actual[name]!.version.startsWith("link:")
        const target = workspaceDependency(workspace, project, name, specifier)
        const link = relative(project.dir, target.dir).split(sep).join("/") || "."
        return actual[name]!.version === `link:${link}`
      })
    })
  })
}

export function serializeLockfile(lock: Lockfile): string {
  return stringify(lock, { lineWidth: 0, sortMapEntries: true })
}
