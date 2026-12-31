import { z } from "zod"
import { reportedPushIssue } from "../../src/dispatch/stop-report-evidence.ts"
import { getCanonicalPathHash, getRemoteTrackingHead, git } from "../../src/git-helpers.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import type { StopAction } from "../../src/stop-actions.ts"
import { extractLastAssistantText, stripQuotedText } from "../../src/transcript-extract.ts"
import {
  getRegisteredDispatchSessionLines,
  getTranscriptSummary,
  readCurrentSessionLines,
} from "../../src/transcript-summary.ts"
import { tryParseJsonLine } from "../../src/utils/jsonl.ts"
import type { GitContext } from "./types.ts"

const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const revision = z.tuple([z.string().min(1), commit, commit, z.string(), z.string()])

/** Keep paths and remote credentials out of the prompt. The short tips are for the reader only. */
async function reviewedRange(ctx: GitContext, session: string) {
  const remote = ctx.upstream.split("/")[0]
  if (!remote || remote.startsWith("-")) return
  const [refs, target] = await Promise.all([
    git(
      [
        "rev-parse",
        "--show-toplevel",
        "HEAD",
        "@{upstream}",
        "--abbrev-ref",
        "HEAD",
        "@{upstream}",
      ],
      ctx.cwd
    ),
    git(["remote", "get-url", "--push", "--all", remote], ctx.cwd),
  ])
  const tips = revision.safeParse(refs.split("\n")).data
  if (!tips || !target) return
  const [root, head, base, branch, upstream] = tips
  if (branch !== ctx.gitStatus.branch || upstream !== ctx.upstream || base === head) return
  const scope = [session, getCanonicalPathHash(root), branch, upstream, target, base, head]
  const id = Bun.hash(JSON.stringify(scope)).toString(16)
  return { base, key: `${base.slice(0, 12)}..${head.slice(0, 12)}/${id}` }
}

const codexReply = z.object({
  type: z.literal("response_item"),
  payload: z.object({
    type: z.literal("message"),
    role: z.literal("assistant"),
    content: z.array(z.object({ type: z.literal("output_text"), text: z.string() })),
  }),
})

function handoffIn(text: string): string | undefined {
  const match = stripQuotedText(text).match(/^Push blocked (\S+) because (.+)$/m)
  const reason = match?.[2]?.trim()
  return reason && /\p{L}/u.test(reason) && !/^https?:\/\//i.test(reason) ? match?.[1] : undefined
}

/** Only assistant text can record a handoff. Neither tool output nor a pasted prompt counts. */
function transcriptHandoff(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line?.includes("Push blocked ")) continue
    const reply = codexReply.safeParse(tryParseJsonLine(line)).data
    const text =
      reply?.payload.content.map((part) => part.text).join("\n") ?? extractLastAssistantText([line])
    const range = handoffIn(text)
    if (range) return range
  }
  return undefined
}

async function assistantHandoff(input: StopHookInput): Promise<string | undefined> {
  const current =
    typeof input.last_assistant_message === "string" && handoffIn(input.last_assistant_message)
  if (current) return current
  const lines =
    getRegisteredDispatchSessionLines(input) ??
    getTranscriptSummary(input)?.sessionLines ??
    (input.transcript_path ? await readCurrentSessionLines(input.transcript_path) : null)
  return transcriptHandoff(lines ?? [])
}

export async function reportedPushRange(
  input: StopHookInput,
  expected?: string
): Promise<{ key: string; url?: string } | undefined> {
  const key = await assistantHandoff(input)
  if (key && (!expected || key === expected)) return { key }
  const path = input.agent_transcript_path || input.transcript_path
  return typeof path === "string" && path
    ? await reportedPushIssue(path, input.session_id)
    : undefined
}

export function describePendingPush(ctx: GitContext, range?: string): string {
  const { branch, ahead } = ctx.gitStatus
  const state = range ? `remains blocked for ${range}` : "is pending"
  return `${ahead} unpublished commit${ahead === 1 ? "" : "s"} on ${branch}. Publication to ${ctx.upstream} ${state}.`
}

export async function reviewPush(
  input: StopHookInput,
  ctx: GitContext,
  action?: StopAction
): Promise<{ action?: StopAction; pending?: string }> {
  if (action?.kind !== "push" || !input.session_id) return { action }
  const range = await reviewedRange(ctx, input.session_id)
  if (!range) return { action }
  const reported = await reportedPushRange(input, range.key).catch(() => undefined)
  if (
    reported?.key === range.key &&
    (await getRemoteTrackingHead(ctx.cwd, ctx.upstream)) === range.base
  ) {
    const report = reported.url ? ` Reported in ${reported.url}.` : ""
    return { pending: describePendingPush(ctx, range.key) + report }
  }
  return {
    action: {
      ...action,
      pushRange: range.key,
      instruction: `${action.instruction} If prohibited, report \`Push blocked ${range.key} because …\`.`,
    },
  }
}
