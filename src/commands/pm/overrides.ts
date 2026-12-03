import { z } from "zod"
import { parsePackageSpec, validateName, type Workspace } from "./model.ts"

export function readOverrides(value: unknown): Record<string, string> {
  const overrides = z.record(z.string(), z.string()).parse(value ?? {})
  for (const [name, spec] of Object.entries(overrides)) {
    try {
      validateName(name)
    } catch {
      throw new Error(`Unsupported pnpm override selector: ${name}; use an exact package name`)
    }
    const range = spec.startsWith("npm:") ? parsePackageSpec(spec.slice(4)).range : spec
    if (!range.trim() || range === "-" || /[:/$]/.test(range))
      throw new Error(
        `Unsupported pnpm override: ${name}=${spec}; use a registry version or npm: alias`
      )
  }
  return overrides
}

export function workspaceOverrides(workspace: Workspace): Record<string, string> {
  const root = workspace.projects.find((project) => project.id === ".")!
  return readOverrides(workspace.config.overrides ?? root.manifest.pnpm?.overrides)
}
