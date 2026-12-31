import { bestStopDiagnostic } from "./stop-urgency.ts"

/** Agent-facing Stop output. Keep the complete finding in execution diagnostics. */
export const STOP_MESSAGE_LIMIT = 300
const NEXT_LIMIT = 170

export function fitsStopMessage(text: string): boolean {
  return text.length <= STOP_MESSAGE_LIMIT && text.split(/\r\n?|\n|\u2028|\u2029/).length <= 2
}

/** Optional humanising may reword the cause but must not replace the selected action. */
export function validateStopRewrite(original: string, candidate: string): string {
  const text = candidate.trim()
  if (!text || !fitsStopMessage(text)) return original
  const action = original.split("\n")[1]
  // With no separate cause line the whole message may be an instruction.
  if (!action) return text.endsWith(original) ? text : original
  if (text.split(/\r\n?|\n|\u2028|\u2029/)[1] !== action) return original
  const identifiers = original.match(/(?:#|\b)\d[\w.-]*|\/[\w-]+|\S+:\d+:\d+/g) ?? []
  return identifiers.every((id) => text.includes(id)) ? text : original
}

function firstLine(text: string): string {
  return (
    text
      .trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim() ?? ""
  )
}

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const prefix = text.slice(0, limit - 1)
  const boundary = prefix.lastIndexOf(" ")
  const end = boundary > limit / 2 ? boundary : prefix.length
  return `${prefix
    .slice(0, end)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd()}…`
}

/** Reserve space for an intact instruction. Never offer a sliced command as the next step. */
export function compactStopMessage(cause: string, instruction = "", fallback = ""): string {
  const summary = firstLine(cause)
  const next = [instruction, fallback]
    .map((text) => text.trim())
    .find(
      (text) => text && text.length <= NEXT_LIMIT && text === firstLine(text) && text !== summary
    )
  if (!next)
    return excerpt(summary || "Review the blocking finding in the hook log.", STOP_MESSAGE_LIMIT)
  if (!summary) return next
  return `${excerpt(summary, STOP_MESSAGE_LIMIT - next.length - 1)}\n${next}`
}

/** A shortened cause must still say what is wrong. */
const MIN_CAUSE = 90

/** Add a short note after the instruction. The finding matters more, so the note gives way first. */
export function withStopNote(message: string, note: string): string {
  const [cause = "", action] = message.split("\n")
  // A lone line may be an instruction, which must never be shortened.
  if (!action) {
    const text = `${cause} ${note}`
    return fitsStopMessage(text) ? text : message
  }
  const next = `${action} ${note}`
  const room = STOP_MESSAGE_LIMIT - next.length - 1
  if (room < Math.min(cause.length, MIN_CAUSE)) return message
  return `${excerpt(cause, room)}\n${next}`
}

const STEP = /^(?:[-•]|\d+\.|[a-z]\.)\s+/
const REMEDY =
  /^(?:run|use|fix|inspect|resolve|review|wait|check|finish|complete|update|remove|retry|ask|confirm|address|do not|never)\b/i

/** Select a complete step from older checks, without copying a whole numbered plan. */
function firstStep(lines: string[]): string {
  const numbered = lines.find((line) => /^1\.\s/.test(line) && !line.endsWith(":"))
  const directive = lines.find((line) => REMEDY.test(line) && !line.endsWith(":"))
  return (numbered ?? directive ?? "").replace(STEP, "")
}

interface FindingLines {
  cause: string
  detail: string
  lines: string[]
}

const ACTION_REQUIRED_FOOTER =
  "You must act on this now. Do not try to stop again without completing the required action."
const STOP_SHIP_CHECKLIST_PREAMBLE =
  "You cannot stop until everything below is resolved. Follow the single action plan in order."

/** Remove the trailing action mandate when a hook's reason is reused in another context. */
export function stripActionRequiredFooter(text: string): string {
  let report = text.trimEnd()
  while (report.endsWith(ACTION_REQUIRED_FOOTER)) {
    report = report.slice(0, -ACTION_REQUIRED_FOOTER.length).trimEnd()
  }
  return report
}

function findingLines(hook: string, text: string): FindingLines {
  let report = stripActionRequiredFooter(Bun.stripANSI(text).trimStart())
  if (report.startsWith(STOP_SHIP_CHECKLIST_PREAMBLE)) {
    report = report.slice(STOP_SHIP_CHECKLIST_PREAMBLE.length)
  }
  const lines = report
    .split(/[\r\n\u2028\u2029]+/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (hook === "stop-ship-checklist" && lines[0]?.startsWith("### ")) lines.shift()
  const cause = lines[0] || `Review the ${hook} finding in the hook log.`
  return { cause, detail: lines[1]?.replace(STEP, "") ?? "", lines }
}

function reviewMessage({ cause, detail }: FindingLines): string | null {
  const headline = cause.includes("PR #") ? cause : detail
  const number = headline.match(/#(\d+)/)?.[1]
  if (!number) return null
  const conflict = /resolve merge conflicts/i.test(headline)
  const state = conflict
    ? "has merge conflicts"
    : /changes requested/i.test(headline)
      ? "has requested changes"
      : "needs review"
  return compactStopMessage(
    `PR #${number} ${state}.`,
    conflict
      ? "Inspect the conflicting branch before resolving it."
      : `Review the pull request with \`gh pr view ${number} --comments\`.`
  )
}

function humanMessage({ cause, detail, lines }: FindingLines): string {
  // A message that already fits is final. Dispatch renders it again before delivery.
  const short = [cause, detail].filter(Boolean).join("\n")
  if (lines.length <= 2 && fitsStopMessage(short)) return short
  const requirement = lines
    .slice(1)
    .find((line) => /\b(human|approval|reviewer|permission)\b/i.test(line))
  return compactStopMessage(cause, requirement ?? detail, "Ask for human input before proceeding.")
}

function taskMessage({ cause, detail, lines }: FindingLines): string | null {
  if (cause.includes("parked under a deferral label")) {
    const prompt = "Do the work now:"
    const next = lines
      .find((line) => line.startsWith(prompt))
      ?.slice(prompt.length)
      .trim()
    const taskName = next || lines.find((line) => line.startsWith("• "))?.slice(2)
    if (taskName) return compactStopMessage(`Deferred task — ${taskName}`, "Resume this task now.")
  }
  const task = detail.match(/^(.*) \(task #(.+)\)$/)
  if (!task) return null
  return compactStopMessage(
    `Task #${task[2]} is incomplete — ${task[1]}`,
    "Finish the work and record completion evidence in the task."
  )
}

function diffMessage({ cause, lines }: FindingLines): string {
  const target = lines.find((line) => line.startsWith("Affected files:"))?.split(", ")[0]
  const command = lines.find((line) => line.startsWith("git diff "))
  return compactStopMessage(
    [cause, target].filter(Boolean).join(" "),
    command ? `Review the changes with \`${command}\`.` : "Review the committed changes."
  )
}

function branchMessage({ cause, detail }: FindingLines): string | null {
  if (cause.startsWith("A peer session holds")) {
    return compactStopMessage(cause, "Leave the checkout untouched until the peer commits.")
  }
  if (detail.startsWith("No pull request is open")) {
    return compactStopMessage(
      detail.replace(/\. Do one of.*$/, "."),
      "Open a PR for outstanding work, or return to the default branch if it is already integrated."
    )
  }
  return null
}

function lintMessage({ lines }: FindingLines): string {
  const timeout = lines.find((line) => line.startsWith("TIMEOUT: lint-staged"))
  if (timeout) return compactStopMessage(timeout, "Investigate the timeout and rerun lint-staged.")
  const diagnostic = bestStopDiagnostic(lines) ?? lines.find((line) => /\berror\b/i.test(line))
  return compactStopMessage(
    diagnostic ? `Lint-staged failed — ${diagnostic}` : "Lint-staged failed.",
    "Fix the lint error and rerun lint-staged."
  )
}

/** These checks still emit a diagnostic report, not structured action data. */
const reports = new Map<string, (finding: FindingLines) => string | null>([
  [
    "stop-gdpr-data-models",
    ({ detail }) =>
      detail
        ? compactStopMessage(
            `User data model changed in ${detail}.`,
            "Review the privacy impact of this change."
          )
        : null,
  ],
  ["stop-non-default-branch", branchMessage],
  ["stop-lint-staged", lintMessage],
  ["stop-pr-feedback", reviewMessage],
  ["stop-pr-changes-requested", reviewMessage],
  [
    "stop-pr-description",
    ({ cause }) =>
      compactStopMessage(
        cause,
        "Update the PR description with the scope and verification results."
      ),
  ],
  ["stop-incomplete-tasks", taskMessage],
  ["stop-workflow-permissions", diffMessage],
  ["stop-suppression-patterns", diffMessage],
  [
    "stop-secret-scanner",
    () =>
      compactStopMessage(
        "Potential secrets detected in recent commits.",
        "Review recent commits and remove any exposed secrets before publishing."
      ),
  ],
  [
    "stop-unowned-changes",
    ({ detail }) =>
      detail
        ? compactStopMessage(
            `No session owns the change to ${detail}.`,
            "Inspect the diff. Use FileOwnership to claim your own work or disown it. Leave unclaimed files untouched."
          )
        : null,
  ],
  [
    "stop-memory-size",
    ({ detail }) =>
      detail ? compactStopMessage(detail, "Compact this file below its configured limits.") : null,
  ],
  [
    "stop-large-files",
    ({ cause, lines }) =>
      compactStopMessage(
        [cause, lines[2]].filter(Boolean).join(" "),
        "Check Git LFS tracking for the oversized file."
      ),
  ],
  [
    "stop-lockfile-drift",
    ({ cause, lines }) => compactStopMessage(cause, lines[2], "Regenerate the affected lockfile."),
  ],
  [
    "stop-todo-tracker",
    ({ cause, lines }) =>
      compactStopMessage(
        [cause, lines[2]].filter(Boolean).join(" "),
        "Resolve the comment or verify its tracking issue."
      ),
  ],
  [
    "stop-dependabot-prs",
    ({ cause, detail }) => {
      const number = detail.match(/^#(\d+)/)?.[1]
      return number
        ? compactStopMessage(
            cause,
            `Review Dependabot PR #${number} with \`gh pr view ${number}\`.`
          )
        : null
    },
  ],
])

function genericMessage({ lines, cause, detail }: FindingLines): string {
  // Even a two-item checklist is more than one next step.
  if (STEP.test(cause) && lines[1] && STEP.test(lines[1])) {
    return compactStopMessage(cause.replace(STEP, ""))
  }
  const short = lines.join("\n")
  if (short && fitsStopMessage(short)) return short
  const step = firstStep(lines.slice(1))
  const next = step || (detail.endsWith(":") ? "" : detail)
  return compactStopMessage(cause, next, next ? "Review the full finding in the hook log." : "")
}

export function renderStopFinding(hook: string, text: string, humanRequired = false): string {
  const finding = findingLines(hook, text)
  if (humanRequired) return humanMessage(finding)
  return reports.get(hook)?.(finding) ?? genericMessage(finding)
}
