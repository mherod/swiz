import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { parse } from "yaml"
import { z } from "zod"
import { readBuildPolicy } from "./build-policy.ts"
import { readExtensions } from "./extensions.ts"
import {
  manifestSchema,
  meaningful,
  type PmOptions,
  type Project,
  parsePackageSpec,
  type Workspace,
} from "./model.ts"
import { readOverrides } from "./overrides.ts"
import { readPatchSettings } from "./patches.ts"
import { pmHome, pmRuntime } from "./runtime.ts"

async function readProject(dir: string, root: string): Promise<Project> {
  const original = await Bun.file(join(dir, "package.json")).text()
  return {
    dir,
    id: relative(root, dir).split(sep).join("/") || ".",
    original,
    manifest: manifestSchema.parse(JSON.parse(original)),
  }
}

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function projectRoots(
  cwd: string
): Promise<{ root: string; nearest: string; workspace: boolean }> {
  let nearest: string | undefined
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    if (!nearest && (await Bun.file(join(dir, "package.json")).exists())) nearest = dir
    if (await Bun.file(join(dir, "pnpm-workspace.yaml")).exists()) {
      if (!nearest) throw new Error(`No package.json found in ${cwd}`)
      return { root: dir, nearest, workspace: true }
    }
    if (dirname(dir) === dir) break
  }
  if (!nearest) throw new Error(`No package.json found in ${cwd}`)
  return { root: nearest, nearest, workspace: false }
}

async function workspaceDirectories(
  root: string,
  config: Record<string, unknown>
): Promise<string[]> {
  const patterns = z.array(z.string()).parse(config.packages ?? ["**"])
  const excluded = patterns
    .filter((p) => p.startsWith("!"))
    .map((p) => new Bun.Glob(`${p.slice(1).replace(/\/$/, "")}/package.json`))
  const dirs = new Set([root])
  for (const pattern of patterns.filter((p) => !p.startsWith("!"))) {
    if (isAbsolute(pattern) || pattern.split("/").includes(".."))
      throw new Error(`Invalid workspace pattern: ${pattern}`)
    for await (const file of new Bun.Glob(`${pattern.replace(/\/$/, "")}/package.json`).scan({
      cwd: root,
      onlyFiles: true,
      followSymlinks: false,
    })) {
      if (
        file.split("/").some((p) => p === "node_modules" || p.startsWith(".")) ||
        excluded.some((glob) => glob.match(file))
      )
        continue
      const dir = realpathSync(dirname(join(root, file)))
      if (!inside(root, dir)) throw new Error(`Workspace package escapes workspace root: ${file}`)
      dirs.add(dir)
    }
  }
  return [...dirs].sort()
}

const unsupportedSettings = [
  "configDependencies",
  "catalog",
  "catalogs",
  "injectWorkspacePackages",
  "dependenciesMeta",
  "ignoredOptionalDependencies",
  "pnpmfile",
  "globalPnpmfile",
  "ignorePnpmfile",
  "useNodeVersion",
  "supportedArchitectures",
  "onlyBuiltDependenciesFile",
  "dangerouslyAllowAllBuilds",
  "engineStrict",
  "shamefullyHoist",
]

export function checkResolutionSettings(config: Record<string, unknown>): void {
  readOverrides(config.overrides)
  readExtensions(config.packageExtensions)
  readPatchSettings(config.patchedDependencies)
  readBuildPolicy(config.allowBuilds)
  z.boolean().optional().parse(config.hoist)
  z.array(z.string()).optional().parse(config.hoistPattern)
  z.array(z.string()).optional().parse(config.publicHoistPattern)
  if (config.minimumReleaseAge !== undefined && config.minimumReleaseAge !== 0)
    throw new Error("swiz pm does not yet enforce minimumReleaseAge")
  if (config.nodeLinker && config.nodeLinker !== "isolated")
    throw new Error("swiz pm currently supports only nodeLinker: isolated")
  if (config.autoInstallPeers === false)
    throw new Error("Fresh swiz pm resolution currently requires autoInstallPeers: true")
  for (const key of unsupportedSettings) {
    if (meaningful(config[key]))
      throw new Error(`swiz pm does not yet support pnpm ${key}; no project files were changed.`)
  }
  for (const key of ["linkWorkspacePackages", "preferWorkspacePackages"]) {
    if (meaningful(config[key]))
      throw new Error(`swiz pm requires ${key}: false; use explicit workspace: dependencies.`)
  }
}

export async function loadWorkspace(cwd: string): Promise<Workspace> {
  const roots = await projectRoots(cwd)
  const config = roots.workspace
    ? z
        .record(z.string(), z.unknown())
        .parse(parse(await Bun.file(join(roots.root, "pnpm-workspace.yaml")).text()) ?? {})
    : {}
  const projects = await Promise.all(
    (roots.workspace ? await workspaceDirectories(roots.root, config) : [roots.root]).map((dir) =>
      readProject(dir, roots.root)
    )
  )
  const names = new Set<string>()
  for (const project of projects) {
    if (project.manifest.name && names.has(project.manifest.name))
      throw new Error(`Duplicate workspace package: ${project.manifest.name}`)
    if (project.manifest.name) names.add(project.manifest.name)
  }
  const current = projects.find((p) => p.dir === roots.nearest)
  if (!current) throw new Error("Current package is excluded from pnpm-workspace.yaml")
  return { root: roots.root, current, projects, config }
}

export async function validateWorkspaceConfig(workspace: Workspace): Promise<void> {
  checkResolutionSettings(workspace.config)
  z.array(z.string()).optional().parse(workspace.config.onlyBuiltDependencies)
  for (const project of workspace.projects) {
    checkResolutionSettings(project.manifest.pnpm ?? {})
    if (project.id !== "." && meaningful(project.manifest.pnpm?.overrides))
      throw new Error("pnpm overrides must be configured at the workspace root")
    z.array(z.string()).optional().parse(project.manifest.pnpm?.onlyBuiltDependencies)
    if (meaningful(project.manifest.dependenciesMeta))
      throw new Error("swiz pm does not yet support dependenciesMeta")
  }
}

export function workspaceDependency(
  workspace: Workspace,
  project: Project,
  name: string,
  spec: string
): Project {
  const range = spec.slice("workspace:".length)
  const aliased = range.includes("@") ? parsePackageSpec(range) : { name, range }
  const local = range.startsWith(".")
    ? workspace.projects.find((p) => p.dir === resolve(project.dir, range))
    : workspace.projects.find((p) => p.manifest.name === aliased.name)
  if (!local) throw new Error(`Workspace dependency not found: ${name}@${spec}`)
  const wanted = aliased.range
  if (
    !range.startsWith(".") &&
    !["", "*", "^", "~"].includes(wanted) &&
    !Bun.semver.satisfies(local.manifest.version ?? "0.0.0", wanted)
  )
    throw new Error(`Workspace version does not satisfy ${name}@${spec}`)
  return local
}

export function selectProjects(workspace: Workspace, options: PmOptions): Project[] {
  if (options.filters.length) {
    const selected = workspace.projects.filter((p) =>
      options.filters.some((filter) => {
        if (filter.includes("...") || filter.startsWith("!") || filter.includes("["))
          throw new Error(
            `Unsupported workspace filter: ${filter}; use a package-name glob or ./path`
          )
        return (
          new Bun.Glob(filter).match(p.manifest.name ?? "") ||
          new Bun.Glob(filter.replace(/^\.\//, "")).match(p.id)
        )
      })
    )
    if (!selected.length)
      throw new Error(`No workspace packages match ${options.filters.join(", ")}`)
    return selected
  }
  if (options.workspaceRoot) return workspace.projects.filter((p) => p.id === ".")
  if (options.recursive)
    return workspace.projects.filter((p) => p.id !== "." || workspace.projects.length === 1)
  return [workspace.current]
}

export interface RegistryConfig {
  registry: string
  values: Record<string, string>
  storeDir: string
}

function expandEnv(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_match, key: string) => {
    const result = pmRuntime().env[key]
    if (result === undefined)
      throw new Error(`Missing npm configuration environment variable: ${key}`)
    return result
  })
}

export async function loadRegistryConfig(
  workspace: Workspace,
  options: PmOptions
): Promise<RegistryConfig> {
  const values: Record<string, string> = Object.create(null)
  const paths = new Set([
    join(pmHome(), ".npmrc"),
    join(workspace.root, ".npmrc"),
    join(workspace.current.dir, ".npmrc"),
  ])
  for (const path of paths) await mergeNpmrc(path, values)
  filterLegacyNpmrc(workspace, values)
  validateNpmrc(values)
  const registry = expandEnv(
    options.registry ??
      pmRuntime().env.npm_config_registry ??
      pmRuntime().env.NPM_CONFIG_REGISTRY ??
      pmRuntime().env.BUN_CONFIG_REGISTRY ??
      values.registry ??
      "https://registry.npmjs.org/"
  )
  const storeDir = resolve(
    options.cwd,
    options.storeDir ?? values["store-dir"] ?? join(pmHome(), ".cache", "swiz", "pm", "v1")
  )
  return { registry, values, storeDir }
}

function filterLegacyNpmrc(workspace: Workspace, values: Record<string, string>): void {
  const root = workspace.projects.find((project) => project.id === ".")!
  const pnpmMajor = /^pnpm@(\d+)\./.exec(String(root.manifest.packageManager ?? ""))?.[1]
  // pnpm 11+ keeps package-manager settings in workspace YAML. Its .npmrc
  // remains a registry/authentication source, not a legacy linker override.
  if (!pnpmMajor || Number(pnpmMajor) < 11) return
  for (const key of Object.keys(values))
    if (key !== "registry" && !key.endsWith(":registry") && !key.startsWith("//"))
      delete values[key]
}

async function mergeNpmrc(path: string, values: Record<string, string>): Promise<void> {
  if (!(await Bun.file(path).exists())) return
  for (const line of (await Bun.file(path).text()).split(/\r?\n/)) {
    const match = /^\s*([^#;=][^=]*?)\s*=\s*(.*?)\s*$/.exec(line)
    if (match) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2")
  }
}

function validateNpmrc(values: Record<string, string>): void {
  for (const key of ["pnpmfile", "pnpmfile[]", "global-pnpmfile"])
    if (values[key]) throw new Error(`Unsupported .npmrc setting: ${key}`)
  if (values.hoist && !["true", "false"].includes(values.hoist))
    throw new Error(`Unsupported .npmrc setting: hoist=${values.hoist}`)
  if (values["hoist-pattern"] || values["hoist-pattern[]"])
    throw new Error("Configure hoistPattern in pnpm-workspace.yaml instead of .npmrc")
  const supported: Record<string, string> = {
    "node-linker": "isolated",
    "shamefully-hoist": "false",
    "shared-workspace-lockfile": "true",
    "ignore-pnpmfile": "false",
    "auto-install-peers": "true",
    "engine-strict": "false",
    "link-workspace-packages": "false",
    "prefer-workspace-packages": "false",
    "inject-workspace-packages": "false",
  }
  for (const [key, value] of Object.entries(supported)) {
    if (values[key] && values[key] !== value)
      throw new Error(`Unsupported .npmrc setting: ${key}=${values[key]}`)
  }
}

export function registryFor(name: string, config: RegistryConfig): string {
  const scope = name.startsWith("@") ? name.split("/")[0] : undefined
  const registry = expandEnv((scope && config.values[`${scope}:registry`]) || config.registry)
  const url = new URL(registry.endsWith("/") ? registry : `${registry}/`)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Registry must be an HTTP(S) URL without embedded credentials")
  return url.href
}

export function authorization(url: URL, config: RegistryConfig): string | undefined {
  const candidates = Object.keys(config.values)
    .filter((key) => key.endsWith(":_authToken") && key.startsWith("//"))
    .sort((a, b) => b.length - a.length)
  const target = `//${url.host}${url.pathname}`
  const key = candidates.find((candidate) => {
    const prefix = candidate.slice(0, -":_authToken".length)
    return target === prefix || target.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
  })
  return key ? `Bearer ${expandEnv(config.values[key]!)}` : undefined
}
