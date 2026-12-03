import { valid } from "semver"
import { z } from "zod"
import { type Manifest, parsePackageSpec, type Workspace } from "./model.ts"

export function readBuildPolicy(value: unknown): Record<string, boolean> {
  const policy = z.record(z.string(), z.boolean()).parse(value ?? {})
  for (const selector of Object.keys(policy)) {
    const { range } = parsePackageSpec(selector)
    if (selector.includes("@", 1) && range.split("||").some((version) => !valid(version.trim())))
      throw new Error(`Unsupported allowBuilds selector: ${selector}; use a name or exact versions`)
  }
  return policy
}

export function buildAllowed(workspace: Workspace): (manifest: Manifest) => boolean {
  const root = workspace.projects.find((project) => project.id === ".")!
  const configured = workspace.config.allowBuilds ?? root.manifest.pnpm?.allowBuilds
  const policy = readBuildPolicy(configured)
  const legacy = z
    .array(z.string())
    .parse(
      workspace.config.onlyBuiltDependencies ?? root.manifest.pnpm?.onlyBuiltDependencies ?? []
    )
  return (manifest) => {
    if (configured === undefined) return legacy.includes(manifest.name ?? "")
    const matching = Object.entries(policy).filter(([selector]) => {
      const { name, range } = parsePackageSpec(selector)
      return (
        name === manifest.name &&
        (!selector.includes("@", 1) || range.split("||").some((v) => v.trim() === manifest.version))
      )
    })
    return matching.some(([, allowed]) => allowed) && matching.every(([, allowed]) => allowed)
  }
}
