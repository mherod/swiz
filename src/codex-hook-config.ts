import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { backup } from "./utils/file-utils.ts"
import { renderTomlValue, stripTomlRoot } from "./utils/toml.ts"

const objectSchema = z.record(z.string(), z.unknown())
const groupSchema = z.looseObject({
  hooks: z.array(z.looseObject({ type: z.string().min(1) })),
})
const eventsSchema = z.record(z.string(), z.array(groupSchema))
type HookEvents = z.infer<typeof eventsSchema>
type HookGroup = z.infer<typeof groupSchema>

interface RepairCounts {
  moved: number
  duplicates: number
}

export interface CodexHookSources {
  configPath: string
  hooksPath: string
  configText: string
  hooksText: string
  config: z.infer<typeof objectSchema>
  document: z.infer<typeof objectSchema>
  inline: HookEvents
  external: HookEvents
  state: z.infer<typeof objectSchema>
  conflict: boolean
}

async function readOptional(path: string): Promise<string> {
  return (await Bun.file(path).exists()) ? await Bun.file(path).text() : ""
}

function parseConfig(text: string, path: string, toml: boolean): z.infer<typeof objectSchema> {
  try {
    return objectSchema.parse(text ? (toml ? Bun.TOML.parse(text) : JSON.parse(text)) : {})
  } catch {
    throw new Error(`Invalid ${toml ? "TOML" : "JSON"} configuration: ${path}; no files changed`)
  }
}

/** Reads one configuration layer. Hook trust state is metadata, not a hook source. */
export async function inspectCodexHookSources(directory: string): Promise<CodexHookSources> {
  const configPath = join(directory, "config.toml")
  const hooksPath = join(directory, "hooks.json")
  const [configText, hooksText] = await Promise.all([
    readOptional(configPath),
    readOptional(hooksPath),
  ])
  const config = parseConfig(configText, configPath, true)
  const document = parseConfig(hooksText, hooksPath, false)
  try {
    const { state = {}, ...definitions } = objectSchema.parse(config.hooks ?? {})
    const inline = eventsSchema.parse(definitions)
    const external = eventsSchema.parse(document.hooks ?? {})
    return {
      configPath,
      hooksPath,
      configText,
      hooksText,
      config,
      document,
      inline,
      external,
      state: objectSchema.parse(state),
      conflict:
        Object.values(inline).some((groups) => groups.length > 0) &&
        Object.values(external).some((groups) => groups.length > 0),
    }
  } catch {
    throw new Error(
      `Invalid Codex hook definitions in ${configPath} or ${hooksPath}; no files changed`
    )
  }
}

/** Equal definitions with different disabled handlers are distinct registrations. */
function groupWithState(group: HookGroup, prefix: string, state: CodexHookSources["state"]) {
  const disabled = group.hooks.flatMap((_, index) => {
    const entry = objectSchema.safeParse(state[`${prefix}:${index}`])
    return entry.success && entry.data.enabled === false ? [index] : []
  })
  return { group, disabled }
}

function mergeHookGroups(source: CodexHookSources) {
  const state = { ...source.state }
  const merged = new Map(Object.entries(source.external))
  let moved = 0
  let duplicates = 0
  for (const [event, groups] of Object.entries(source.inline)) {
    const eventId = event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
    const destination = `${source.hooksPath}:${eventId}`
    const existing = (merged.get(event) ?? []).map((group, i) =>
      groupWithState(group, `${destination}:${i}`, state)
    )
    const incoming = groups.map((group, i) =>
      groupWithState(group, `${source.configPath}:${eventId}:${i}`, state)
    )

    // Earlier repairs appended copies. Only trim repeated trailing groups also
    // present in TOML, so no other JSON hook changes its index-based trust ID.
    while (existing.length > 1) {
      const last = existing.at(-1)!
      if (!incoming.some((entry) => isDeepStrictEqual(entry, last))) break
      if (!existing.slice(0, -1).some((entry) => isDeepStrictEqual(entry, last))) break
      duplicates += last.group.hooks.length
      existing.pop()
    }
    for (const entry of incoming) {
      if (existing.some((other) => isDeepStrictEqual(other, entry))) {
        duplicates += entry.group.hooks.length
        continue
      }
      for (const index of entry.disabled) {
        // Keep the disabled decision, never copy trust to a new source ID.
        state[`${destination}:${existing.length}:${index}`] = { enabled: false }
      }
      moved += entry.group.hooks.length
      existing.push(entry)
    }
    merged.set(
      event,
      existing.map(({ group }) => group)
    )
  }
  return { merged: Object.fromEntries(merged), state, moved, duplicates }
}

function withoutHookDefinitions(
  source: CodexHookSources,
  state: CodexHookSources["state"]
): string {
  const hasState =
    Object.keys(state).length > 0 || Object.hasOwn(objectSchema.parse(source.config.hooks), "state")
  const expected = { ...source.config }
  delete expected.hooks
  if (hasState) expected.hooks = { state }
  // Keep separate [hooks.state] tables, including comments and formatting, when possible.
  const stripped = stripTomlRoot(source.configText, "hooks", { preserveHookState: true })
  if (isDeepStrictEqual(Bun.TOML.parse(stripped), expected)) return `${stripped.trimEnd()}\n`

  // Inline state or newly moved disabled handlers require a fresh state assignment.
  const kept = stripTomlRoot(source.configText, "hooks")
  const configText = `${kept.trimEnd()}\n\n[hooks]\nstate = ${renderTomlValue(state)}\n`
  if (!isDeepStrictEqual(Bun.TOML.parse(configText), expected)) {
    throw new Error("Cannot safely preserve unrelated Codex TOML settings; no files changed")
  }
  return configText
}

export function planCodexHookRepair(
  source: CodexHookSources
): (RepairCounts & { configText: string; hooksText: string }) | null {
  if (!source.conflict) return null
  const { merged, state, moved, duplicates } = mergeHookGroups(source)
  const configText = withoutHookDefinitions(source, state)
  const hooksText = isDeepStrictEqual(merged, source.external)
    ? source.hooksText
    : `${JSON.stringify({ ...source.document, hooks: merged }, null, 2)}\n`
  return { configText, hooksText, moved, duplicates }
}

async function assertUnchanged(source: CodexHookSources): Promise<void> {
  const [config, hooks] = await Promise.all([
    readOptional(source.configPath),
    readOptional(source.hooksPath),
  ])
  if (config !== source.configText || hooks !== source.hooksText) {
    throw new Error("Codex configuration changed during repair; retry with the current files")
  }
}

export async function repairCodexHookSources(
  directory: string,
  options: { dryRun?: boolean; write?: (path: string, content: string) => Promise<number> } = {}
): Promise<RepairCounts & { changed: boolean; paths: string[] }> {
  const source = await inspectCodexHookSources(directory)
  const plan = planCodexHookRepair(source)
  if (!plan) return { changed: false, moved: 0, duplicates: 0, paths: [] }
  const paths = [source.hooksPath, source.configPath]
  const result = { changed: true, moved: plan.moved, duplicates: plan.duplicates, paths }
  if (options.dryRun) return result
  await assertUnchanged(source)
  // Back up both originals before changing either configuration file.
  for (const path of paths) await backup(path)
  await assertUnchanged(source)
  const write = options.write ?? ((path: string, content: string) => Bun.write(path, content))
  const updateJson = plan.hooksText !== source.hooksText
  if (updateJson) await write(source.hooksPath, plan.hooksText)
  try {
    // Verify the destination before removing the only other copy of each handler.
    await assertUnchanged({ ...source, hooksText: plan.hooksText })
    await write(source.configPath, plan.configText)
  } catch (error) {
    if (updateJson && (await readOptional(source.hooksPath)) === plan.hooksText)
      await write(source.hooksPath, source.hooksText)
    throw error
  }
  await assertUnchanged({ ...source, ...plan })
  return result
}
