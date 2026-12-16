/** Advisory only. Inspect the reported result without running a binary or quoting user data. */
import { basename } from "node:path"
import type { PostToolHookInput } from "../schemas.ts"
import { isShellTool } from "../tool-matchers.ts"
import { shellInvocations } from "./dependency-commands.ts"
import { dependencyOutputText } from "./dependency-setup.ts"
import { isJsonLikeRecord } from "./hook-json-helpers.ts"
import { isReadOnlyInspectionCommand } from "./shell-patterns.ts"

export function hasSanta(): boolean {
  return process.platform === "darwin" && Bun.which("santactl") !== null
}

const ALERT =
  /\bSanta:?[ \t]+(?:has )?(?:blocked|denied|prevented|could(?:n['’]t| not) verify)\b|\b(?:blocked|denied|killed) by Santa\b|\bsantad\b[^\n]{0,180}\bdecision=DENY(?:_\w+)?\b/i
const REPORT =
  /\bSanta (?:is |execution )?(?:block(?:ing)?|denial|alert|notification|kill(?:ed|ing)?)\b|(?:^|[\s(`])[/$]fix-santa(?=$|[\s,!?:)`]|\.(?:\s|$))/i
const POLICY_DENIAL =
  /^[ \t]*(?:(?:Rule|Expected Decision)[ \t]*:[ \t]*)?(?:Block(?:ed)?|Deny|Denied|(?:Block|Deny)list(?:ed)?)\b/im
const UNRESOLVED =
  /^[ \t]*(?:(?:Rule|Expected Decision)[ \t]*:[ \t]*)?(?:None|No matching rule|Unknown)(?:[ \t]+-.*)?[ \t]*$/im
const SHELL_KILL =
  /^(?:(?:\S*\/)?(?:ba|z|da|fi|k)?sh:\s*(?:\d+:\s*)?|\S+:\s*line \d+:\s*|\[\d+\]\s+)(?:\d+\s+)?killed\b|^killed(?:\s*:\s*9\b|\s*$)/im
const STATUS_KILL =
  /^(?:(?:process )?exit(?:ed with)?|(?:ELIFECYCLE\s+)?command failed with exit)(?: (?:code|status))?:?\s+137\b|^SIGKILL\s*$|\b(?:(?:terminated|killed) (?:by|with) (?:signal )?|signal:\s*)(?:SIGKILL|killed|9)\b/im
const OTHER_CAUSE =
  /\b(?:oom(?:killed| killer)?|out of memory|memory limit exceeded|timed out|timeout exceeded|cancelled by user)\b/i

const VERIFY =
  'Use /fix-santa if available. Do not retry the suspect file. Trace wrappers, interpreters and native helpers. Match the alert or denial log by time, resolved path and SHA-256 or CDHash. For each suspect and alternative, check signer and integrity with codesign --display and codesign --verify --strict. Check santactl fileinfo --key Rule "<path>" separately. Expected Decision is a prediction.'
const LOCAL_ONLY = "Keep recovery local. No approval prompts, outreach, drafts or submissions."
export const SANTA_VERSION_POLICY = `Stop on an explicit policy block. Otherwise use only an already approved installed version compatible with project pins and wrappers. If none qualifies, report the local blocker and unverified steps, then stop. ${LOCAL_ONLY}`
const SEARCH =
  "Check PATH, tool managers and existing caches offline. Exclude duplicate copies of the suspect build by hash. Require trusted provenance, signature integrity and explicit Santa allowance for each native file."
const RECOVER =
  "Never weaken Santa or download, rebuild, relocate or re-sign to bypass a block. Keep unresolved files unexecuted. Scope the selection to one invocation. Verify the version, then the original task once if safe and authorized."

function guidance(reason: string, evidence: string, checks = VERIFY): string {
  const parts = [reason, checks, SANTA_VERSION_POLICY, SEARCH]
  if (/\b(?:pnpm|corepack)\b/i.test(evidence)) {
    parts.push("Check the Corepack shim, its Node runtime and the cached pnpm pin offline.")
  }
  if (/\b(?:biome|ultracite)\b/i.test(evidence)) {
    parts.push(
      "Check for a local Biome shadowing the approved binary and test preset compatibility with read-only lint."
    )
  }
  if (/\blefthook\b/i.test(evidence)) {
    parts.push(
      "Trace the Lefthook launcher to its locked platform helper. A global PATH entry may have no effect. Preserve managed Git hooks."
    )
  }
  parts.push(RECOVER)
  return parts.join("\n")
}

export function santaPromptAdvice(prompt: unknown): string | null {
  if (typeof prompt !== "string") return null
  const text = prompt.normalize("NFKC")
  if (!ALERT.test(text) && !REPORT.test(text)) return null
  return guidance("Identify the exact build before changing anything.", text)
}

function fileInfoAdvice(command: string, text: string): string | null {
  if (!command.includes("santactl")) return null
  const lookup = shellInvocations(command).some(
    ({ args }) => basename(args[0] ?? "") === "santactl" && args[1] === "fileinfo"
  )
  if (!lookup) return null
  if (POLICY_DENIAL.test(text)) {
    return `Santa reports an explicit policy block. Stop remediation. Do not retry or substitute another build. Report the local blocker and unverified steps. ${LOCAL_ONLY}`
  }
  if (/could not communicate with (?:the )?daemon/i.test(text)) {
    return `Santa's decision is unresolved even if santactl exited 0. Keep the file unexecuted. Use only an authorized read-only lookup. If policy cannot be verified, report the local blocker. ${LOCAL_ONLY}`
  }
  if (UNRESOLVED.test(text)) {
    return guidance(
      "Santa's decision is unresolved. A missing rule or unknown prediction proves neither approval nor a past denial. Keep that file unexecuted.",
      `${command}\n${text}`,
      "Use /fix-santa to match the event and check installed alternatives independently."
    )
  }
  return null
}

function decodeResponse(value: unknown): unknown {
  if (typeof value !== "string" || value.length > 80_000 || !value.trimStart().startsWith("{")) {
    return value
  }
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** Prefer an actual exit status to text that may only describe a previous failure. */
function killStatus(result: unknown): boolean | undefined {
  if (!isJsonLikeRecord(result)) return undefined
  if ([result.interrupted, result.timed_out, result.timedOut].some(Boolean)) return false
  const code = result.exit_code ?? result.exitCode ?? result.code ?? result.metadata?.exit_code
  if ([0, "0"].includes(code)) return false
  if ([137, "137", -9, "-9"].includes(code)) return true
  if (["SIGKILL", 9, "9"].includes(result.signal)) return true
  return undefined
}

function reportedDenial(text: string): boolean {
  if (!ALERT.test(text)) return false
  // A failed test can print a fixture in its name or source.
  return text.split("\n").some((line) => {
    if (/^\s*\(fail\) /.test(line)) return false
    const index = line.search(ALERT)
    return index >= 0 && !/["'`]/.test(line.slice(0, index))
  })
}

function diagnosticReason(
  status: boolean | undefined,
  text: string,
  managedMac?: boolean
): string | null {
  if (reportedDenial(text)) return "Possible Santa denial."
  const killed = status ?? (SHELL_KILL.test(text) || STATUS_KILL.test(text))
  if (!killed || OTHER_CAUSE.test(text) || !(managedMac ?? hasSanta())) return null
  return "A kill or exit 137 alone does not prove a Santa block. Check other causes too."
}

function shellCommand(input: PostToolHookInput): string | null {
  if (!isShellTool(input.tool_name ?? "") || input.is_interrupt) return null
  const command = input.tool_input?.command ?? input.tool_input?.cmd
  return typeof command === "string" ? command.trim() : null
}

export function santaShellAdvice(input: PostToolHookInput, managedMac?: boolean): string | null {
  const command = shellCommand(input)
  if (!command) return null
  const result = decodeResponse(input.tool_response)
  const text = Bun.stripANSI(dependencyOutputText([result, input.error]))
    .normalize("NFKC")
    .trim()
  const lookup = fileInfoAdvice(command, text)
  if (lookup) return lookup
  const status = killStatus(result) ?? killStatus(input)
  const reason = diagnosticReason(status, text, managedMac)
  if (!reason) return null
  // Quoted examples in search results aren't failures. A real kill still counts.
  if (!status && (isReadOnlyInspectionCommand(command) || /^(?:echo|printf)\b/.test(command)))
    return null
  return guidance(reason, `${command}\n${text}`)
}
