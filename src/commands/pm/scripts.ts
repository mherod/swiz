import { delimiter, dirname, join } from "node:path"
import type { Manifest, Project, Workspace } from "./model.ts"
import { workspaceDependency } from "./project.ts"
import { pmRuntime } from "./runtime.ts"

export function scriptEnvironment(
  dir: string,
  root: string,
  manifest: Manifest,
  event?: string
): NodeJS.ProcessEnv {
  const bins: string[] = []
  for (let parent = dir; ; parent = dirname(parent)) {
    bins.push(join(parent, "node_modules", ".bin"))
    if (parent === root || dirname(parent) === parent) break
  }
  return {
    ...pmRuntime().env,
    PATH: [...bins, pmRuntime().env.PATH ?? ""].join(delimiter),
    INIT_CWD: pmRuntime().cwd,
    npm_package_json: join(dir, "package.json"),
    npm_package_name: manifest.name ?? "",
    npm_package_version: manifest.version ?? "",
    npm_lifecycle_event: event,
    npm_lifecycle_script: event ? manifest.scripts?.[event] : undefined,
    npm_config_user_agent: `swiz-pm/0.1.0 bun/${Bun.version}`,
    npm_node_execpath: process.execPath,
  }
}

export class ScriptFailure extends Error {
  constructor(
    readonly exitCode: number,
    label: string
  ) {
    super(`${label} exited with code ${exitCode}`)
  }
}

export async function runScript(
  project: Pick<Project, "dir" | "manifest">,
  root: string,
  script: string,
  args: string[] = []
): Promise<void> {
  const command = project.manifest.scripts?.[script]
  if (command === undefined)
    throw new Error(`Missing script "${script}" in ${project.manifest.name ?? project.dir}`)
  const quoted = args.map((arg) => `'${arg.replace(/'/g, "'\\''")}'`).join(" ")
  await execute(["sh", "-c", `${command}${quoted ? ` ${quoted}` : ""}`], project, root, script)
}

export async function runExecutable(project: Project, root: string, args: string[]): Promise<void> {
  if (!args.length) throw new Error("Usage: swiz pm exec <command> [arguments]")
  await execute(args, project, root)
}

async function relay(
  stream: ReadableStream<Uint8Array>,
  write: (data: Uint8Array) => Promise<void>
): Promise<void> {
  for await (const chunk of stream) await write(chunk)
}

export function killGroup(child: Bun.Subprocess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

async function execute(
  args: string[],
  project: Pick<Project, "dir" | "manifest">,
  root: string,
  event?: string
): Promise<void> {
  const runtime = pmRuntime()
  runtime.signal.throwIfAborted()
  const child = Bun.spawn(args, {
    cwd: project.dir,
    env: scriptEnvironment(project.dir, root, project.manifest, event),
    stdin: runtime.input ? "pipe" : "inherit",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  })
  const abort = () => {
    killGroup(child, "SIGTERM")
    setTimeout(() => killGroup(child, "SIGKILL"), 500).unref()
  }
  runtime.signal.addEventListener("abort", abort, { once: true })
  try {
    if (runtime.input && child.stdin) await runtime.input.attach(child.stdin)
    await Promise.all([
      relay(child.stdout, runtime.stdout),
      relay(child.stderr, runtime.stderr),
      child.exited,
    ])
    runtime.signal.throwIfAborted()
    if (child.exitCode) throw new ScriptFailure(child.exitCode, event ?? args[0]!)
  } finally {
    runtime.signal.removeEventListener("abort", abort)
    await runtime.input?.detach()
    if (child.exitCode === null) killGroup(child, "SIGKILL")
    await child.exited
  }
}

export function orderProjects(workspace: Workspace, projects: Project[]): Project[] {
  const selected = new Set(projects)
  const visited = new Set<Project>()
  const active = new Set<Project>()
  const ordered: Project[] = []
  const visit = (project: Project): void => {
    if (visited.has(project)) return
    if (active.has(project))
      throw new Error(`Cyclic workspace scripts: ${project.manifest.name ?? project.id}`)
    active.add(project)
    const dependencies = {
      ...project.manifest.dependencies,
      ...project.manifest.devDependencies,
      ...project.manifest.optionalDependencies,
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      if (!spec.startsWith("workspace:")) continue
      const dependency = workspaceDependency(workspace, project, name, spec)
      if (selected.has(dependency)) visit(dependency)
    }
    active.delete(project)
    visited.add(project)
    ordered.push(project)
  }
  for (const project of projects) visit(project)
  return ordered
}
