import { basename, isAbsolute } from "node:path"
import { z } from "zod"
import type { JsonLike } from "./schemas.ts"
import {
  packageInstall,
  type ShellInvocation,
  shellInvocations,
} from "./utils/dependency-commands.ts"
import { tryParseJsonLine } from "./utils/jsonl.ts"
import { parseTimestampMs } from "./utils/timestamp.ts"

export type SandboxAttemptEvidence =
  | "not-attempted"
  | "succeeded"
  | "permission-failed"
  | "service-manager-failed"
  | "failed"
  | "unknown"

export interface GuardianReviewContext {
  requested: true
  source: "codex-transcript"
  priorSandboxAttempt: SandboxAttemptEvidence
  recentGitAddGuardianDenialCount: number
}

interface CodexToolCall {
  callId: string
  escalated: boolean
  lineIndex: number
  outputAttributable: boolean
}

interface SandboxOutputEvidence {
  text: string
  exitCodes: number[]
  runningSessions: number[]
  executionContextPermissionFailure: boolean
}

const jsonLikeSchema: z.ZodType<JsonLike> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonLikeSchema),
    z.record(z.string(), jsonLikeSchema),
  ])
)

const codexResponseItemSchema = z.looseObject({
  timestamp: z.union([z.string(), z.number()]).optional(),
  type: z.literal("response_item"),
  payload: z.looseObject({
    type: z.enum([
      "function_call",
      "custom_tool_call",
      "function_call_output",
      "custom_tool_call_output",
    ]),
    name: z.string().optional(),
    input: jsonLikeSchema.optional(),
    arguments: jsonLikeSchema.optional(),
    call_id: z.string().optional(),
    id: z.string().optional(),
    output: jsonLikeSchema.optional(),
  }),
})

const execCommandInputSchema = z.looseObject({
  cmd: z.string().optional(),
  command: z.string().optional(),
  sandbox_permissions: z.string().optional(),
})

const executionContextPermissionFailureSchema = z
  .object({
    operation: z.literal("permissions"),
    status: z.literal("permission-required"),
    permissionScope: z.literal("current-execution-context"),
    accessibilityTrusted: z.boolean(),
    postEventAccess: z.boolean(),
  })
  .refine((value) => !value.accessibilityTrusted || !value.postEventAccess)

const guardianReviewContextSchema = z.object({
  requested: z.literal(true),
  source: z.literal("codex-transcript"),
  priorSandboxAttempt: z.enum([
    "not-attempted",
    "succeeded",
    "permission-failed",
    "service-manager-failed",
    "failed",
    "unknown",
  ]),
  recentGitAddGuardianDenialCount: z.int().nonnegative().default(0),
})

type CodexResponseItem = z.infer<typeof codexResponseItemSchema>
type CodexResponsePayload = CodexResponseItem["payload"]
type ExecCommandInput = z.infer<typeof execCommandInputSchema>

const WRAPPER_TOKENS_RE =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g
const PERMISSION_FAILURE_RE =
  /operation not permitted|permission denied|you don['’]t have permission to|read-only file system|cannot run while sandboxed|sandbox(?:ed)?\s+(?:denied|blocked|restriction)|network (?:is )?unreachable|could not resolve host|name or service not known/i
const OS_PERMISSION_ERROR_RE =
  /(?:^|\n|\\n)\s*(?:error:\s*)?(?:EPERM|EACCES)(?=\s*(?::|,|$))|\b(?:EPERM|EACCES):\s|\b(?:code|errno)\s*[:=]\s*["']?(?:EPERM|EACCES)\b|(?:^|\n|\\n)\s*error:[^\r\n]*:\s*(?:EPERM|EACCES)(?=\s*(?:$|\n|\\n))/im
const BUN_TEMP_PERMISSION_ERROR_RE =
  /(?:^|\n|\\n)\s*error: bun is unable to write files to tempdir:\s*PermissionDenied\s*(?:$|\n|\\n)/m
const SUCCESS_RE =
  /["']exit_code["']\s*:\s*0\b|(?:^|\n|\\n)\s*exit\s*=\s*0\b|(?:^|\n)[^\n]*(?:push|upload|write|command|operation) succeeded\b/im
const FAILURE_RE =
  /["']exit_code["']\s*:\s*[1-9]\d*\b|(?:^|\n|\\n)\s*exit\s*=\s*[1-9]\d*\b|process exited with code [1-9]\d*|script failed|(?:^|\n|\\n)\s*fatal:\s+/i
const TOOL_CALL_TYPES = new Set<CodexResponsePayload["type"]>(["function_call", "custom_tool_call"])
export const GIT_ADD_GUARDIAN_DENIAL_LIMIT = 3
export const GIT_ADD_GUARDIAN_DENIAL_MARKER = "Guardian review avoided: this `git add` retry"
/** Code literals survive both hook voice variation and final-envelope humanising. */
export const GIT_ADD_GUARDIAN_DENIAL_TOKEN = "`swiz:guardian-git-add-denial`"
const PRE_TOOL_USE_DENIAL_OUTPUT_PREFIX = "Script error:\nCommand blocked by PreToolUse hook: "
const MAX_ENCODED_OUTPUT_DEPTH = 2
const SHELL_CALL_RECORD_RE = /"type"\s*:\s*"(?:function_call|custom_tool_call)"/
const OUTPUT_RECORD_RE = /"type"\s*:\s*"(?:function_call_output|custom_tool_call_output)"/

function mayContainRecord(line: string, pattern: RegExp): boolean {
  // Preserve valid JSON records whose field names or values use Unicode escapes.
  return pattern.test(line) || line.includes("\\u")
}

function parseResponseItem(line: string): CodexResponseItem | null {
  const result = codexResponseItemSchema.safeParse(tryParseJsonLine(line))
  return result.success ? result.data : null
}

function parseToolInput(value: JsonLike | undefined): ExecCommandInput | null {
  const direct = execCommandInputSchema.safeParse(value)
  if (direct.success) return direct.data
  if (typeof value !== "string") return null
  try {
    const parsed = execCommandInputSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type ShellTool = "exec_command" | "write_stdin"

function isDirectShellTool(name: string, tool: ShellTool): boolean {
  return name === tool || name === `functions.${tool}`
}

function isExecWrapper(name: string): boolean {
  return name === "exec" || name === "functions.exec"
}

function wrapperObjectEnd(tokens: string[], start: number): number {
  let depth = 0
  for (let index = start; index < tokens.length; index++) {
    if (tokens[index] === "{") depth++
    if (tokens[index] === "}" && --depth === 0) return index
  }
  return -1
}

function wrapperJsonToken(token: string, next: string | undefined): string {
  if (/^['`]/.test(token)) {
    /** Dynamic strings and JavaScript-only escapes cannot establish a command. */
    if (token.includes("${") || /\\[^\\'`]/.test(token)) return token
    return JSON.stringify(token.slice(1, -1).replace(/\\([\\'`])/g, "$1"))
  }
  return /^[a-zA-Z_$][\w$]*$/.test(token) && next === ":" ? JSON.stringify(token) : token
}

function wrapperCallObjectStart(tokens: string[], index: number, tool: ShellTool): number {
  if (tokens[index] !== "tools" || tokens[index - 1] === ".") return -1
  const prefix = tokens.slice(index, index + 6).join("")
  if (prefix.startsWith(`tools.functions.${tool}(`)) return index + 6
  return prefix.startsWith(`tools.${tool}(`) ? index + 4 : -1
}

function wrapperLiteralInput(tokens: string[], start: number): ExecCommandInput | null {
  const end = tokens[start] === "{" ? wrapperObjectEnd(tokens, start) : -1
  if (end < 0 || tokens[end + 1] !== ")") return null
  const json = tokens
    .slice(start, end + 1)
    .filter((token, offset, all) => token !== "," || !["}", "]"].includes(all[offset + 1] ?? ""))
    .map((token, offset, all) => wrapperJsonToken(token, all[offset + 1]))
    .join("")
  return parseToolInput(json)
}

function isWrapperToolCall(tokens: string[], index: number): boolean {
  if (tokens[index] !== "tools" || tokens[index - 1] === ".") return false
  let end = index + 1
  while (tokens[end] === "." && /^[a-zA-Z_$][\w$]*$/.test(tokens[end + 1] ?? "")) end += 2
  return end > index + 1 && tokens[end] === "("
}

/** Read literal call arguments only; never execute transcript code or infer dynamic values. */
function wrapperExecInputs(
  code: string,
  tool: ShellTool
): {
  inputs: Array<ExecCommandInput | null>
  toolCallCount: number
} {
  const tokens = (code.match(WRAPPER_TOKENS_RE) ?? []).filter(
    (token) => !/^\/(?:\/|\*)/.test(token)
  )
  const inputs: Array<ExecCommandInput | null> = []
  let toolCallCount = 0
  for (let index = 0; index < tokens.length; index++) {
    if (isWrapperToolCall(tokens, index)) toolCallCount++
    const start = wrapperCallObjectStart(tokens, index, tool)
    if (start >= 0) inputs.push(wrapperLiteralInput(tokens, start))
  }
  return { inputs, toolCallCount }
}

function shellInputs(payload: CodexResponsePayload, tool: ShellTool = "exec_command") {
  const rawInput = payload.type === "custom_tool_call" ? payload.input : payload.arguments
  if (isDirectShellTool(payload.name ?? "", tool)) {
    return { inputs: [parseToolInput(rawInput)], toolCallCount: 1 }
  }
  return typeof rawInput === "string"
    ? wrapperExecInputs(rawInput, tool)
    : { inputs: [], toolCallCount: 0 }
}

function matchingToolCall(
  payload: CodexResponsePayload,
  callId: string,
  lineIndex: number,
  command: string
): CodexToolCall | null {
  const { inputs, toolCallCount } = shellInputs(payload)
  const matching = inputs.filter((input) => (input?.cmd ?? input?.command) === command)
  if (matching.length !== 1) return null
  return {
    callId,
    escalated: matching[0]?.sandbox_permissions === "require_escalated",
    lineIndex,
    outputAttributable: toolCallCount === 1,
  }
}

function shellCallMetadata(
  line: string,
  tool: ShellTool = "exec_command"
): {
  payload: CodexResponsePayload
  callId: string
} | null {
  if (!mayContainRecord(line, SHELL_CALL_RECORD_RE)) return null
  const payload = parseResponseItem(line)?.payload
  if (!payload || !TOOL_CALL_TYPES.has(payload.type)) return null
  if (!isCodexShellTool(payload.name, tool)) return null
  const callId = payload.call_id ?? payload.id ?? ""
  return callId ? { payload, callId } : null
}

function isCodexShellTool(name = "", tool: ShellTool): boolean {
  return isDirectShellTool(name, tool) || isExecWrapper(name)
}

function soleLiteralShellInput(line: string, tool: ShellTool) {
  const metadata = shellCallMetadata(line, tool)
  if (!metadata) return null
  const { inputs, toolCallCount } = shellInputs(metadata.payload, tool)
  const input = inputs[0]
  return toolCallCount === 1 && input ? { id: metadata.callId, input } : null
}

/** An output belongs to a shell command only when it was the sole literal tool invocation. */
export function attributableShellCall(
  line: string
): { id: string; command: string; cwd?: string } | null {
  const call = soleLiteralShellInput(line, "exec_command")
  if (!call) return null
  const { input, id } = call
  const command = input.cmd ?? input.command
  const cwd = typeof input?.workdir === "string" ? input.workdir : undefined
  return command ? { id, command, cwd } : null
}

export function attributableShellPoll(line: string): { id: string; process: number } | null {
  const call = soleLiteralShellInput(line, "write_stdin")
  const process = call?.input.session_id
  return call && typeof process === "number" ? { id: call.id, process } : null
}

function latestMatchingShellCall(lines: string[], command: string): CodexToolCall | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const metadata = shellCallMetadata(lines[index] ?? "")
    if (!metadata) continue
    return matchingToolCall(metadata.payload, metadata.callId, index, command)
  }
  return null
}

function collectMatchingToolCalls(
  lines: string[],
  command: string
): { calls: CodexToolCall[]; latestCallId: string } {
  const calls: CodexToolCall[] = []
  let latestCallId = ""
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const metadata = shellCallMetadata(lines[lineIndex] ?? "")
    if (!metadata) continue
    const { payload, callId } = metadata
    latestCallId = callId
    const call = matchingToolCall(payload, callId, lineIndex, command)
    if (call) calls.push(call)
  }
  return { calls, latestCallId }
}

function parseExitCode(value: JsonLike): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

interface OutputParts {
  text: string[]
  exitCodes: number[]
  runningSessions: number[]
}

function appendObjectOutputEvidence(
  value: Record<string, JsonLike>,
  parts: OutputParts,
  encodedDepth: number
): void {
  if (typeof value.session_id === "number" && value.exit_code == null) {
    parts.runningSessions.push(value.session_id)
  }
  for (const [key, item] of Object.entries(value)) {
    const exitCode = key === "exit_code" ? parseExitCode(item) : null
    if (exitCode !== null) parts.exitCodes.push(exitCode)
    appendOutputEvidence(item, parts, encodedDepth)
  }
}

function appendEncodedStringEvidence(
  value: string,
  parts: OutputParts,
  encodedDepth: number
): void {
  if (encodedDepth >= MAX_ENCODED_OUTPUT_DEPTH) return
  try {
    const parsed = jsonLikeSchema.safeParse(JSON.parse(value))
    if (parsed.success && parsed.data !== value) {
      appendOutputEvidence(parsed.data, parts, encodedDepth + 1)
    }
  } catch {
    // Historical transcript strings are commonly plain text rather than JSON.
  }
}

function appendOutputEvidence(value: JsonLike, parts: OutputParts, encodedDepth = 0): void {
  if (value === null) return
  if (Array.isArray(value)) {
    for (const item of value) appendOutputEvidence(item, parts, encodedDepth)
    return
  }
  if (typeof value === "object") {
    appendObjectOutputEvidence(value, parts, encodedDepth)
    return
  }

  parts.text.push(String(value))
  if (typeof value === "string") {
    appendEncodedStringEvidence(value, parts, encodedDepth)
  }
}

function buildOutputEvidence(value: JsonLike): SandboxOutputEvidence {
  const parts: OutputParts = { text: [], exitCodes: [], runningSessions: [] }
  appendOutputEvidence(value, parts)
  return {
    text: parts.text.join("\n"),
    exitCodes: parts.exitCodes,
    runningSessions: parts.runningSessions,
    executionContextPermissionFailure: hasStructuredExecutionContextPermissionFailure(value),
  }
}

function extractOutputRecord(
  line: string,
  pending?: { has(id: string): boolean }
): [string, SandboxOutputEvidence, number | null] | null {
  if (!mayContainRecord(line, OUTPUT_RECORD_RE)) return null
  const item = parseResponseItem(line)
  if (!item || TOOL_CALL_TYPES.has(item.payload.type)) return null
  const id = item.payload.call_id
  if (!id || pending?.has(id) === false) return null
  const output = item.payload.output ?? ""
  try {
    return [id, buildOutputEvidence(output), parseTimestampMs(item.timestamp)]
  } catch {
    return [
      id,
      {
        text: String(output),
        exitCodes: [],
        runningSessions: [],
        executionContextPermissionFailure: false,
      },
      parseTimestampMs(item.timestamp),
    ]
  }
}

function flattenOutputText(value: JsonLike): string {
  return buildOutputEvidence(value).text
}

export interface ShellResultReceipt {
  id: string
  exitCode?: number
  process?: number
  output: string
}

/** A yielded command has an execution handle but no terminal exit code. */
export function shellResultReceipt(
  line: string,
  pending: { has(id: string): boolean }
): ShellResultReceipt | null {
  const record = extractOutputRecord(line, pending)
  if (!record) return null
  const [id, { exitCodes, runningSessions, text }] = record
  const codes = new Set(exitCodes)
  if (codes.size === 0) {
    const code = /^(?:Process exited with code|Exit code:)\s+(\d+)\s*$/im.exec(text)?.[1]
    if (code !== undefined) codes.add(Number(code))
  }
  const sessions = new Set(runningSessions)
  const process = sessions.size === 1 ? runningSessions[0] : undefined
  return { id, exitCode: codes.size === 1 ? [...codes][0] : undefined, process, output: text }
}

function collectOutputEvidence(lines: string[]): Map<string, SandboxOutputEvidence> {
  const outputs = new Map<string, SandboxOutputEvidence>()
  for (const line of lines) {
    const record = extractOutputRecord(line)
    if (record) outputs.set(record[0], record[1])
  }
  return outputs
}

function isGitAddGuardianDenialOutput(payload: CodexResponsePayload): boolean {
  if (payload.type !== "function_call_output" && payload.type !== "custom_tool_call_output") {
    return false
  }
  const blocks = Array.isArray(payload.output) ? payload.output : [payload.output ?? ""]
  return blocks.some((block) => {
    const text =
      block && typeof block === "object" && !Array.isArray(block) && typeof block.text === "string"
        ? block.text
        : flattenOutputText(block)
    if (!text.startsWith(PRE_TOOL_USE_DENIAL_OUTPUT_PREFIX)) return false
    const reason = text.slice(PRE_TOOL_USE_DENIAL_OUTPUT_PREFIX.length)
    return (
      reason.includes(GIT_ADD_GUARDIAN_DENIAL_TOKEN) ||
      reason.startsWith(GIT_ADD_GUARDIAN_DENIAL_MARKER)
    )
  })
}

function countRecentGitAddGuardianDenials(
  lines: string[],
  matchingCalls: CodexToolCall[],
  nowMs: number
): number {
  const eligibleCalls = new Map(
    matchingCalls.filter((call) => call.outputAttributable).map((call) => [call.callId, call])
  )
  const deniedCalls = new Set<string>()
  for (const line of lines) {
    const output = eligibleGuardianOutput(line, eligibleCalls, nowMs)
    if (!output) continue
    const { call, payload } = output
    if (classifyPriorSandboxAttempt(buildOutputEvidence(payload.output ?? "")) === "succeeded") {
      deniedCalls.clear()
    } else if (call.escalated && isGitAddGuardianDenialOutput(payload)) {
      deniedCalls.add(call.callId)
    }
  }
  return deniedCalls.size
}

function eligibleGuardianOutput(
  line: string,
  calls: Map<string, CodexToolCall>,
  nowMs: number
): { call: CodexToolCall; payload: CodexResponsePayload } | null {
  if (!mayContainRecord(line, OUTPUT_RECORD_RE)) return null
  const item = parseResponseItem(line)
  if (!item || TOOL_CALL_TYPES.has(item.payload.type)) return null
  const call = calls.get(item.payload.call_id ?? "")
  const timestampMs = parseTimestampMs(item.timestamp)
  if (!call || timestampMs === null || timestampMs > nowMs) return null
  return { call, payload: item.payload }
}

function isPackagePreparationCommand(first: string, second: string): boolean {
  return (
    first === "prepare" ||
    (first === "run" && second === "prepare") ||
    (first === "exec" && ["husky", "lefthook"].includes(basename(second)))
  )
}

function isHookPreparationInvocation(invocation: ShellInvocation): boolean {
  if (packageInstall(invocation)) return true
  const [executable = "", first = "", second = ""] = invocation.args
  const name = basename(executable)
  if (["husky", "lefthook"].includes(name)) return true
  if (["node", "bun"].includes(name) && /(?:^|[/\\])(?:husky|lefthook)[/\\]/.test(first))
    return true
  if (!["npm", "pnpm", "yarn", "bun"].includes(name)) return false
  return isPackagePreparationCommand(first, second)
}

/** Husky can print Git's configuration error while returning a successful outer exit. */
function hasFailedHookPreparation(command: string, output: string): boolean {
  return (
    /(?:^|\n)\s*(?:error:\s*)?could not lock config file[^\n]*:\s*(?:operation not permitted|permission denied|read-only file system)\s*$/im.test(
      Bun.stripANSI(output)
    ) && shellInvocations(command).some(isHookPreparationInvocation)
  )
}

function isUserAgentBootstrapCommand(command: string): boolean {
  const invocations = shellInvocations(command)
  if (invocations.length !== 1) return false
  const args = invocations[0]!.args
  const [executable = "", action, domain = "", path = ""] = args
  return (
    args.length === 4 &&
    basename(executable) === "launchctl" &&
    action === "bootstrap" &&
    /^gui\/(?:\d+|\$(?:UID|\{UID\}))$/.test(domain) &&
    isAbsolute(path) &&
    /\/Library\/LaunchAgents\/[^/]+\.plist$/.test(path)
  )
}

/** launchctl obscures bootstrap sandbox failures as EIO; let approval review decide. */
function isFailedUserAgentBootstrap(command: string, output: SandboxOutputEvidence): boolean {
  if (!output.exitCodes.includes(5) || output.exitCodes.includes(0)) return false
  const text = Bun.stripANSI(output.text)
  if (
    /^launchctl bootstrap gui\/\d+ failed \(exit 5\): Bootstrap failed: 5: Input\/output error\r?$/m.test(
      text
    )
  ) {
    const invocations = shellInvocations(command)
    return invocations.length === 1 && basename(invocations[0]!.args[0] ?? "") !== "launchctl"
  }
  return (
    /(?:^|\n)Bootstrap failed: 5: Input\/output error(?:\n|$)/.test(text) &&
    isUserAgentBootstrapCommand(command)
  )
}

/** Capability probes can report context-specific access failures without an OS errno. */
function hasStructuredExecutionContextPermissionFailure(
  value: JsonLike,
  encodedDepth = 0
): boolean {
  if (typeof value === "string") {
    if (encodedDepth >= MAX_ENCODED_OUTPUT_DEPTH) return false
    const parsed = jsonLikeSchema.safeParse(tryParseJsonLine(value))
    return (
      parsed.success &&
      parsed.data !== value &&
      hasStructuredExecutionContextPermissionFailure(parsed.data, encodedDepth + 1)
    )
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasStructuredExecutionContextPermissionFailure(item, encodedDepth))
  }
  if (!value || typeof value !== "object") return false
  if (executionContextPermissionFailureSchema.safeParse(value).success) return true
  /** Follow tool-output envelopes, never arbitrary documentation or example fields. */
  return [value.output, value.text].some(
    (item) =>
      item !== undefined && hasStructuredExecutionContextPermissionFailure(item, encodedDepth)
  )
}

/** Text and structured probes require complete capability evidence. */
function hasExecutionContextPermissionFailure(output: SandboxOutputEvidence): boolean {
  const text = Bun.stripANSI(output.text)
  return (
    output.executionContextPermissionFailure ||
    (/^[\t ]*[\w .-]+ permissions: required in this execution context\.[\t \r]*$/im.test(text) &&
      /^[\t ]*(?:Accessibility|Keyboard input): unavailable here\.(?:[\t ]+(?:Accessibility|Keyboard input): unavailable here\.)*[\t \r]*$/im.test(
        text
      ))
  )
}

function hasOsPermissionError(text: string): boolean {
  return OS_PERMISSION_ERROR_RE.test(text) || BUN_TEMP_PERMISSION_ERROR_RE.test(text)
}

function classifyOutputEvidence(output: SandboxOutputEvidence): SandboxAttemptEvidence {
  const hasSuccessfulExit = output.exitCodes.includes(0)
  const hasFailedExit = output.exitCodes.some((code) => code > 0)
  const osPermissionError = hasOsPermissionError(output.text)
  const hasPermissionFailure =
    PERMISSION_FAILURE_RE.test(output.text) ||
    osPermissionError ||
    hasExecutionContextPermissionFailure(output)
  const hasFailure = hasFailedExit || FAILURE_RE.test(output.text) || osPermissionError

  if (hasSuccessfulExit || SUCCESS_RE.test(output.text)) return "succeeded"
  if (hasPermissionFailure && hasFailure) return "permission-failed"
  if (hasFailure) return "failed"
  return "unknown"
}

function classifyPriorSandboxAttempt(
  output: SandboxOutputEvidence | undefined,
  command = ""
): SandboxAttemptEvidence {
  if (!output) return "unknown"
  if (hasFailedHookPreparation(command, output.text)) return "permission-failed"
  if (isFailedUserAgentBootstrap(command, output)) return "service-manager-failed"
  return classifyOutputEvidence(output)
}

/** Correlate the current shell command with Codex's latest escalation-bearing tool call. */
export function detectGuardianReviewRequest(
  sessionLines: string[],
  command: string,
  nowMs: number = Date.now()
): GuardianReviewContext | null {
  // Ordinary sandboxed calls need no history correlation. Starting at the tail
  // avoids repeatedly parsing large outputs for every tool call in a long chat.
  if (!latestMatchingShellCall(sessionLines, command)?.escalated) return null
  const { calls: matchingCalls, latestCallId } = collectMatchingToolCalls(sessionLines, command)

  const current = matchingCalls.at(-1)
  if (!current?.escalated || current.callId !== latestCallId) return null

  const previousSandboxed = matchingCalls
    .slice(0, -1)
    .reverse()
    .find((call) => !call.escalated && call.lineIndex < current.lineIndex)
  const priorSandboxAttempt = previousSandboxed
    ? classifyPriorSandboxAttempt(
        previousSandboxed.outputAttributable
          ? collectOutputEvidence(sessionLines).get(previousSandboxed.callId)
          : undefined,
        command
      )
    : "not-attempted"

  return {
    requested: true,
    source: "codex-transcript",
    priorSandboxAttempt,
    recentGitAddGuardianDenialCount: countRecentGitAddGuardianDenials(
      sessionLines.slice(0, current.lineIndex),
      matchingCalls.slice(0, -1),
      nowMs
    ),
  }
}

export function enrichPayloadWithGuardianReview(
  payload: object,
  summary: { sessionLines?: string[] } | null,
  nowMs: number = Date.now()
): GuardianReviewContext | null {
  Reflect.deleteProperty(payload, "_guardianReview")
  const toolInput = execCommandInputSchema.safeParse(Reflect.get(payload, "tool_input"))
  const command = toolInput.success ? (toolInput.data.command ?? toolInput.data.cmd ?? "") : ""
  if (!command || !summary?.sessionLines) return null

  const context = detectGuardianReviewRequest(summary.sessionLines, command, nowMs)
  if (context) Reflect.set(payload, "_guardianReview", context)
  return context
}

export function getGuardianReviewContext(input: object): GuardianReviewContext | null {
  const parsed = guardianReviewContextSchema.safeParse(Reflect.get(input, "_guardianReview"))
  return parsed.success ? parsed.data : null
}
