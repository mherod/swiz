import { z } from "zod"

export const dependencyGroups = ["dependencies", "devDependencies", "optionalDependencies"] as const
export type DependencyGroup = (typeof dependencyGroups)[number]
const strings = z.record(z.string(), z.string())
export const manifestSchema = z
  .object({
    name: z.string().optional(),
    version: z.string().optional(),
    dependencies: strings.optional(),
    devDependencies: strings.optional(),
    optionalDependencies: strings.optional(),
    peerDependencies: strings.optional(),
    peerDependenciesMeta: z
      .record(z.string(), z.object({ optional: z.boolean().optional() }))
      .optional(),
    scripts: strings.optional(),
    bin: z.union([z.string(), strings]).optional(),
    os: z.array(z.string()).optional(),
    cpu: z.array(z.string()).optional(),
    libc: z.array(z.string()).optional(),
    engines: z.union([strings, z.array(z.string())]).optional(),
    pnpm: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()
export type Manifest = z.infer<typeof manifestSchema>

export function withAutoInstalledPeers(manifest: Manifest): Manifest {
  const result = structuredClone(manifest)
  for (const [name, range] of Object.entries(result.peerDependencies ?? {})) {
    if (dependencyGroups.some((group) => result[group]?.[name] !== undefined)) continue
    result.dependencies ??= {}
    result.dependencies[name] = range
  }
  return result
}

export const lockedPackageSchema = manifestSchema.extend({
  resolution: z
    .object({ integrity: z.string().optional(), tarball: z.string().optional() })
    .passthrough(),
  hasBin: z.boolean().optional(),
})
export type LockedPackage = z.infer<typeof lockedPackageSchema>
const lockedDependencies = z.record(
  z.string(),
  z.object({ specifier: z.string(), version: z.string() }).passthrough()
)
export const importerSchema = z
  .object({
    dependencies: lockedDependencies.optional(),
    devDependencies: lockedDependencies.optional(),
    optionalDependencies: lockedDependencies.optional(),
  })
  .passthrough()
export type Importer = z.infer<typeof importerSchema>
export const snapshotSchema = z
  .object({
    dependencies: strings.optional(),
    optionalDependencies: strings.optional(),
  })
  .passthrough()
export type Snapshot = z.infer<typeof snapshotSchema>
export const lockfileSchema = z
  .object({
    lockfileVersion: z.union([z.string(), z.number()]),
    settings: z.record(z.string(), z.unknown()).optional(),
    overrides: strings.optional(),
    pnpmfileChecksum: z.string().optional(),
    packageExtensionsChecksum: z.string().optional(),
    patchedDependencies: z
      .record(z.string(), z.union([z.string(), z.object({ hash: z.string(), path: z.string() })]))
      .optional(),
    importers: z.record(z.string(), importerSchema),
    packages: z.record(z.string(), lockedPackageSchema).default({}),
    snapshots: z.record(z.string(), snapshotSchema).default({}),
  })
  .passthrough()
export type Lockfile = z.infer<typeof lockfileSchema>
export interface Project {
  dir: string
  id: string
  manifest: Manifest
  original: string
}
export interface Workspace {
  root: string
  current: Project
  projects: Project[]
  config: Record<string, unknown>
}
export interface PmOptions {
  cwd: string
  command: string
  args: string[]
  registry?: string
  storeDir?: string
  frozen?: boolean
  lockfileOnly: boolean
  force: boolean
  offline: boolean
  production: boolean
  ignoreScripts: boolean
  optional: boolean
  recursive: boolean
  workspaceRoot: boolean
  filters: string[]
  group: DependencyGroup
  groupExplicit: boolean
  exact: boolean
  json: boolean
  help: boolean
}

export function validateName(name: string): void {
  if (["__proto__", "constructor", "prototype"].includes(name))
    throw new Error(`Unsupported reserved package name: ${name}`)
  if (
    !/^(?:@[a-zA-Z0-9._~-]+\/)?[a-zA-Z0-9_~][a-zA-Z0-9._~-]*$/.test(name) ||
    name === "node_modules"
  ) {
    throw new Error(`Invalid package name: ${name}`)
  }
}

export function parsePackageSpec(input: string): { name: string; range: string } {
  const separator = input.indexOf("@", input.startsWith("@") ? 1 : 0)
  const name = separator < 0 ? input : input.slice(0, separator)
  validateName(name)
  return { name, range: separator < 0 ? "latest" : input.slice(separator + 1) || "latest" }
}

export function packageIdentity(key: string): { name: string; version: string; id: string } {
  const id = key.split("(")[0]!
  const { name, range: version } = parsePackageSpec(id)
  const local = /^file:[^\\:\0]+$/.test(version) && !version.slice(5).split("/").includes("..")
  if (!local && !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) {
    throw new Error(`Unsupported pnpm package reference: ${key}`)
  }
  return { name, version, id }
}

export function dependencyKey(name: string, reference: string): string {
  validateName(name)
  return /^\d/.test(reference) || reference.startsWith("file:") ? `${name}@${reference}` : reference
}

export function packageReference(name: string, key: string): string {
  return key.startsWith(`${name}@`) ? key.slice(name.length + 1) : key
}

export function meaningful(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false
  if (typeof value === "object") return Object.keys(value).length > 0
  return true
}
