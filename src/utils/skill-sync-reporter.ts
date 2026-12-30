import { readlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { gitBlobId } from "./skill-git-history.ts"
import type { SkillFileResolution, SkillResolutionContext } from "./skill-sync-resolution.ts"
import type { SkillSyncState } from "./skill-sync-state.ts"
import { collectSkillTreeEntries, type SkillTree, type SkillTreeEntryKind } from "./skill-tree.ts"

export type SkillSyncAction =
  "copied" | "updated" | "overwritten" | "unchanged" | "skipped" | "removed"
export type SkillSyncFormat = "prose" | "json" | "json-all"

// Schema 1. Changing either set of values requires a schema bump in docs/commands.md.
type FileAction = "update" | "keep" | "conflict" | "converted" | "add" | "remove" | "unchanged"
type FileReason =
  | "source-newer"
  | "target-newer"
  | "merged"
  | "diverged"
  | "equivalent"
  | "added"
  | "target-only"
  | "history-start"
  | "removed-in-target"

type ReportContext = Pick<
  SkillResolutionContext,
  "sourceDir" | "targetDir" | "sourceEntries" | "targetEntries"
>
type SyncResult =
  | { action: "copied"; converted: Map<string, string> }
  | { action: "overwritten"; files: SkillFileResolution[]; converted: Map<string, string> }
  | { action: "updated" | "unchanged" | "skipped"; files: SkillFileResolution[] }
  | { action: "removed" }

function fileReason(file: SkillFileResolution): FileReason {
  if (file.evidence === "removal") return "removed-in-target"
  if (file.evidence === "history-start") return "history-start"
  if (file.kind === "same") return "equivalent"
  // Project imports are prose-only.
  if (file.kind === "project-kept") throw new Error("Project holds have no sync JSON verdict.")
  return file.kind
}

function replacementAction(
  context: ReportContext,
  file: SkillFileResolution,
  converted: Map<string, string>
): FileAction {
  if (converted.has(file.path)) return "converted"
  if (file.kind === "same") return "unchanged"
  const source = context.sourceEntries.get(file.path)
  const target = context.targetEntries.get(file.path)
  if (!source || source === "directory") return "remove"
  if (!target || target === "directory") return "add"
  return "update"
}

function fileAction(
  context: ReportContext,
  file: SkillFileResolution,
  result: SyncResult
): FileAction {
  if (result.action === "removed") return "remove"
  if ("converted" in result) return replacementAction(context, file, result.converted)
  if (file.kind === "same" || file.kind === "equivalent") return "unchanged"
  if (file.kind === "diverged") return "conflict"
  // A conflict blocks every write in the skill, including otherwise clean additions.
  if (result.action === "skipped") return "keep"
  if (file.kind === "added") return "add"
  return file.write ? "update" : "keep"
}

/** Whole-skill copies and deletions have no two-sided resolution plan. */
function manifestFiles(entries: SkillTree, kind: "added" | "target-only"): SkillFileResolution[] {
  return [...entries.keys()]
    .filter((path) => entries.get(path) !== "directory")
    .sort()
    .map((path) => ({ path, kind }))
}

async function blobAt(dir: string, path: string, kind?: SkillTreeEntryKind) {
  if (!kind || kind === "directory") return null
  const absolute = join(dir, path)
  // Git stores the link text itself. Never open a link's destination to report its ID.
  const bytes =
    kind === "symlink" ? await readlink(absolute, "buffer") : await Bun.file(absolute).bytes()
  return gitBlobId(bytes)
}

async function readHashes(context: ReportContext, path: string) {
  const [sourceHash, targetHash] = await Promise.all([
    blobAt(context.sourceDir, path, context.sourceEntries.get(path)),
    blobAt(context.targetDir, path, context.targetEntries.get(path)),
  ])
  return { sourceHash, targetHash }
}

function filesForResult(context: ReportContext, result: SyncResult) {
  if ("files" in result) return result.files
  if (result.action === "copied") return manifestFiles(context.sourceEntries, "added")
  return manifestFiles(context.targetEntries, "target-only")
}

function fileDecision(context: ReportContext, file: SkillFileResolution, result: SyncResult) {
  return {
    path: file.path,
    action: fileAction(context, file, result),
    reason: fileReason(file),
    newer: file.kind === "source-newer" ? "source" : file.kind === "target-newer" ? "target" : null,
    base: result.action === "removed" ? "last sync" : (file.base ?? null),
    converted: "converted" in result ? result.converted.has(file.path) : Boolean(file.converted),
  }
}

function previousSync(state: SkillSyncState | undefined, targetDir: string, skill: string) {
  const time = state?.lastSyncAt[dirname(targetDir)]?.[skill]
  if (typeof time !== "string" || !Number.isFinite(Date.parse(time))) return null
  return new Date(time).toISOString()
}

export class SkillSyncReporter {
  constructor(
    private readonly write: (line: string) => void,
    private readonly format: SkillSyncFormat = "prose",
    private readonly state?: SkillSyncState,
    private readonly direction?: { from: string; to: string }
  ) {}

  forDirection(from: string, to: string): SkillSyncReporter {
    return new SkillSyncReporter(this.write, this.format, this.state, { from, to })
  }

  get json(): boolean {
    return this.format !== "prose"
  }

  get includeUnchanged(): boolean {
    return this.format === "json-all"
  }

  prose(message = ""): void {
    if (!this.json) this.write(message)
  }

  summary(counts: Record<SkillSyncAction, number>, failed: number, overwrite: boolean): void {
    if (this.json) {
      this.write(JSON.stringify({ schema: 1, summary: { ...counts, failed } }))
      return
    }
    const { copied, updated, overwritten, unchanged, skipped, removed } = counts
    this.prose(
      `\nSummary: ${copied} copied, ${updated} updated, ${overwritten} overwritten, ${unchanged} unchanged, ${skipped} skipped` +
        (removed > 0 ? `, ${removed} removed` : "") +
        (failed > 0 ? `, ${failed} failed` : "") +
        (!overwrite && skipped > 0
          ? " (use --overwrite to replace targets with unresolved conflicts)"
          : "")
    )
  }

  async prepareRemoval(targetDir: string): Promise<() => void> {
    if (!this.json) return () => {}
    const targetEntries = await collectSkillTreeEntries(targetDir, "all")
    return this.prepare(
      { sourceDir: "", sourceEntries: new Map(), targetDir, targetEntries },
      { action: "removed" }
    )
  }

  /** Capture one skill's inputs before a swap. Publish only after it succeeds or is previewed. */
  async prepare(context: ReportContext, result: SyncResult): Promise<() => void> {
    if (!this.json) return () => {}
    const skill = basename(context.targetDir)
    const lastSyncAt = previousSync(this.state, context.targetDir, skill)
    const lines: string[] = []
    for (const file of filesForResult(context, result)) {
      const decision = fileDecision(context, file, result)
      if (decision.action === "unchanged" && !this.includeUnchanged) continue
      const hashes = file.hashes ?? (await readHashes(context, file.path))
      lines.push(
        JSON.stringify({ schema: 1, skill, ...this.direction, ...decision, ...hashes, lastSyncAt })
      )
    }
    return (): void => {
      for (const line of lines) this.write(line)
    }
  }
}
