import { preToolUseDenyWithSystemMessage, type SwizHookOutput } from "../SwizHook.ts"
import { githubIssueTargets, type IssueTarget } from "../utils/github-issue-targets.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { reverseJsonlLines } from "../utils/jsonl-reverse.ts"
import { extractUserMessage } from "../utils/transcript-user-message.ts"

/** A skill attachment supplies a command name. Its file path cannot name a target repository. */
function requestText(message: string): string {
  return message
    .split("## My request:")
    .at(-1)!
    .replace(/\[\$([\w-]+)\]\([^)]+\/SKILL\.md\)/gi, "/$1")
    .replace(/<\/command-name>\s*<command-args>/gi, " ")
    .replace(/&#(?:x20|32);/gi, " ")
    .trim()
    .toLowerCase()
}

const qualifiedIssue =
  /(?<![\w./-])(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)(\d+)\b/g
const repositoryName =
  /(?<![\w./-])(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]*[\w-])(?=$|[^\w./-]|[./](?=\s|$))/g

function namesRepository(text: string): boolean {
  return /^(?:(?:use|try|in|it's|i meant|yes,?)\s+)?<repo>[./! ]*$/.test(
    text.replace(repositoryName, "<repo>")
  )
}

/** The question is assistant text even though Codex records both parts under the user role. */
function replyText(text: string): string | null {
  const reply =
    /^<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>$/.exec(
      text.trim()
    )
  if (!reply) return null
  const items = tryParseJsonLine(reply[1]!)
  if (!Array.isArray(items)) return ""
  return items
    .flatMap((item) => (typeof item?.answer === "string" ? [requestText(item.answer)] : []))
    .join(" ")
}

/** Carry a bare number across a clarification or retry, never across a new request. */
async function currentRequest(path: string) {
  const file = Bun.file(path)
  let answer: string | undefined
  try {
    const { size } = await file.stat()
    for await (const line of reverseJsonlLines(file, size)) {
      const message = extractUserMessage(line)
      if (!message) continue
      const reply = replyText(message.text)
      if (reply !== null) {
        answer ??= reply
        continue
      }
      const text = requestText(message.text)
      if (/^(?:continue|keep going|try again|retry|yes|no)[.! ]*$/.test(text)) continue
      if (namesRepository(text)) {
        answer ??= text
        continue
      }
      return { text, answer: answer ?? "" }
    }
  } catch {
    // Without evidence of a numbered request, leave normal dispatch in charge.
  }
  return null
}

function isOutOfScope(text: string, answer: string, { number, repository }: IssueTarget): boolean {
  const named = new Set<string>()
  // A link to owner/repo#10 does not qualify a separate request for #11.
  const collectQualified = (source: string) =>
    source.replace(qualifiedIssue, (_, slug: string, id: string) => {
      if (id === number) named.add(slug)
      return " "
    })
  const rest = collectQualified(text)
  const clarification = collectQualified(answer)
  const bare = new RegExp(
    `(?:#|\\bissues?\\s+)${number}\\b|^${number}(?:[.!? ]*$|\\s+(?:please|in|on|from|--repo|-r)\\b)`
  )
  const clauses = rest.split(/\s+(?:then|and)\s+|[;\n]/).filter((clause) => bare.test(clause))
  if (!clauses.length && !named.size) return false
  for (const clause of [...clauses, clarification]) {
    for (const match of clause.matchAll(repositoryName)) named.add(match[1]!)
  }
  return !repository || !named.has(repository)
}

/** Check intent before dispatch can skip MCP tools or start a GitHub account probe. */
export async function checkIssueScope(
  tool: string,
  payload: Record<string, unknown>,
  current: string | null
): Promise<SwizHookOutput | null> {
  const input = payload.tool_input ?? payload.toolInput
  const path = payload.transcript_path
  if (typeof path !== "string" || !input || typeof input !== "object") return null
  const targets = githubIssueTargets(tool, input as Record<string, unknown>).filter(
    (target) => !target.repository || target.repository !== current?.toLowerCase()
  )
  if (!targets.length) return null
  const request = await currentRequest(path)
  if (!request) return null
  const blocked = targets.find((target) => isOutOfScope(request.text, request.answer, target))
  if (!blocked) return null

  const issue = `#${blocked.number}`
  const scope = current
    ? `A bare number here means ${current}${issue}.`
    : "This project has no verified GitHub origin."
  const reason = `Swiz blocked an unconfirmed repository for ${issue}.`
  return preToolUseDenyWithSystemMessage(
    `${reason} ${scope} If you cannot find the issue there, ask the user for owner/repo${issue} or the full issue URL before looking elsewhere.`,
    reason,
    { requiresUserAction: true }
  )
}
