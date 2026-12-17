import { compactStopMessage, renderStopFinding } from "../stop-feedback.ts"
import { SANTA_VERSION_POLICY } from "../utils/santa-guidance.ts"
import { isHookDetailId } from "./dispatch-id.ts"
import { STOP_OUTPUT_LINES } from "./dispatch-wire.ts"

// Desktop wraps long paragraphs. Use a narrow pane as a conservative estimate, counting
// blank lines and double-width characters as well as literal line breaks.
const COLUMNS = 48
const BREAK = /\r\n?|\n|\u2028|\u2029/

export function feedbackFits(text: string, rows = STOP_OUTPUT_LINES): boolean {
  if (text.length > rows * COLUMNS) return false
  let remaining = rows
  for (const line of text.split(BREAK)) {
    // Desktop breaks at word boundaries before splitting oversized tokens.
    let column = 0
    remaining--
    for (const token of line.replaceAll("\t", "        ").match(/\s+|\S+/g) ?? []) {
      const width = Bun.stringWidth(token)
      if (column && column + width > COLUMNS) {
        remaining--
        column = 0
      }
      const wraps = Math.max(0, Math.ceil(width / COLUMNS) - 1)
      remaining -= wraps
      column += width - wraps * COLUMNS
    }
    if (remaining < 0) return false
  }
  return true
}

export interface ToolFinding {
  hook: string
  text: string
}

function priority({ hook, text }: ToolFinding): number {
  if (hook.includes("santa") || text.includes("/fix-santa")) return 0
  if (
    hook.includes("dependency-setup") ||
    text.startsWith("Dependency or Git LFS setup needs recovery:")
  )
    return 1
  if (hook.includes("git-context") || text.startsWith("On branch ")) return 3
  return 2
}

/** Keep the short form of a report useful even when it is the only finding that fits. */
function summarize({ hook, text }: ToolFinding): string {
  const lines = text.split(/[\r\n\u2028\u2029]+/)
  const checks = lines.findIndex(
    (line, i) =>
      line.startsWith("Use /fix-santa if available.") ||
      (line.startsWith("Use /fix-santa ") && lines[i + 1] === SANTA_VERSION_POLICY)
  )
  if (checks > 0) {
    const summary = compactStopMessage(
      lines[checks - 1]!,
      "Use /fix-santa. Leave the suspect file unexecuted. Verify its identity and policy decision."
    )
    return `${summary}\n${SANTA_VERSION_POLICY}`
  }
  const setup = lines.indexOf("Dependency or Git LFS setup needs recovery:")
  if (setup >= 0 && lines[setup + 1]) {
    const issue = lines[setup + 1]!
    if (issue.startsWith("The offline cache is incomplete.")) {
      return compactStopMessage(
        "Check the pinned manager's registry-specific metadata and reuse a compatible worktree first.",
        "Preserve lockfile and offline constraints. Only fetch from the chosen explicit registry when authorized."
      )
    }
    return compactStopMessage(issue)
  }
  const pr = lines[0]?.match(/^PR #(\d+) .*has changes requested by /)
  if (pr)
    return `PR #${pr[1]} has requested changes. Review them with \`gh pr view ${pr[1]} --comments\`.`
  return renderStopFinding(hook, text)
}

// Older daemons sent a complete setting reference after every Git command. Replace just
// that paragraph, keeping any separate warnings that happen to share the same reply.
function legacyGitSummary(paragraph: string): string {
  if (!paragraph.includes("\ntrunkMode: ") || !paragraph.includes("\npushGate: ")) return paragraph
  const status = paragraph.match(/^(On branch .+?\. \d+ uncommitted files?\.) /)
  if (!status) return paragraph
  const trunk = paragraph.includes("\ntrunkMode: enabled") ? " Trunk mode is active." : ""
  return status[1] + trunk
}

function detailCommand(id?: string): string {
  return isHookDetailId(id)
    ? `More details with \`swiz hooks --details ${id}\`.`
    : "See the Swiz hook log for details."
}

/** Summarize by originating hook before joining. A long source cannot crowd out later warnings. */
export function codexToolFeedback(findings: ToolFinding[], dispatchId?: string): string {
  const unique = new Map<string, ToolFinding>()
  for (const finding of findings) {
    const key = finding.text.trim()
    if (key && !unique.has(key)) unique.set(key, finding)
  }
  const ordered = [...unique.values()]
  // Avoid constructing an unbounded joined report just to see whether it fits.
  if (ordered.length <= STOP_OUTPUT_LINES && ordered.every(({ text }) => feedbackFits(text))) {
    const original = ordered.map(({ text }) => text).join("\n\n")
    if (feedbackFits(original)) return original
  }
  return summarizeFindings(ordered, dispatchId)
}

function summarizeFindings(ordered: ToolFinding[], dispatchId?: string): string {
  ordered.sort((a, b) => priority(a) - priority(b))
  const more = detailCommand(dispatchId)
  const selected: string[] = []
  for (const finding of ordered) {
    const summary = feedbackFits(finding.text, 4) ? finding.text : summarize(finding)
    if (feedbackFits([...selected, summary, more].join("\n"))) selected.push(summary)
    if (selected.length >= STOP_OUTPUT_LINES - 1) break
  }
  return [...new Set([...selected, more])].join("\n")
}

function boundedToolContext(text: string): string {
  if (feedbackFits(text)) return text
  const paragraphs = text.split(/\r?\n\r?\n/)
  if (paragraphs.some((part) => part.includes("\ntrunkMode: "))) {
    const cleaned = paragraphs
      .map(legacyGitSummary)
      .filter((part) => !/^(?:Last commit was [\dhms ]+ ago\.|Session phase: [^\n]+)$/.test(part))
    return codexToolFeedback(cleaned.map((part) => ({ hook: "postToolUse", text: part })))
  }
  return codexToolFeedback([{ hook: "postToolUse", text }])
}

interface FeedbackField {
  target: Record<string, any>
  field: string
  text: string
}

function collectFields(output: Record<string, any>): FeedbackField[] {
  const specific = output.hookSpecificOutput
  const fields: [Record<string, any>, string][] = [
    [output, output.continue === false ? "stopReason" : "reason"],
    [output, output.continue === false ? "reason" : "stopReason"],
    [specific ?? {}, "additionalContext"],
    [output, "systemMessage"],
  ]
  const entries: FeedbackField[] = []
  const seen = new Set<string>()
  for (const [target, field] of fields) {
    const raw = target[field]
    if (typeof raw !== "string") continue
    delete target[field]
    if (!raw.trim() || seen.has(raw)) continue
    seen.add(raw)
    const text = boundedToolContext(raw)
    if (!entries.some((entry) => entry.text === text)) entries.push({ target, field, text })
  }
  return entries
}

// Shorten the largest report first so a small independent warning survives.
function fitFields(entries: FeedbackField[]): void {
  const largest = [...entries].sort(
    (a, b) =>
      b.text.split(BREAK).length - a.text.split(BREAK).length || b.text.length - a.text.length
  )
  for (const entry of largest) {
    if (feedbackFits(entries.map((item) => item.text).join("\n\n"))) break
    const shorter = summarize({ hook: "postToolUse", text: entry.text })
    if (shorter.length <= entry.text.length) entry.text = shorter
  }
}

/** Share the budget across native fields. Keep decisions and their explanations first. */
export function projectPostToolMessages(output: Record<string, any>, error?: string): void {
  if (error) output.systemMessage = error
  const specific = output.hookSpecificOutput
  const entries = collectFields(output)
  fitFields(entries)
  const visible: string[] = []
  for (const { target, field, text } of entries) {
    if (visible.includes(text) || !feedbackFits([...visible, text].join("\n\n"))) continue
    target[field] = text
    visible.push(text)
  }
  if (specific && !specific.additionalContext) delete output.hookSpecificOutput
}
