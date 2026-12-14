import { AsyncLocalStorage } from "node:async_hooks"
import { relative, resolve } from "node:path"
import type { SessionTask } from "./tasks/task-recovery.ts"

/** A per-dispatch index of exact targets, never raw prompt or task text. */
export interface StopFocus {
  cwd: string
  targets: ReadonlyMap<string, number>
}

export const stopFocus = new AsyncLocalStorage<StopFocus>()

function fileTarget(cwd: string, path: string): string {
  const local = relative(cwd, resolve(cwd, path))
  return !local || local === ".." || local.startsWith("../") ? "" : `file:${local}`
}

const FILE =
  /(?:^|[\s"'‘“(«\x60])((?:[\w@./+[\]-]+\/)?[\w@.+[\]-]+\.[a-zA-Z][\w-]*)(?=$|[\s"'\x60():,;!?»]|\.(?:\s|$))/g
const REFERENCE =
  /\btask\s+#?((?:[\w-]+-)?\d+)\b|(?:(?:^|[\s(\x60])#|\b(?:issue|pr|gh (?:pr|issue) view|work-on-issue|refine-issue)\s+#?)(\d+)(?![\w-])|\b(?:gh run view|(?:CI )?run)\s+#?(\d+)\b|\b(?:bun|npm|pnpm|yarn) run ([\w:-]+)/gi
// A timestamp in a build banner is not a source location.
const SOURCE = /(?<!\d):\d+:\d+\b|\(\d+,\d+\):/

function* targets(text: string, cwd: string): Generator<string> {
  for (const match of text.matchAll(FILE)) yield fileTarget(cwd, match[1]!)
  for (const [, task, github, run, script] of text.matchAll(REFERENCE)) {
    if (task) yield `task:${task}`
    else if (github) yield `github:${github}`
    else if (run) yield `run:${run}`
    else yield `script:${script}`
  }
}

// Each source counts once. A direct request outranks both other signals together.
const EDIT = 1
const ACTIVE_TASK = 2
const REQUEST = 4

export function buildStopFocus(input: {
  cwd: string
  request?: string
  tasks?: readonly SessionTask[]
  writtenFiles?: readonly string[]
}): StopFocus {
  const { cwd } = input
  const index = new Map<string, number>()
  const mark = (key: string, source: number) => {
    if (key) index.set(key, (index.get(key) ?? 0) | source)
  }
  for (const path of input.writtenFiles ?? []) mark(fileTarget(cwd, path), EDIT)
  for (const task of input.tasks ?? []) {
    if (task.status !== "in_progress") continue
    mark(`task:${task.id}`, ACTIVE_TASK)
    for (const key of targets(task.subject, cwd)) mark(key, ACTIVE_TASK)
  }
  for (const key of targets(input.request ?? "", cwd)) mark(key, REQUEST)
  return { cwd, targets: index }
}

/** Diagnostic text can mention unrelated imports or other tickets. Only its
 * location and check name identify the repair. Never count repeated mentions. */
export function stopRelevance(text: string, focus = stopFocus.getStore()): number {
  if (!focus?.targets.size) return 0
  const location = text.search(SOURCE)
  const subject = location < 0 ? text : text.slice(0, location)
  let score = 0
  for (const key of targets(subject, focus.cwd)) score |= focus.targets.get(key) ?? 0
  return score
}

/** Only a severity label adjacent to a location counts. A compiler error
 * referring to a variable called "warning" remains an error. */
export function isWarningDiagnostic(text: string): boolean {
  const location = SOURCE.exec(text)
  if (!location) return false
  const label = text.slice(location.index + location[0].length)
  return /^:?\s*\[?(?:warn(?:ing)?|info|note)\b/i.test(label)
}

/** Prefer the actual failure over a warning, then compare targets. Preserve
 * the compiler's order among equally actionable diagnostics. */
export function bestStopDiagnostic(lines: string[]): string | undefined {
  let best: string | undefined
  let relevance = -1
  let warning = true
  for (const line of lines) {
    if (!SOURCE.test(line)) continue
    const isWarning = isWarningDiagnostic(line)
    if (isWarning && !warning) continue
    const score = stopRelevance(line)
    if (isWarning === warning && score <= relevance) continue
    best = line
    relevance = score
    warning = isWarning
  }
  return best
}

export function stopSpecificity(message: string): number {
  if (SOURCE.test(message)) return 2
  return message.match(FILE) || /#\d+|\x60[^\x60]+\x60/.test(message) ? 1 : 0
}
