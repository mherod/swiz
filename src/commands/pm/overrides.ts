import { intersects, satisfies, validRange } from "semver"
import { z } from "zod"
import {
  type DependencyGroup,
  dependencyGroups,
  type Manifest,
  parsePackageSpec,
  validateName,
  type Workspace,
} from "./model.ts"

interface PackageSelector {
  name: string
  range?: string
}

interface Override {
  parent?: PackageSelector
  target: PackageSelector
  spec: string
}

function packageSelector(input: string): PackageSelector {
  const separator = input.indexOf("@", 1)
  const name = separator < 0 ? input : input.slice(0, separator)
  validateName(name)
  if (separator < 0) return { name }
  const range = input.slice(separator + 1)
  if (!range || /[:/$]/.test(range)) throw new Error("Unsupported override range")
  return { name, range }
}

function parseOverride(selector: string, spec: string): Override {
  try {
    // A comparator's > is not a parent separator (pnpm's selector grammar).
    const separators = [...selector.matchAll(/[^ |@]>/g)].map((match) => match.index + 1)
    if (separators.length > 1) throw new Error("Multiple parents")
    const separator = separators[0]
    return separator === undefined
      ? { target: packageSelector(selector.trim()), spec }
      : {
          parent: packageSelector(selector.slice(0, separator).trim()),
          target: packageSelector(selector.slice(separator + 1).trim()),
          spec,
        }
  } catch {
    throw new Error(
      `Unsupported pnpm override selector: ${selector}; use name[@range] or parent[@range]>name[@range]`
    )
  }
}

export function readOverrides(value: unknown): Record<string, string> {
  const overrides = z.record(z.string(), z.string()).parse(value ?? {})
  for (const [selector, spec] of Object.entries(overrides)) {
    parseOverride(selector, spec)
    if (spec === "-") continue
    const range = spec.startsWith("npm:") ? parsePackageSpec(spec.slice(4)).range : spec
    if (!range.trim() || /[:/$]/.test(range))
      throw new Error(
        `Unsupported pnpm override: ${selector}=${spec}; use a registry version, npm: alias, or -`
      )
  }
  return Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key.trim(), value]))
}

export function workspaceOverrides(workspace: Workspace): Record<string, string> {
  const root = workspace.projects.find((project) => project.id === ".")!
  return readOverrides(workspace.config.overrides ?? root.manifest.pnpm?.overrides)
}

function rangesIntersect(selector: string | undefined, declared: string): boolean {
  if (!selector || selector === declared) return true
  return (
    validRange(selector) !== null && validRange(declared) !== null && intersects(selector, declared)
  )
}

function compareOverrides(left: Override, right: Override): number {
  const leftMatchesRight = rangesIntersect(left.target.range, right.target.range ?? "")
  const rightMatchesLeft = rangesIntersect(right.target.range, left.target.range ?? "")
  // Preserve declaration order for equally matching selectors, as pnpm 12 does.
  return leftMatchesRight === rightMatchesLeft ? 0 : rightMatchesLeft ? -1 : 1
}

function rewriteDependency(
  manifest: Manifest,
  group: DependencyGroup | "peerDependencies",
  name: string,
  spec: string
): void {
  if (spec === "-") {
    delete manifest[group]![name]
    if (group === "peerDependencies") delete manifest.peerDependenciesMeta?.[name]
  } else if (group === "peerDependencies" && validRange(spec) === null) {
    // pnpm 12 keeps the peer declaration and supplies non-range replacements
    // as ordinary dependencies. A readPackage hook may remove the peer first.
    manifest.dependencies ??= {}
    manifest.dependencies[name] = spec
  } else manifest[group]![name] = spec
}

export class Overrides {
  private readonly entries: Override[]

  constructor(readonly values: Record<string, string>) {
    this.entries = Object.entries(readOverrides(values)).map(([selector, spec]) =>
      parseOverride(selector, spec)
    )
  }

  apply<T extends Manifest>(manifest: T): T {
    if (!this.entries.length) return manifest
    const result = structuredClone(manifest)
    const parents = this.entries.filter(
      ({ parent }) =>
        parent &&
        parent.name === manifest.name &&
        (!parent.range || (!!manifest.version && satisfies(manifest.version, parent.range)))
    )
    const generic = this.entries.filter(({ parent }) => !parent)
    for (const group of [...dependencyGroups, "peerDependencies"] as const) {
      const dependencies = result[group]
      for (const [name, declared] of Object.entries(dependencies ?? {})) {
        const choose = (entries: Override[]) =>
          entries
            .filter(({ target }) => target.name === name && rangesIntersect(target.range, declared))
            .sort(compareOverrides)[0]
        const override = choose(parents) ?? choose(generic)
        if (override) rewriteDependency(result, group, name, override.spec)
      }
    }
    return result
  }
}
