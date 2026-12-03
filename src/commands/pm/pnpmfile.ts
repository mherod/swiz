import { join } from "node:path"
import { z } from "zod"
import { type Manifest, manifestSchema, type Workspace } from "./model.ts"
import { pmRuntime } from "./runtime.ts"
import { killGroup } from "./scripts.ts"

const replySchema = z.object({
  id: z.number().int(),
  result: z.unknown().optional(),
  error: z.string().optional(),
})
const capabilitiesSchema = z.object({ hasHooks: z.boolean(), readPackage: z.boolean() })

async function findPnpmfile(root: string): Promise<string | undefined> {
  for (const name of [".pnpmfile.mjs", ".pnpmfile.cjs"]) {
    const path = join(root, name)
    if (await Bun.file(path).exists()) return path
  }
  return undefined
}

/** One daemon-owned process per install: hook imports and globals never leak across requests. */
export class Pnpmfile {
  checksum?: string
  private hasReadPackage = false
  private nextId = 1
  private readonly runtime = pmRuntime()
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >()
  private readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">
  private readonly output: Promise<void>
  private readonly abort = () => killGroup(this.child, "SIGKILL")
  private readonly ready = new Promise<unknown>((resolve, reject) => {
    this.pending.set(0, { resolve, reject })
  })

  private constructor(
    readonly path: string,
    private readonly source: string,
    root: string
  ) {
    this.child = Bun.spawn([process.execPath, join(import.meta.dir, "pnpmfile-worker.ts"), path], {
      cwd: root,
      env: this.runtime.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      ipc: (message) => this.receive(message),
    })
    this.output = Promise.all([
      this.relay(this.child.stdout, this.runtime.stdout),
      this.relay(this.child.stderr, this.runtime.stderr),
    ]).then(() => {})
    void this.child.exited.then((code) => this.fail(new Error(`pnpmfile process exited (${code})`)))
    this.runtime.signal.addEventListener("abort", this.abort, { once: true })
    if (this.runtime.signal.aborted) this.abort()
  }

  static async load(root: string): Promise<Pnpmfile | undefined> {
    pmRuntime().signal.throwIfAborted()
    const path = await findPnpmfile(root)
    if (!path) return
    const source = await Bun.file(path).text()
    const hook = new Pnpmfile(path, source, root)
    try {
      const capabilities = capabilitiesSchema.parse(await hook.ready)
      hook.hasReadPackage = capabilities.readPackage
      if (capabilities.hasHooks)
        hook.checksum = `sha256-${new Bun.CryptoHasher("sha256").update(source.replaceAll("\r\n", "\n")).digest("base64")}`
      return hook
    } catch (error) {
      await hook.close()
      throw error
    }
  }

  private receive(message: unknown): void {
    const parsed = replySchema.safeParse(message)
    if (!parsed.success) {
      this.fail(new Error("Invalid response from pnpmfile process"))
      this.abort()
      return
    }
    const { id, result, error } = parsed.data
    const pending = this.pending.get(id)
    if (!pending) {
      this.fail(new Error("Unexpected response from pnpmfile process"))
      this.abort()
      return
    }
    this.pending.delete(id)
    if (error !== undefined) pending.reject(new Error(error))
    else pending.resolve(result)
  }

  private fail(error: unknown): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  private async relay(
    stream: ReadableStream<Uint8Array>,
    write: (data: Uint8Array) => Promise<void>
  ): Promise<void> {
    try {
      for await (const chunk of stream) await write(chunk)
    } catch (error) {
      this.fail(error)
      this.abort()
    }
  }

  async readPackage(manifest: Manifest): Promise<Manifest> {
    this.runtime.signal.throwIfAborted()
    if (!this.hasReadPackage) return manifest
    if (this.child.exitCode !== null) throw new Error("pnpmfile process is no longer running")
    const id = this.nextId++
    const result = await new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.child.send({ id, manifest })
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
    const transformed = manifestSchema.parse(result)
    if (transformed.name !== manifest.name || transformed.version !== manifest.version)
      throw new Error("pnpmfile readPackage must preserve package name and version")
    return transformed
  }

  async workspace(workspace: Workspace): Promise<Workspace> {
    const projects = []
    for (const project of workspace.projects)
      projects.push({ ...project, manifest: await this.readPackage(project.manifest) })
    return { ...workspace, projects, current: projects.find((p) => p.id === workspace.current.id)! }
  }

  async close(): Promise<void> {
    this.runtime.signal.removeEventListener("abort", this.abort)
    // A hook may exit while one of its children still holds the output pipes.
    this.abort()
    await this.child.exited
    await this.output
  }

  static async assertUnchanged(root: string, hook?: Pnpmfile): Promise<void> {
    const path = await findPnpmfile(root)
    if (path !== hook?.path || (path && (await Bun.file(path).text()) !== hook!.source))
      throw new Error("pnpmfile changed during installation; retry with a stable hook file")
  }
}
