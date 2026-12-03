import { satisfies, validRange } from "semver"
import { z } from "zod"
import { type Manifest, manifestSchema, parsePackageSpec, type Workspace } from "./model.ts"

const fields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
] as const
const extensionSchema = manifestSchema
  .pick({
    dependencies: true,
    optionalDependencies: true,
    peerDependencies: true,
    peerDependenciesMeta: true,
  })
  .strict()

export function readExtensions(value: unknown): Record<string, z.infer<typeof extensionSchema>> {
  const extensions = z.record(z.string(), extensionSchema).parse(value ?? {})
  for (const selector of Object.keys(extensions)) {
    const { range } = parsePackageSpec(selector)
    if (selector.includes("@", 1) && validRange(range) === null)
      throw new Error(`Invalid packageExtensions selector: ${selector}`)
  }
  return extensions
}

// pnpm's object-hash format with respectType:false and sorted object keys.
function hashInput(value: unknown): string {
  if (typeof value === "string") return `string:${value.length}:${value}`
  if (typeof value === "boolean") return `bool:${value}`
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid package extension checksum input")
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `object:${entries.length}:${entries
    .map(([key, entry]) => `${hashInput(key)}:${hashInput(entry)},`)
    .join("")}`
}

export class PackageExtensions {
  readonly values: ReturnType<typeof readExtensions>
  readonly checksum?: string

  constructor(value: unknown) {
    this.values = readExtensions(value)
    if (Object.keys(this.values).length)
      this.checksum = `sha256-${new Bun.CryptoHasher("sha256")
        .update(hashInput(this.values))
        .digest("base64")}`
  }

  static forWorkspace(workspace: Workspace): PackageExtensions {
    const root = workspace.projects.find((project) => project.id === ".")!
    return new PackageExtensions(
      workspace.config.packageExtensions ?? root.manifest.pnpm?.packageExtensions
    )
  }

  apply<T extends Manifest>(manifest: T): T {
    const result = structuredClone(manifest)
    for (const [selector, extension] of Object.entries(this.values)) {
      const { name, range } = parsePackageSpec(selector)
      if (manifest.name !== name) continue
      if (selector.includes("@", 1) && !satisfies(manifest.version ?? "0.0.0", range)) continue
      for (const field of fields)
        if (extension[field])
          Object.assign(result, { [field]: { ...extension[field], ...result[field] } })
    }
    return result
  }

  workspace(workspace: Workspace): Workspace {
    const projects = workspace.projects.map((project) => ({
      ...project,
      manifest: this.apply(project.manifest),
    }))
    return { ...workspace, projects, current: projects.find((p) => p.id === workspace.current.id)! }
  }
}
