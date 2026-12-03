import { lstatSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { localPackageFingerprint } from "./local-package.ts"
import type { Lockfile, PmOptions, Project, Workspace } from "./model.ts"
import type { RegistryConfig } from "./project.ts"
import { pmRuntime } from "./runtime.ts"

const stateName = ".swiz-pm-state.json"
// Increment when the installed layout or reuse contract changes.
const version = 1
const requestMetadata = new Set(["CODEX_TOOL_CALL_ID", "CODEX_NETWORK_PROXY_ATTRIBUTION"])

interface Receipt {
  version: number
  inputs: string
  tree: string
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry
    return Object.fromEntries(
      Object.keys(entry)
        .sort()
        .map((key) => [key, entry[key]])
    )
  })
}

function executableIdentity(path: string | null): unknown {
  if (!path) return null
  const target = realpathSync(path)
  const stat = lstatSync(target, { bigint: true })
  return [target, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)
}

export async function installInputFingerprint(context: {
  workspace: Workspace
  lock: Lockfile
  config: RegistryConfig
  options: PmOptions
  locals: Iterable<Project>
}): Promise<string> {
  const { workspace, lock, config, options } = context
  const env = pmRuntime().env
  const locals: Record<string, string> = {}
  for (const project of new Set(context.locals))
    locals[project.id] = await localPackageFingerprint(project)
  const inputs = {
    version,
    root: workspace.root,
    cwd: pmRuntime().cwd,
    lock,
    projects: workspace.projects.map(({ id, manifest }) => ({ id, manifest })),
    workspace: workspace.config,
    registry: config,
    production: options.production,
    optional: options.optional,
    ignoreScripts: options.ignoreScripts,
    // Keep tracing/security attribution forwarded unchanged; it identifies the request,
    // not the dependency build, and changes on every terminal invocation.
    environment: Object.fromEntries(
      Object.entries(env).filter(([key]) => !requestMetadata.has(key))
    ),
    runtime: [process.platform, process.arch, process.versions, Bun.version],
    executables: [
      executableIdentity(process.execPath),
      ...["node", "bun"].map((name) =>
        executableIdentity(Bun.which(name, { PATH: env.PATH, cwd: workspace.root }))
      ),
    ],
    locals,
  }
  // Environment and registry credentials only contribute to this digest, never the receipt.
  return new Bun.CryptoHasher("sha256").update(stableJson(inputs)).digest("hex")
}

async function hashDirectory(path: string, hash: Bun.CryptoHasher, root = false): Promise<void> {
  pmRuntime().signal.throwIfAborted()
  const entries = (await readdir(path)).sort()
  for (const name of entries) {
    if (root && name === stateName) continue
    const target = join(path, name)
    const stat = lstatSync(target, { bigint: true })
    hash.update(JSON.stringify([name, String(stat.dev), String(stat.ino), String(stat.mode)]))
    if (stat.isDirectory()) await hashDirectory(target, hash)
    else if (stat.isFile())
      hash.update(JSON.stringify([stat.size, stat.mtimeNs, stat.ctimeNs].map(String)))
    else if (stat.isSymbolicLink()) hash.update(JSON.stringify(readlinkSync(target)))
    else throw new Error(`Cannot reuse installation containing a special file: ${target}`)
  }
  hash.update("end-directory")
}

/** Metadata detects edits without rereading gigabytes; symlinks are never traversed. */
async function treeFingerprint(workspace: Workspace): Promise<string | undefined> {
  const hash = new Bun.CryptoHasher("sha256")
  try {
    for (const project of workspace.projects) {
      const path = join(project.dir, "node_modules")
      const stat = lstatSync(path, { bigint: true })
      if (!stat.isDirectory()) return undefined
      hash.update(
        JSON.stringify([project.id, String(stat.dev), String(stat.ino), String(stat.mode)])
      )
      await hashDirectory(path, hash, project.id === ".")
    }
    return hash.digest("hex")
  } catch {
    pmRuntime().signal.throwIfAborted()
    return undefined
  }
}

export class InstallState {
  private readonly path: string

  constructor(
    private readonly workspace: Workspace,
    private readonly inputs: string
  ) {
    this.path = join(workspace.root, "node_modules", stateName)
  }

  private hasModulesDirectory(): boolean {
    return (
      lstatSync(join(this.workspace.root, "node_modules"), {
        throwIfNoEntry: false,
      })?.isDirectory() === true
    )
  }

  private async readReceipt(): Promise<Receipt | undefined> {
    if (!this.hasModulesDirectory()) return undefined
    const stat = lstatSync(this.path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 4096) return undefined
    let receipt: Receipt
    try {
      receipt = await Bun.file(this.path).json()
    } catch {
      return undefined
    }
    if (receipt?.version !== version || receipt.inputs !== this.inputs) return undefined
    return receipt
  }

  async reusable(): Promise<Receipt | undefined> {
    const receipt = await this.readReceipt()
    if (!receipt) return undefined
    const tree = await treeFingerprint(this.workspace)
    return tree && tree === receipt.tree ? receipt : undefined
  }

  invalidate(): void {
    rmSync(this.path, { force: true })
  }

  async record(previous?: Receipt): Promise<void> {
    if (!this.hasModulesDirectory()) return
    const tree = previous?.tree ?? (await treeFingerprint(this.workspace))
    if (!tree) return
    const temporary = `${this.path}.${crypto.randomUUID()}.tmp`
    try {
      await Bun.write(temporary, JSON.stringify({ version, inputs: this.inputs, tree }))
      pmRuntime().signal.throwIfAborted()
      renameSync(temporary, this.path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
}
