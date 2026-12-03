import { resolve } from "node:path"
import type { Command } from "../types.ts"
import { install } from "./pm/install.ts"
import { readLockfile } from "./pm/lockfile.ts"
import {
  dependencyGroups,
  type PmOptions,
  type Project,
  parsePackageSpec,
  type Workspace,
} from "./pm/model.ts"
import { loadRegistryConfig, loadWorkspace, selectProjects } from "./pm/project.ts"
import { Registry } from "./pm/registry.ts"
import { orderProjects, runExecutable, runScript, ScriptFailure } from "./pm/scripts.ts"

const aliases: Record<string, string> = {
  i: "install",
  rm: "remove",
  uninstall: "remove",
  up: "update",
  ls: "list",
}
const commands = new Set([
  "install",
  "add",
  "remove",
  "update",
  "run",
  "exec",
  "list",
  "store",
  "help",
])
const booleanOptions: Record<string, Partial<PmOptions>> = {
  "--frozen-lockfile": { frozen: true },
  "--no-frozen-lockfile": { frozen: false },
  "--lockfile-only": { lockfileOnly: true },
  "--offline": { offline: true },
  "--prod": { production: true, group: "dependencies" },
  "--production": { production: true, group: "dependencies" },
  "-P": { group: "dependencies" },
  "--ignore-scripts": { ignoreScripts: true },
  "--no-optional": { optional: false },
  "--recursive": { recursive: true },
  "-r": { recursive: true },
  "--workspace-root": { workspaceRoot: true },
  "-w": { workspaceRoot: true },
  "--save-dev": { group: "devDependencies" },
  "-D": { group: "devDependencies" },
  "--save-optional": { group: "optionalDependencies" },
  "-O": { group: "optionalDependencies" },
  "--save-prod": { group: "dependencies" },
  "--save-exact": { exact: true },
  "-E": { exact: true },
  "--json": { json: true },
  "--help": { help: true },
  "-h": { help: true },
}
const valuedOptions = new Set(["--dir", "-C", "--filter", "-F", "--registry", "--store-dir"])

function consumeOption(args: string[], index: number, options: PmOptions): number | undefined {
  const arg = args[index]!
  if (Object.hasOwn(booleanOptions, arg)) {
    Object.assign(options, booleanOptions[arg])
    if (booleanOptions[arg]!.group) options.groupExplicit = true
    return index
  }
  const equal = arg.indexOf("=")
  const flag = equal < 0 ? arg : arg.slice(0, equal)
  if (!valuedOptions.has(flag)) return undefined
  const value = equal < 0 ? args[++index] : arg.slice(equal + 1)
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`)
  setOption(options, flag, value)
  return index
}

function forwardedArgs(args: string[]): string[] {
  return args[0] === "--" ? args.slice(1) : args
}

function chooseCommand(arg: string, options: PmOptions): boolean {
  options.command = Object.hasOwn(aliases, arg) ? aliases[arg]! : arg
  if (!commands.has(options.command)) {
    options.command = "run"
    options.args.push(arg)
  }
  return options.command === "exec" || options.args.length > 0
}

export function parsePmArgs(args: string[], cwd = process.cwd()): PmOptions {
  const options: PmOptions = {
    cwd,
    command: "install",
    args: [],
    lockfileOnly: false,
    offline: false,
    production: false,
    ignoreScripts: false,
    optional: true,
    recursive: false,
    workspaceRoot: false,
    filters: [],
    group: "dependencies",
    groupExplicit: false,
    exact: false,
    json: false,
    help: false,
  }
  let commandSeen = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") {
      options.args.push(...args.slice(index + 1))
      break
    }
    const consumed = consumeOption(args, index, options)
    if (consumed !== undefined) {
      index = consumed
      continue
    }
    if (arg.startsWith("-")) throw new Error(`Unsupported swiz pm option: ${arg}`)
    if (!commandSeen) {
      commandSeen = true
      if (chooseCommand(arg, options)) {
        options.args.push(...forwardedArgs(args.slice(index + 1)))
        break
      }
      continue
    }
    options.args.push(arg)
    if (options.command === "run") {
      options.args.push(...forwardedArgs(args.slice(index + 1)))
      break
    }
  }
  return options
}

function setOption(options: PmOptions, flag: string, value: string): void {
  if (flag === "--dir" || flag === "-C") options.cwd = resolve(options.cwd, value)
  else if (flag === "--filter" || flag === "-F") options.filters.push(value)
  else if (flag === "--registry") options.registry = value
  else if (flag === "--store-dir") options.storeDir = value
}

async function addDependencies(
  workspace: Workspace,
  projects: Project[],
  options: PmOptions
): Promise<void> {
  if (!options.args.length) throw new Error("Usage: swiz pm add <package>[@version] [-D|-O|-E]")
  assertAddTarget(workspace, projects, options)
  const registry = new Registry(await loadRegistryConfig(workspace, options), options.offline)
  for (const arg of options.args) {
    const { name, range } = parsePackageSpec(arg)
    const spec = await addedSpecifier(registry, name, range, options.exact)
    for (const project of projects) {
      const selectedGroup = options.groupExplicit
        ? options.group
        : (dependencyGroups.find((group) => project.manifest[group]?.[name] !== undefined) ??
          "dependencies")
      for (const group of dependencyGroups) delete project.manifest[group]?.[name]
      const dependencies = project.manifest[selectedGroup] ?? {}
      dependencies[name] = spec
      project.manifest[selectedGroup] = dependencies
    }
  }
}

function assertAddTarget(workspace: Workspace, projects: Project[], options: PmOptions): void {
  if (
    workspace.projects.length > 1 &&
    projects.some((p) => p.id === ".") &&
    !options.workspaceRoot &&
    !options.filters.length
  )
    throw new Error("Use -w to add dependencies to the workspace root")
}

async function addedSpecifier(
  registry: Registry,
  name: string,
  range: string,
  exact: boolean
): Promise<string> {
  if (range.startsWith("workspace:") || range.startsWith("npm:")) return range
  const pkg = await registry.resolve(name, range)
  if (exact) return pkg.version
  return /^(?:[~^*<>=]|\d|\|)/.test(range) ? range : `^${pkg.version}`
}

function removeDependencies(projects: Project[], args: string[]): void {
  if (!args.length) throw new Error("Usage: swiz pm remove <package>...")
  for (const project of projects)
    for (const name of args) {
      let found = false
      for (const group of dependencyGroups) {
        if (project.manifest[group]?.[name] !== undefined) {
          delete project.manifest[group]![name]
          found = true
        }
      }
      if (!found)
        throw new Error(`${name} is not a dependency of ${project.manifest.name ?? project.id}`)
    }
}

async function listDependencies(
  workspace: Workspace,
  projects: Project[],
  options: PmOptions
): Promise<void> {
  const { lock } = await readLockfile(workspace.root)
  const result = projects.map((project) => ({
    name: project.manifest.name,
    version: project.manifest.version,
    path: project.dir,
    ...lock?.importers[project.id],
  }))
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else
    for (const project of result) {
      process.stdout.write(
        `${project.name ?? project.path}${project.version ? `@${project.version}` : ""}\n`
      )
      for (const group of dependencyGroups)
        for (const [name, entry] of Object.entries(project[group] ?? {}))
          process.stdout.write(`  ${name} ${entry.version} (${group})\n`)
    }
}

const help = `swiz pm — native npm package manager, pnpm v9 lockfiles

Usage: swiz pm [options] <command> [arguments]

  install, i              Install the workspace (default)
  add <pkg>[@range]        Add a registry or workspace dependency
  remove, rm <pkg>         Remove a dependency
  update, up              Update the workspace within manifest ranges
  run <script> [args]      Run a package script (or use its name directly)
  exec <command> [args]    Run a command with local binaries on PATH
  list, ls [--json]        Show direct locked dependencies
  store path              Print the Swiz package cache path

Options: -C/--dir <path>, -r/--recursive, -w/--workspace-root,
  --filter <name-glob|./path>, --registry <url>, --store-dir <path>,
  --frozen-lockfile, --no-frozen-lockfile, --lockfile-only, --offline,
  --prod, --no-optional, --ignore-scripts, -D/--save-dev,
  -O/--save-optional, -E/--save-exact

Dependency builds require pnpm.onlyBuiltDependencies or the workspace setting.
Compatibility details: docs/package-manager.md
`

async function runReadCommand(
  workspace: Workspace,
  projects: Project[],
  options: PmOptions
): Promise<boolean> {
  if (options.command === "store") {
    if (options.args.join(" ") !== "path") throw new Error("Usage: swiz pm store path")
    process.stdout.write(`${(await loadRegistryConfig(workspace, options)).storeDir}\n`)
    return true
  }
  if (options.command === "list") {
    await listDependencies(workspace, projects, options)
    return true
  }
  if (options.command === "exec" || options.command === "run") {
    await runProjectCommands(workspace, projects, options)
    return true
  }
  return false
}

async function runProjectCommands(
  workspace: Workspace,
  projects: Project[],
  options: PmOptions
): Promise<void> {
  for (const project of orderProjects(workspace, projects)) {
    if (options.command === "exec") await runExecutable(project, workspace.root, options.args)
    else if (!options.args.length)
      process.stdout.write(`${JSON.stringify(project.manifest.scripts ?? {}, null, 2)}\n`)
    else await runScript(project, workspace.root, options.args[0]!, options.args.slice(1))
  }
}

function validateInstallArguments(options: PmOptions): void {
  if (["install", "update"].includes(options.command) && options.args.length)
    throw new Error(
      `swiz pm ${options.command} does not accept package arguments; use add to change a dependency`
    )
  if (options.command === "install" && options.filters.length)
    throw new Error("swiz pm install currently installs the entire workspace; omit --filter")
  if (
    options.command === "update" &&
    (options.filters.length || options.recursive || options.workspaceRoot)
  )
    throw new Error("swiz pm update currently updates the entire workspace")
}

export async function runPm(args: string[], cwd = process.cwd()): Promise<void> {
  const options = parsePmArgs(args, cwd)
  if (options.help || options.command === "help") {
    process.stdout.write(help)
    return
  }
  const workspace = await loadWorkspace(options.cwd)
  const projects = selectProjects(workspace, options)
  if (await runReadCommand(workspace, projects, options)) return
  validateInstallArguments(options)
  if (options.command === "add") await addDependencies(workspace, projects, options)
  if (options.command === "remove") removeDependencies(projects, options.args)
  const result = await install(workspace, options)
  const count = options.lockfileOnly ? Object.keys(result.lock.snapshots).length : result.installed
  process.stdout.write(
    `swiz pm: ${options.lockfileOnly ? "resolved" : "installed"} ${count} package snapshots across ${workspace.projects.length} projects\n`
  )
}

export const pmCommand: Command = {
  name: "pm",
  description: "Manage npm packages natively with pnpm lockfile and workspace compatibility",
  usage: "swiz pm [options] <install|add|remove|update|run|exec|list|store> [arguments]",
  passthroughOptions: true,
  options: [
    {
      flags: "--help, -h",
      description: "Show native package-manager commands and compatibility options",
    },
    {
      flags: "--frozen-lockfile",
      description: "Require a matching pnpm-lock.yaml without changing it",
    },
    {
      flags: "--filter <pattern>",
      description: "Select workspace packages by name glob or ./path",
    },
    { flags: "--dir, -C <path>", description: "Run in a different project directory" },
  ],
  async run(args) {
    try {
      await runPm(args)
    } catch (error) {
      if (!(error instanceof ScriptFailure)) throw error
      process.stderr.write(`${error.message}\n`)
      process.exitCode = error.exitCode
    }
  },
}
