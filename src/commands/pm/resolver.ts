import { relative, sep } from "node:path"
import { PackageExtensions } from "./extensions.ts"
import {
  dependencyGroups,
  dependencyKey,
  type Importer,
  type LockedPackage,
  type Lockfile,
  type Project,
  packageIdentity,
  packageReference,
  parsePackageSpec,
  type Snapshot,
  validateName,
  type Workspace,
  withAutoInstalledPeers,
} from "./model.ts"
import { Overrides, workspaceOverrides } from "./overrides.ts"
import type { Pnpmfile } from "./pnpmfile.ts"
import { workspaceDependency } from "./project.ts"
import { packageIntegrity, type Registry, type RegistryPackage } from "./registry.ts"

interface Resolved {
  name: string
  version: string
  pkg?: RegistryPackage
  link?: Project
}

interface ResolutionTransforms {
  pnpmfile?: Pnpmfile
  patchHashes?: Record<string, string>
}

function lockedMetadata(pkg: RegistryPackage): LockedPackage {
  const result: LockedPackage = {
    resolution: { integrity: packageIntegrity(pkg), tarball: pkg.dist.tarball },
  }
  for (const key of [
    "peerDependencies",
    "peerDependenciesMeta",
    "engines",
    "os",
    "cpu",
    "libc",
  ] as const) {
    if (pkg[key]) Object.assign(result, { [key]: pkg[key] })
  }
  if (pkg.bin) result.hasBin = true
  return result
}

export class Resolver {
  readonly lock: Lockfile = {
    lockfileVersion: "9.0",
    settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers: {},
    packages: {},
    snapshots: {},
  }
  private readonly peerVersions = new Map<string, string>()
  private readonly contexts: Map<string, Resolved>[] = []
  private readonly overrides: Overrides
  private readonly extensions: PackageExtensions
  private readonly pnpmfile?: Pnpmfile
  private readonly patchHashes: Record<string, string>
  private readonly hookedPackages = new Map<string, Promise<RegistryPackage>>()

  constructor(
    private readonly workspace: Workspace,
    private readonly registry: Registry,
    private readonly previous: Lockfile | null,
    private readonly update: boolean,
    transforms: ResolutionTransforms = {}
  ) {
    const { pnpmfile, patchHashes = {} } = transforms
    this.pnpmfile = pnpmfile
    this.patchHashes = patchHashes
    this.overrides = new Overrides(workspaceOverrides(workspace))
    this.extensions = PackageExtensions.forWorkspace(workspace)
    if (this.extensions.checksum) this.lock.packageExtensionsChecksum = this.extensions.checksum
    if (Object.keys(patchHashes).length) this.lock.patchedDependencies = patchHashes
    if (Object.keys(this.overrides.values).length) this.lock.overrides = this.overrides.values
    if (pnpmfile?.checksum) this.lock.pnpmfileChecksum = pnpmfile.checksum
  }

  private async select(
    name: string,
    spec: string,
    project: Project,
    preferred?: string
  ): Promise<Resolved> {
    validateName(name)
    if (spec.startsWith("workspace:")) {
      const link = workspaceDependency(this.workspace, project, name, spec)
      return { name: link.manifest.name ?? name, version: link.manifest.version ?? "0.0.0", link }
    }
    const alias = spec.startsWith("npm:") ? parsePackageSpec(spec.slice(4)) : { name, range: spec }
    if (/[:/]/.test(alias.range))
      throw new Error(
        `Unsupported dependency protocol: ${name}@${spec}; use a registry version or workspace:`
      )
    const preferredVersion =
      preferred && !preferred.startsWith("link:")
        ? packageIdentity(dependencyKey(name, preferred)).version
        : undefined
    const original = await this.registry.resolve(
      alias.name,
      alias.range || "latest",
      this.update ? undefined : preferredVersion
    )
    const pkg = await this.readPackage(original)
    return { name: pkg.name, version: pkg.version, pkg }
  }

  private async readPackage(pkg: RegistryPackage): Promise<RegistryPackage> {
    const key = `${pkg.name}@${pkg.version}`
    if (!this.hookedPackages.has(key))
      this.hookedPackages.set(
        key,
        (
          this.pnpmfile?.readPackage(this.extensions.apply(pkg)) ??
          Promise.resolve(this.extensions.apply(pkg))
        ).then((manifest) => ({
          ...this.overrides.apply(manifest),
          name: pkg.name,
          version: pkg.version,
          dist: pkg.dist,
        }))
      )
    return this.hookedPackages.get(key)!
  }

  private async selectSet(
    specs: Record<string, string>,
    project: Project,
    preferred: Record<string, string> = {}
  ): Promise<Map<string, Resolved>> {
    const selected = new Map<string, Resolved>()
    for (const [name, spec] of Object.entries(specs))
      selected.set(name, await this.select(name, spec, project, preferred[name]))
    return selected
  }

  private async peers(
    selected: Resolved,
    context: Map<string, Resolved>,
    project: Project
  ): Promise<Map<string, Resolved>> {
    const peers = new Map<string, Resolved>()
    for (const [name, range] of Object.entries(selected.pkg?.peerDependencies ?? {})) {
      const existing = context.get(name)
      if (!existing && selected.pkg?.peerDependenciesMeta?.[name]?.optional) continue
      const provider = existing ?? (await this.select(name, range, project))
      this.validatePeer(name, range, provider)
      peers.set(name, provider)
    }
    return peers
  }

  private validatePeer(name: string, range: string, provider: Resolved): void {
    if (!Bun.semver.satisfies(provider.version, range))
      throw new Error(`Unsatisfied peer ${name}@${range}; found ${provider.version}`)
    if (provider.link || Object.keys(provider.pkg?.peerDependencies ?? {}).length)
      throw new Error(
        `Resolving workspace or nested peer providers is not yet supported (${name}); install from an existing pnpm v9 lockfile`
      )
    const previous = this.peerVersions.get(name)
    if (previous && previous !== provider.version)
      throw new Error(`Multiple peer contexts for ${name} require an existing pnpm v9 lockfile`)
    this.peerVersions.set(name, provider.version)
  }

  private async snapshot(
    selected: Resolved,
    context: Map<string, Resolved>,
    project: Project
  ): Promise<string> {
    this.contexts.push(context)
    if (selected.link)
      return `link:${relative(project.dir, selected.link.dir).split(sep).join("/") || "."}`
    const pkg = selected.pkg!
    const peers = await this.peers(selected, context, project)
    const id = `${pkg.name}@${pkg.version}`
    const suffix = [...peers]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, peer]) => `(${name}@${peer.version})`)
      .join("")
    const patch = this.patchSuffix(id)
    const key = `${id}${patch}${suffix}`
    if (this.lock.snapshots[key]) return key
    this.lock.packages[id] = lockedMetadata(pkg)
    const snapshot: Snapshot = {}
    this.lock.snapshots[key] = snapshot
    const specs = { ...pkg.dependencies, ...pkg.optionalDependencies }
    const children = await this.selectSet(specs, project)
    for (const [name, peer] of peers) if (!children.has(name)) children.set(name, peer)
    const childContext = new Map([...context, ...peers, ...children, [pkg.name, selected] as const])
    for (const [name, child] of children) {
      const group = pkg.optionalDependencies?.[name] ? "optionalDependencies" : "dependencies"
      const ref = await this.snapshot(child, childContext, project)
      snapshot[group] ??= {}
      snapshot[group][name] = packageReference(name, ref)
    }
    return key
  }

  private patchSuffix(id: string): string {
    const hash = this.patchHashes[id]
    return hash ? `(patch_hash=${hash})` : ""
  }

  private async importer(project: Project): Promise<Importer> {
    const manifest = withAutoInstalledPeers(this.overrides.apply(project.manifest))
    const specs = Object.assign({}, ...dependencyGroups.map((group) => manifest[group])) as Record<
      string,
      string
    >
    const old = this.previous?.importers[project.id]
    const preferred: Record<string, string> = {}
    for (const group of dependencyGroups)
      for (const [name, entry] of Object.entries(old?.[group] ?? {}))
        preferred[name] = entry.version
    const selected = await this.selectSet(specs, project, preferred)
    const importer: Importer = {}
    for (const group of dependencyGroups) {
      for (const [name, specifier] of Object.entries(manifest[group] ?? {})) {
        const ref = await this.snapshot(selected.get(name)!, selected, project)
        importer[group] ??= {}
        importer[group][name] = {
          specifier,
          version: packageReference(name, ref),
        }
      }
    }
    return importer
  }

  async resolve(): Promise<Lockfile> {
    for (const project of this.workspace.projects)
      this.lock.importers[project.id] = await this.importer(project)
    for (const context of this.contexts)
      for (const [name, version] of this.peerVersions) {
        const provider = context.get(name)
        if (provider && provider.version !== version)
          throw new Error(`Multiple peer contexts for ${name} require an existing pnpm v9 lockfile`)
      }
    return this.lock
  }
}
