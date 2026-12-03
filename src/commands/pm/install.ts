import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { valid } from "semver"
import { z } from "zod"
import { writeBinShim } from "./bin-shim.ts"
import { buildAllowed } from "./build-policy.ts"
import { forEachConcurrent } from "./concurrency.ts"
import { PackageExtensions } from "./extensions.ts"
import { InstallState, installInputFingerprint } from "./install-state.ts"
import { copyLocalPackage, lockedLocalProject } from "./local-package.ts"
import { lockfileMatches, parseLockfile, readLockfile, serializeLockfile } from "./lockfile.ts"
import {
  dependencyGroups,
  dependencyKey,
  type LockedPackage,
  type Lockfile,
  type Manifest,
  manifestSchema,
  type PmOptions,
  type Project,
  packageIdentity,
  validateName,
  type Workspace,
} from "./model.ts"
import { Patches } from "./patches.ts"
import { Pnpmfile } from "./pnpmfile.ts"
import { profile } from "./profile.ts"
import {
  inside,
  loadRegistryConfig,
  type RegistryConfig,
  validateWorkspaceConfig,
} from "./project.ts"
import { platformMatches, Registry } from "./registry.ts"
import { Resolver } from "./resolver.ts"
import { pmRuntime } from "./runtime.ts"
import { orderProjects, runScript } from "./scripts.ts"
import { extractPackage, fetchPackage } from "./store.ts"

interface PackageNode {
  key: string
  pkg: LockedPackage
  required: boolean
  manifest?: Manifest
  local?: Project
}
interface Graph {
  nodes: Map<string, PackageNode>
  skipped: Set<string>
}

function dependencyEntries(
  project: Project,
  lock: Lockfile,
  options: PmOptions
): [string, string, boolean][] {
  const importer = lock.importers[project.id]
  if (!importer) throw new Error(`Lockfile is missing workspace importer ${project.id}`)
  return dependencyGroups.flatMap((group): [string, string, boolean][] => {
    if (
      (group === "devDependencies" && options.production) ||
      (group === "optionalDependencies" && !options.optional)
    )
      return []
    return Object.entries(importer[group] ?? {}).map(([name, entry]) => [
      name,
      entry.version,
      group !== "optionalDependencies",
    ])
  })
}

function linkedProject(workspace: Workspace, project: Project, reference: string): Project {
  const target = resolve(project.dir, reference.slice("link:".length))
  const local = workspace.projects.find((candidate) => candidate.dir === target)
  if (!local) throw new Error(`Lockfile link is not a workspace package: ${reference}`)
  return local
}

function collectGraph(workspace: Workspace, lock: Lockfile, options: PmOptions): Graph {
  const nodes = new Map<string, PackageNode>()
  const skipped = new Set<string>()
  const visit = (name: string, ref: string, required: boolean, project: Project): void => {
    validateName(name)
    if (ref.startsWith("link:")) {
      linkedProject(workspace, project, ref)
      return
    }
    const key = dependencyKey(name, ref)
    const pkg = lockedPackage(lock, key)
    const local = lockedLocalProject(workspace, key, pkg)
    const snapshot = lock.snapshots[key]!
    const existing = nodes.get(key)
    if (alreadyVisited(existing, required)) return
    nodes.set(key, { key, pkg, required, local })
    if (skipPlatform(key, pkg, required, options.lockfileOnly)) {
      skipped.add(key)
      return
    }
    const linkBase = local ? workspace.projects.find((entry) => entry.id === ".")! : project
    for (const [child, version] of Object.entries(snapshot.dependencies ?? {}))
      visit(child, version, required, linkBase)
    if (options.optional)
      for (const [child, version] of Object.entries(snapshot.optionalDependencies ?? {}))
        visit(child, version, false, linkBase)
  }
  for (const project of workspace.projects)
    for (const [name, ref, required] of dependencyEntries(project, lock, options))
      visit(name, ref, required, project)
  return { nodes, skipped }
}

function alreadyVisited(existing: PackageNode | undefined, required: boolean): boolean {
  return existing !== undefined && (existing.required || !required)
}

function lockedPackage(lock: Lockfile, key: string): LockedPackage {
  const pkg = lock.packages[packageIdentity(key).id]
  if (!pkg || !lock.snapshots[key]) throw new Error(`Incomplete pnpm lockfile: missing ${key}`)
  return pkg
}

function skipPlatform(
  key: string,
  pkg: LockedPackage,
  required: boolean,
  lockfileOnly: boolean
): boolean {
  if (lockfileOnly || platformMatches(pkg)) return false
  if (required) throw new Error(`Unsupported platform for required package ${key}`)
  return true
}

function storePath(root: string, key: string): string {
  const folder = key.replace(/\//g, "+").replace(/\(/g, "_").replace(/\)/g, "")
  const safe =
    folder.length > 120
      ? `${folder.slice(0, 70)}_${new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 32)}`
      : folder
  return join(root, "node_modules", ".pnpm", safe, "node_modules", packageIdentity(key).name)
}

function packageModules(root: string, key: string): string {
  const directory = dirname(storePath(root, key))
  return packageIdentity(key).name.startsWith("@") ? dirname(directory) : directory
}

async function linkDirectory(source: string, target: string, finalTarget = target): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  if (existsSync(target) || lstatSync(target, { throwIfNoEntry: false })) return
  symlinkSync(relative(dirname(finalTarget), source), target, "dir")
}

async function linkBins(
  manifest: Manifest,
  source: string,
  modules: string,
  root: string,
  finalModules = modules
): Promise<void> {
  for (const [name, path] of Object.entries(binaryEntries(manifest))) {
    const file = binaryPath(name, source, path)
    const target = join(modules, ".bin", name)
    await mkdir(dirname(target), { recursive: true })
    if (lstatSync(target, { throwIfNoEntry: false })) continue
    chmodSync(file, lstatSync(file).mode | 0o111)
    await writeBinShim(source, file, target, finalModules, root)
  }
}

function binaryEntries(manifest: Manifest): Record<string, string> {
  return typeof manifest.bin === "string"
    ? { [manifest.name?.split("/").at(-1) ?? ""]: manifest.bin }
    : (manifest.bin ?? {})
}

function binaryPath(name: string, source: string, path: string): string {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name))
    throw new Error(`Unsafe package binary name: ${name}`)
  const file = resolve(source, path)
  if (
    !inside(source, file) ||
    !existsSync(file) ||
    !inside(realpathSync(source), realpathSync(file))
  )
    throw new Error(`Unsafe or missing binary path for ${name}`)
  return file
}

async function materialize(
  graph: Graph,
  stage: string,
  config: RegistryConfig,
  options: PmOptions,
  patches: Patches
): Promise<void> {
  const nodes = [...graph.nodes].filter(([key]) => !graph.skipped.has(key))
  await forEachConcurrent(nodes, 4, async ([key, node]) => {
    if (node.local) {
      await copyLocalPackage(node.local, storePath(stage, key))
      node.manifest = node.local.manifest
      return
    }
    const bytes = await fetchPackage(key, node.pkg, config, options.offline)
    node.manifest = await extractPackage(bytes, storePath(stage, key))
    const identity = packageIdentity(key)
    if (
      node.manifest.name !== identity.name ||
      valid(node.manifest.version ?? "") !== identity.version
    )
      throw new Error(`Tarball identity does not match ${key}`)
    await patches.apply(key, storePath(stage, key))
    node.manifest = manifestSchema.parse(
      await Bun.file(join(storePath(stage, key), "package.json")).json()
    )
    if (
      node.manifest.name !== identity.name ||
      valid(node.manifest.version ?? "") !== identity.version
    )
      throw new Error(`Patch changed package identity: ${key}`)
  })
}

async function linkSnapshots(
  workspace: Workspace,
  lock: Lockfile,
  graph: Graph,
  stage: string,
  options: PmOptions
): Promise<void> {
  for (const [key, node] of graph.nodes) {
    if (!node.manifest) continue
    const modules = packageModules(stage, key)
    const snapshot = lock.snapshots[key]!
    const edges = {
      ...snapshot.dependencies,
      ...(options.optional ? snapshot.optionalDependencies : {}),
    }
    for (const [name, ref] of Object.entries(edges)) {
      if (ref.startsWith("link:")) {
        if (!node.local)
          throw new Error(`Workspace links inside registry snapshots are not yet supported: ${key}`)
        const root = workspace.projects.find((entry) => entry.id === ".")!
        const local = linkedProject(workspace, root, ref)
        const finalModules = packageModules(workspace.root, key)
        await linkDirectory(local.dir, join(modules, name), join(finalModules, name))
        await linkBins(local.manifest, local.dir, modules, workspace.root, finalModules)
        continue
      }
      const dependency = dependencyKey(name, ref)
      if (graph.skipped.has(dependency)) continue
      const child = graph.nodes.get(dependency)
      if (!child?.manifest) throw new Error(`Missing installed dependency ${dependency}`)
      const source = storePath(stage, dependency)
      await linkDirectory(source, join(modules, name))
      await linkBins(child.manifest, source, modules, stage)
    }
  }
}

function packagePattern(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}$`)
}

function privateHoistMatcher(
  workspace: Workspace,
  config: RegistryConfig,
  publicHoist = false
): (name: string) => boolean {
  const root = workspace.projects.find((project) => project.id === ".")!
  const enabled =
    workspace.config.hoist ?? root.manifest.pnpm?.hoist ?? config.values.hoist !== "false"
  const key = publicHoist ? "publicHoistPattern" : "hoistPattern"
  const patterns = hoistPatterns(workspace, key)
  const included = patterns.filter((pattern) => !pattern.startsWith("!")).map(packagePattern)
  const excluded = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => packagePattern(pattern.slice(1)))
  return (name) =>
    !!enabled &&
    included.some((pattern) => pattern.test(name)) &&
    !excluded.some((pattern) => pattern.test(name))
}

function hoistPatterns(workspace: Workspace, key: "publicHoistPattern" | "hoistPattern"): string[] {
  const root = workspace.projects.find((project) => project.id === ".")!
  return z
    .array(z.string())
    .parse(
      workspace.config[key] ?? root.manifest.pnpm?.[key] ?? (key === "hoistPattern" ? ["*"] : [])
    )
}

function hoistLocation(
  name: string,
  privateMatch: (name: string) => boolean,
  publicMatch: (name: string) => boolean
): "public" | "private" | undefined {
  if (publicMatch(name)) return "public"
  if (privateMatch(name)) return "private"
  return undefined
}

async function linkPrivateHoists(context: {
  workspace: Workspace
  lock: Lockfile
  graph: Graph
  stage: string
  config: RegistryConfig
  options: PmOptions
}): Promise<void> {
  const { workspace, lock, graph, stage, config, options } = context
  const matches = privateHoistMatcher(workspace, config)
  const matchesPublic = privateHoistMatcher(workspace, config, true)
  const queue = workspace.projects.flatMap((project) =>
    dependencyEntries(project, lock, options).map(([name, ref]) => [name, ref] as const)
  )
  const visited = new Set<string>()
  const hoisted = new Set<string>()
  // Breadth-first traversal prefers the closest installed version for each
  // undeclared import. Explicit dependency links always take precedence.
  for (let index = 0; index < queue.length; index++) {
    const [name, ref] = queue[index]!
    if (ref.startsWith("link:")) continue
    const key = dependencyKey(name, ref)
    const node = graph.nodes.get(key)
    if (!node?.manifest) continue
    const location = hoistLocation(name, matches, matchesPublic)
    if (location && !hoisted.has(name)) {
      hoisted.add(name)
      const modules =
        location === "public"
          ? join(stage, "node_modules")
          : join(stage, "node_modules", ".pnpm", "node_modules")
      const source = storePath(stage, key)
      await linkDirectory(source, join(modules, name))
      await linkBins(node.manifest, source, modules, stage)
    }
    if (visited.has(key)) continue
    visited.add(key)
    const snapshot = lock.snapshots[key]!
    const edges = {
      ...snapshot.dependencies,
      ...(options.optional ? snapshot.optionalDependencies : {}),
    }
    queue.push(...Object.entries(edges))
  }
}

async function linkProjects(
  workspace: Workspace,
  lock: Lockfile,
  graph: Graph,
  stage: string,
  options: PmOptions
): Promise<void> {
  for (const project of workspace.projects) {
    const modules = join(stage, project.id, "node_modules")
    await mkdir(modules, { recursive: true })
    for (const [name, ref] of dependencyEntries(project, lock, options)) {
      const finalModules = join(project.dir, "node_modules")
      if (ref.startsWith("link:")) {
        const local = linkedProject(workspace, project, ref)
        await linkDirectory(local.dir, join(modules, name), join(finalModules, name))
        await linkBins(local.manifest, local.dir, modules, workspace.root, finalModules)
      } else {
        const key = dependencyKey(name, ref)
        if (graph.skipped.has(key)) continue
        const source = storePath(stage, key)
        // Staging mirrors the workspace so these relative links survive the rename.
        await linkDirectory(source, join(modules, name))
        await linkBins(graph.nodes.get(key)!.manifest!, source, modules, stage)
      }
    }
  }
  await Bun.write(join(stage, "node_modules", ".pnpm", "lock.yaml"), serializeLockfile(lock))
}

interface Replacement {
  target: string
  staged: string
  backup?: string
  installed?: boolean
}

async function stagedFiles(
  workspace: Workspace,
  lock: Lockfile,
  originalLock: string | null,
  stage: string
): Promise<Replacement[]> {
  const files: Replacement[] = []
  const stageFile = async (target: string, contents: string): Promise<void> => {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Refusing to replace symlinked project file: ${target}`)
    const staged = join(stage, "files", String(files.length))
    await Bun.write(staged, contents)
    files.push({ target, staged })
  }
  for (const project of workspace.projects) {
    if (!isDeepStrictEqual(JSON.parse(project.original), project.manifest))
      await stageFile(
        join(project.dir, "package.json"),
        `${JSON.stringify(project.manifest, null, 2)}\n`
      )
  }
  // Retain the original bytes for headless installs, including comments/order.
  if (originalLock === null || !isDeepStrictEqual(parseLockfile(originalLock).lock, lock))
    await stageFile(join(workspace.root, "pnpm-lock.yaml"), serializeLockfile(lock, originalLock))
  return files
}

class RecoveryFailure extends Error {}

function commitReplacements(replacements: Replacement[], stage: string): void {
  try {
    for (let index = 0; index < replacements.length; index++) {
      const entry = replacements[index]!
      if (lstatSync(entry.target, { throwIfNoEntry: false })) {
        entry.backup = join(stage, `backup-${index}`)
        renameSync(entry.target, entry.backup)
      }
      renameSync(entry.staged, entry.target)
      entry.installed = true
    }
  } catch (error) {
    try {
      for (const entry of [...replacements].reverse()) {
        if (entry.installed) renameSync(entry.target, entry.staged)
        if (entry.backup) renameSync(entry.backup, entry.target)
      }
    } catch {
      throw new RecoveryFailure(`Install rollback failed; recovery files are preserved at ${stage}`)
    }
    throw error
  }
}

async function lifecycle(
  workspace: Workspace,
  graph: Graph,
  lock: Lockfile,
  options: PmOptions
): Promise<void> {
  if (options.ignoreScripts) return
  const allowed = buildAllowed(workspace)
  const visited = new Set<string>()
  const runNode = async (key: string): Promise<void> => {
    if (visited.has(key)) return
    visited.add(key)
    const node = graph.nodes.get(key)
    for (const [name, ref] of Object.entries(snapshotEdges(lock, key))) {
      if (!ref.startsWith("link:")) await runNode(dependencyKey(name, ref))
    }
    if (!node?.manifest || !allowed(node.manifest)) return
    await runLifecycle(
      { dir: storePath(workspace.root, key), manifest: node.manifest },
      workspace.root,
      ["preinstall", "install", "postinstall"]
    )
  }
  for (const key of graph.nodes.keys()) await runNode(key)
  await workspaceLifecycle(workspace, options)
}

async function workspaceLifecycle(workspace: Workspace, options: PmOptions): Promise<void> {
  if (options.ignoreScripts) return
  for (const project of orderProjects(workspace, workspace.projects)) {
    await runLifecycle(project, workspace.root, ["preinstall", "install", "postinstall", "prepare"])
  }
}

function snapshotEdges(lock: Lockfile, key: string): Record<string, string> {
  const snapshot = lock.snapshots[key]
  return { ...snapshot?.dependencies, ...snapshot?.optionalDependencies }
}

async function runLifecycle(
  project: Pick<Project, "dir" | "manifest">,
  root: string,
  scripts: string[]
): Promise<void> {
  for (const script of scripts)
    if (project.manifest.scripts?.[script]) await runScript(project, root, script)
}

export interface InstallResult {
  lock: Lockfile
  installed: number
  reused?: boolean
}

async function acquireInstallLock(guard: string): Promise<void> {
  try {
    await mkdir(guard)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        `Another swiz pm install may be active. If it has stopped, remove ${guard} and retry.`
      )
    throw error
  }
}

function frozenInstall(options: PmOptions, previous: Lockfile | null, checksum?: string): boolean {
  const ci = pmRuntime().env.CI
  const frozen = options.frozen ?? (!!ci && ci !== "false" && previous !== null)
  if (frozen && previous?.pnpmfileChecksum !== checksum)
    throw new Error(
      "Frozen lockfile pnpmfileChecksum does not match the current pnpmfile; run swiz pm install --no-frozen-lockfile"
    )
  return frozen
}

async function resolveLock(
  workspace: Workspace,
  config: RegistryConfig,
  options: PmOptions,
  patches: Patches,
  pnpmfile?: Pnpmfile
): Promise<{ lock: Lockfile; original: string | null }> {
  const previous = await readLockfile(workspace.root)
  const checksum = pnpmfile?.checksum
  const frozen = frozenInstall(options, previous.lock, checksum)
  const extensions = PackageExtensions.forWorkspace(workspace)
  const extendedWorkspace = extensions.workspace(workspace)
  const effectiveWorkspace = pnpmfile
    ? await pnpmfile.workspace(extendedWorkspace)
    : extendedWorkspace
  validateFrozenSettings(previous.lock, frozen, extensions, patches)
  const matches = matchesLock(previous.lock, effectiveWorkspace, { checksum, extensions, patches })
  if (frozen && (!matches || options.command === "update"))
    throw new Error(
      "Frozen lockfile is missing or out of date with package.json or workspace settings; run swiz pm install --no-frozen-lockfile"
    )
  const lock =
    matches && options.command !== "update"
      ? previous.lock!
      : await new Resolver(
          effectiveWorkspace,
          new Registry(config, options.offline),
          previous.lock,
          options.command === "update",
          { pnpmfile, patchHashes: patches.hashes }
        ).resolve()
  return { lock, original: previous.original }
}

function validateFrozenSettings(
  previous: Lockfile | null,
  frozen: boolean,
  extensions: PackageExtensions,
  patches: Patches
): void {
  if (!frozen) return
  if (previous?.packageExtensionsChecksum !== extensions.checksum)
    throw new Error("Frozen lockfile packageExtensionsChecksum does not match packageExtensions")
  if (previous && !patches.matches(previous))
    throw new Error("Frozen lockfile patchedDependencies do not match the current patch files")
}

function matchesLock(
  previous: Lockfile | null,
  workspace: Workspace,
  transforms: { checksum?: string; extensions: PackageExtensions; patches: Patches }
): boolean {
  return (
    previous !== null &&
    previous.pnpmfileChecksum === transforms.checksum &&
    previous.packageExtensionsChecksum === transforms.extensions.checksum &&
    transforms.patches.matches(previous) &&
    lockfileMatches(previous, workspace)
  )
}

function ignoreLifecycleScripts(
  workspace: Workspace,
  config: RegistryConfig,
  options: PmOptions
): boolean {
  return (
    options.ignoreScripts ||
    config.values["ignore-scripts"] === "true" ||
    workspace.config.ignoreScripts === true ||
    pmRuntime().env.npm_config_ignore_scripts === "true"
  )
}

async function assertInputsUnchanged(
  workspace: Workspace,
  originalLock: string | null
): Promise<void> {
  for (const project of workspace.projects) {
    if ((await Bun.file(join(project.dir, "package.json")).text()) !== project.original)
      throw new Error(`package.json changed during installation: ${project.dir}`)
  }
  const liveLock = Bun.file(join(workspace.root, "pnpm-lock.yaml"))
  if (((await liveLock.exists()) ? await liveLock.text() : null) !== originalLock)
    throw new Error("pnpm-lock.yaml changed during installation")
}

async function createInstallState(context: {
  workspace: Workspace
  lock: Lockfile
  graph: Graph
  config: RegistryConfig
  options: PmOptions
}): Promise<InstallState | undefined> {
  const { workspace, lock, graph, config, options } = context
  if (options.lockfileOnly) return undefined
  const locals = [...graph.nodes.values()].flatMap((node) =>
    node.local && !graph.skipped.has(node.key) ? [node.local] : []
  )
  const inputs = await profile("input fingerprint", () =>
    installInputFingerprint({ workspace, lock, config, options, locals })
  )
  return new InstallState(workspace, inputs)
}

async function validatePreparedInputs(
  workspace: Workspace,
  original: string | null,
  patches: Patches,
  pnpmfile?: Pnpmfile
): Promise<void> {
  await assertInputsUnchanged(workspace, original)
  await Pnpmfile.assertUnchanged(workspace.root, pnpmfile)
  await patches.assertUnchanged()
  pmRuntime().signal.throwIfAborted()
}

async function reuseInstallation(context: {
  workspace: Workspace
  options: PmOptions
  state?: InstallState
  changedFiles: boolean
  original: string | null
  patches: Patches
  pnpmfile?: Pnpmfile
}): Promise<boolean> {
  const { workspace, options, state, original, patches, pnpmfile } = context
  if (!state || options.command !== "install" || options.force || context.changedFiles) return false
  const receipt = await profile("reuse validation", () => state.reusable())
  if (!receipt) return false
  await validatePreparedInputs(workspace, original, patches, pnpmfile)
  state.invalidate()
  await profile("workspace lifecycle", () => workspaceLifecycle(workspace, options))
  await state.record(receipt)
  return true
}

export async function install(workspace: Workspace, options: PmOptions): Promise<InstallResult> {
  pmRuntime().signal.throwIfAborted()
  await validateWorkspaceConfig(workspace)
  const guard = join(workspace.root, ".swiz-pm-install-lock")
  await acquireInstallLock(guard)
  let stage: string | undefined
  let pnpmfile: Pnpmfile | undefined
  try {
    const config = await loadRegistryConfig(workspace, options)
    options.ignoreScripts = ignoreLifecycleScripts(workspace, config, options)
    pnpmfile = await Pnpmfile.load(workspace.root)
    const patches = await Patches.load(workspace)
    const { lock, original } = await profile("resolve", () =>
      resolveLock(workspace, config, options, patches, pnpmfile)
    )
    for (const key of Object.keys(lock.snapshots)) patches.validateKey(key)
    const graph = collectGraph(workspace, lock, options)
    stage = mkdtempSync(join(workspace.root, ".swiz-pm-stage-"))
    const replacements = await stagedFiles(workspace, lock, original, stage)
    const state = await createInstallState({ workspace, lock, graph, config, options })
    if (
      await reuseInstallation({
        workspace,
        options,
        state,
        changedFiles: replacements.length > 0,
        original,
        patches,
        pnpmfile,
      })
    )
      return { lock, installed: graph.nodes.size - graph.skipped.size, reused: true }
    if (!options.lockfileOnly) {
      const staging = stage
      await profile("materialize", () => materialize(graph, staging, config, options, patches))
      await profile("snapshot links", () => linkSnapshots(workspace, lock, graph, staging, options))
      await profile("project links", () => linkProjects(workspace, lock, graph, staging, options))
      await profile("hoist links", () =>
        linkPrivateHoists({ workspace, lock, graph, stage: staging, config, options })
      )
      for (const project of workspace.projects)
        replacements.unshift({
          target: join(project.dir, "node_modules"),
          staged: join(stage, project.id, "node_modules"),
        })
    }
    await validatePreparedInputs(workspace, original, patches, pnpmfile)
    commitReplacements(replacements, stage)
    if (!options.lockfileOnly)
      await profile("lifecycle", () => lifecycle(workspace, graph, lock, options))
    await profile("record installation", () => state?.record())
    return {
      lock,
      installed: [...graph.nodes.values()].filter((node) => node.manifest !== undefined).length,
    }
  } catch (error) {
    if (error instanceof RecoveryFailure) stage = undefined
    throw error
  } finally {
    await pnpmfile?.close()
    if (stage) await profile("cleanup", () => rmSync(stage!, { recursive: true, force: true }))
    rmSync(guard, { recursive: true, force: true })
  }
}
