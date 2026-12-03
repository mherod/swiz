import { lstatSync, realpathSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { localPackageFingerprint } from "./local-package.ts"
import type { Lockfile, PmOptions, Project, Workspace } from "./model.ts"
import type { RegistryConfig } from "./project.ts"
import { pmRuntime } from "./runtime.ts"
import { installationTree, packageTreeFingerprint, type TreeState } from "./tree-state.ts"

const stateName = ".swiz-pm-state.json"
// Increment when the installed layout or reuse contract changes.
const version = 2
const requestMetadata = new Set(["CODEX_TOOL_CALL_ID", "CODEX_NETWORK_PROXY_ATTRIBUTION"])

const fingerprints = z.record(z.string(), z.string())
const receiptSchema = z.object({
  version: z.literal(version),
  inputs: z.object({ common: z.string(), locals: fingerprints }),
  tree: z.object({ layout: z.string(), packages: fingerprints }),
})
type Receipt = z.infer<typeof receiptSchema>
export type InstallInputs = Receipt["inputs"]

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
}): Promise<InstallInputs> {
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
  }
  // Environment and registry credentials only contribute to this digest, never the receipt.
  return {
    common: new Bun.CryptoHasher("sha256").update(stableJson(inputs)).digest("hex"),
    locals,
  }
}

export class InstallState {
  private readonly path: string

  constructor(
    private readonly workspace: Workspace,
    private readonly inputs: InstallInputs,
    private readonly packages: Record<string, string> = {}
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
    if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) return undefined
    let value: unknown
    try {
      value = await Bun.file(this.path).json()
    } catch {
      return undefined
    }
    const parsed = receiptSchema.safeParse(value)
    if (!parsed.success) return undefined
    const receipt = parsed.data
    if (
      receipt.inputs.common !== this.inputs.common ||
      !isDeepStrictEqual(
        Object.keys(receipt.inputs.locals).sort(),
        Object.keys(this.inputs.locals).sort()
      )
    )
      return undefined
    return receipt
  }

  async reusable(): Promise<Receipt | undefined> {
    const receipt = await this.readReceipt()
    if (!receipt) return undefined
    const tree = await installationTree(this.workspace, this.packages)
    return tree && isDeepStrictEqual(tree, receipt.tree) ? receipt : undefined
  }

  changedLocals(receipt: Receipt): Set<string> {
    return new Set(
      Object.keys(this.inputs.locals).filter(
        (id) => this.inputs.locals[id] !== receipt.inputs.locals[id]
      )
    )
  }

  async assertLocalInputsUnchanged(): Promise<void> {
    for (const project of this.workspace.projects) {
      const expected = this.inputs.locals[project.id]
      if (expected !== undefined && (await localPackageFingerprint(project)) !== expected)
        throw new Error(`Local package changed during installation: ${project.dir}`)
    }
  }

  invalidate(): void {
    rmSync(this.path, { force: true })
  }

  private async refreshedTree(previous: Receipt, refreshed: Set<string>): Promise<TreeState> {
    const packages = { ...previous.tree.packages }
    for (const key of refreshed) packages[key] = await packageTreeFingerprint(this.packages[key]!)
    // Retain other digests: workspace scripts may mutate files, requiring validation next time.
    return { layout: previous.tree.layout, packages }
  }

  async record(previous?: Receipt, refreshed = new Set<string>()): Promise<void> {
    if (!this.hasModulesDirectory()) return
    const tree = previous
      ? await this.refreshedTree(previous, refreshed)
      : await installationTree(this.workspace, this.packages)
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
