import { join, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parseAllDocuments, stringify } from "yaml"
import {
  dependencyGroups,
  dependencyKey,
  type Lockfile,
  lockfileSchema,
  meaningful,
  type Project,
  packageIdentity,
  type Workspace,
  withAutoInstalledPeers,
} from "./model.ts"
import { Overrides, workspaceOverrides } from "./overrides.ts"
import { checkResolutionSettings, workspaceDependency } from "./project.ts"

export async function readLockfile(
  root: string
): Promise<{ lock: Lockfile | null; original: string | null }> {
  const file = Bun.file(join(root, "pnpm-lock.yaml"))
  if (!(await file.exists())) return { lock: null, original: null }
  const original = await file.text()
  return { lock: parseLockfile(original).lock, original }
}

function validatedLock(value: unknown): Lockfile {
  const lock = lockfileSchema.parse(value)
  if (String(lock.lockfileVersion) !== "9.0")
    throw new Error(
      `Unsupported pnpm lockfileVersion ${lock.lockfileVersion}; swiz pm currently supports 9.0`
    )
  checkResolutionSettings({ ...lock, patchedDependencies: undefined })
  for (const key of ["untrackedPnpmfileReadPackageHook"]) {
    if (meaningful(lock[key])) throw new Error(`Unsupported pnpm lockfile feature: ${key}`)
  }
  if (lock.settings?.excludeLinksFromLockfile === true)
    throw new Error("swiz pm requires excludeLinksFromLockfile: false")
  return lock
}

function validateEnvironmentLock(lock: Lockfile): void {
  const importer = lock.importers["."]
  if (
    Object.keys(lock.importers).length !== 1 ||
    !importer ||
    !meaningful(importer.packageManagerDependencies) ||
    meaningful(importer.configDependencies) ||
    Object.keys(importer).some(
      (key) => !["configDependencies", "packageManagerDependencies"].includes(key)
    )
  )
    throw new Error(
      "Unsupported pnpm environment lockfile; only package-manager dependencies can be preserved"
    )
}

export function parseLockfile(original: string): { lock: Lockfile; prefix: string } {
  const documents = parseAllDocuments(original)
  if (documents.length < 1 || documents.length > 2)
    throw new Error(
      "Unsupported pnpm lockfile: expected a project document with an optional environment document"
    )
  for (const document of documents) if (document.errors.length) throw document.errors[0]
  let prefix = ""
  if (documents.length === 2) {
    validateEnvironmentLock(validatedLock(documents[0]!.toJS()))
    prefix = `${original.slice(0, documents[1]!.range![0])}---\n`
  }
  const lock = validatedLock(documents.at(-1)!.toJS())
  for (const importer of Object.values(lock.importers))
    if (meaningful(importer.packageManagerDependencies) || meaningful(importer.configDependencies))
      throw new Error(
        "Unsupported pnpm project lockfile: environment dependencies require a separate document"
      )
  return { lock, prefix }
}

export function lockfileMatches(lock: Lockfile, workspace: Workspace): boolean {
  const overrides = workspaceOverrides(workspace)
  if (!isDeepStrictEqual(lock.overrides ?? {}, overrides)) return false
  const overrider = new Overrides(overrides)
  if (Object.keys(lock.importers).length !== workspace.projects.length) return false
  return workspace.projects.every((project) => {
    const importer = lock.importers[project.id]
    if (!importer) return false
    const manifest = withAutoInstalledPeers(overrider.apply(project.manifest))
    return dependencyGroups.every((group) => {
      const expected = manifest[group] ?? {}
      const actual = importer[group] ?? {}
      const specsMatch =
        Object.keys(expected).length === Object.keys(actual).length &&
        Object.entries(expected).every(([name, specifier]) => actual[name]?.specifier === specifier)
      if (!specsMatch) return false
      return Object.entries(expected).every(([name, specifier]) => {
        if (specifier.startsWith("file:"))
          return localReferenceMatches(workspace, project, name, specifier, actual[name]!.version)
        if (!specifier.startsWith("workspace:")) return !actual[name]!.version.startsWith("link:")
        const target = workspaceDependency(workspace, project, name, specifier)
        const link = relative(project.dir, target.dir).split(sep).join("/") || "."
        return actual[name]!.version === `link:${link}`
      })
    })
  })
}

function localReferenceMatches(
  workspace: Workspace,
  project: Project,
  name: string,
  specifier: string,
  reference: string
): boolean {
  const target = workspace.projects.find(
    (entry) => entry.dir === resolve(project.dir, specifier.slice(5))
  )
  if (!target) return false
  if (reference.startsWith("link:")) return resolve(project.dir, reference.slice(5)) === target.dir
  const identity = packageIdentity(dependencyKey(name, reference))
  return (
    identity.name === target.manifest.name &&
    identity.version.startsWith("file:") &&
    resolve(workspace.root, identity.version.slice(5)) === target.dir
  )
}

export function serializeLockfile(lock: Lockfile, original?: string | null): string {
  const prefix = original ? parseLockfile(original).prefix : ""
  return prefix + stringify(lock, { lineWidth: 0, sortMapEntries: true })
}
