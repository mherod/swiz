/** Prepare reviewable commands and read receipts; this module never executes a command. */
import { lstat, mkdir, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { z } from "zod"
import { swizBoomerangRoot } from "./temp-paths.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

export const BOOMERANG_OUTPUT_LIMIT = 64 * 1024
export const BOOMERANG_MAX_TIMEOUT = 900

/** launchd plists use XML 1.0, which cannot represent NUL or unpaired surrogates. */
function isXmlText(value: string): boolean {
  return [...value].every((character) => {
    const code = character.codePointAt(0)!
    return (
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      code >= 0x10000
    )
  })
}

const argument = z
  .string()
  .max(32_768)
  .refine(isXmlText, "Contains text invalid in a launchd plist")
const commandSchema = z
  .array(argument)
  .min(1)
  .max(512)
  .refine(
    (command) => isAbsolute(command[0] ?? ""),
    "Use an absolute executable path so approval identifies the exact program"
  )
  .refine(
    (command) => command.reduce((size, value) => size + Buffer.byteLength(value), 0) <= 65_536,
    "Command arguments exceed 64 KiB"
  )
const environmentSchema = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), argument)
  .refine(
    (env) =>
      Object.keys(env).length <= 128 &&
      Object.entries(env).reduce(
        (size, [key, value]) => size + Buffer.byteLength(key) + Buffer.byteLength(value),
        0
      ) <= 32_768,
    "Explicit environment exceeds 128 entries or 32 KiB"
  )
const timeoutSchema = z.number().int().min(1).max(BOOMERANG_MAX_TIMEOUT)

export const boomerangInputFields = {
  action: z.enum(["prepare", "collect"]).default("prepare"),
  command: commandSchema
    .optional()
    .describe("prepare: absolute executable followed by separate argv entries; no implicit shell"),
  timeoutSeconds: timeoutSchema
    .optional()
    .describe("prepare: command timeout, 1–900 seconds; default 60"),
  env: environmentSchema
    .optional()
    .describe("prepare: explicit child environment overrides; caller environment is not copied"),
  requestId: z.uuid().optional().describe("collect: request ID returned by prepare"),
}

const inputSchema = z.strictObject(boomerangInputFields)
export const boomerangRequestSchema = z.strictObject({
  requestId: z.uuid(),
  command: commandSchema,
  cwd: argument.refine(isAbsolute, "Working directory must be absolute"),
  timeoutSeconds: timeoutSchema.default(60),
  env: environmentSchema.default({}),
})
export type BoomerangRequest = z.infer<typeof boomerangRequestSchema>

export const boomerangReceiptSchema = z.strictObject({
  requestId: z.uuid(),
  cwd: z.string(),
  command: z.array(z.string()),
  service: z.string(),
  exitCode: z.number().int().min(0).max(255),
  commandExitCode: z.number().int().min(0).max(255).nullable(),
  started: z.boolean(),
  timedOut: z.boolean(),
  interrupted: z.boolean(),
  cleanup: z.enum(["not-loaded", "unloaded", "failed"]),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  error: z.string().optional(),
  retainedDirectory: z.string().optional(),
})
export type BoomerangReceipt = z.infer<typeof boomerangReceiptSchema>

export const BOOMERANG_APPROVAL_GUIDANCE =
  "Run the returned command through your native terminal tool. It has not run and this plan is not approval. Use the normal sandbox attempt and exact require_escalated retry when justified; honor platform approval and resource/network denials. Never execute it inside the Swiz daemon or route a denied operation through another transport. For dependencies, prefer offline installs or compatible whole-tree ditto first; online installs still require an explicit authorized registry. After execution, collect this requestId for output, exit status and cleanup evidence."

export function boomerangInvocation(request: BoomerangRequest): string {
  const args = [
    "swiz",
    "boomerang",
    "--request-id",
    request.requestId,
    "--cwd",
    request.cwd,
    "--timeout",
    String(request.timeoutSeconds),
    ...Object.entries(request.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--",
    ...request.command,
  ]
  return args.map(quotePosixShellArg).join(" ")
}

export function boomerangUid(): number {
  const uid = process.getuid?.()
  if (uid === undefined || uid <= 0)
    throw new Error("SwizBoomerang requires a normal logged-in user, not root")
  return uid
}

/** Reject symlinked or shared state directories rather than changing their ownership/mode. */
export async function checkBoomerangDirectory(path: string, uid: number): Promise<void> {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new Error(`SwizBoomerang directory is not private and owned by this user: ${path}`)
}

export async function ensureBoomerangRoot(root: string, uid: number): Promise<void> {
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  await checkBoomerangDirectory(root, uid)
}

async function readPrivateReceipt(path: string, uid: number): Promise<BoomerangReceipt> {
  const info = await lstat(path)
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.uid !== uid ||
    (info.mode & 0o077) !== 0 ||
    info.size > 1024 * 1024
  )
    throw new Error("SwizBoomerang receipt is not a private bounded regular file")
  return boomerangReceiptSchema.parse(await Bun.file(path).json())
}

export async function readBoomerangReceipt(
  requestId: string,
  cwd: string,
  root = swizBoomerangRoot(boomerangUid()),
  uid = boomerangUid()
): Promise<BoomerangReceipt | null> {
  z.uuid().parse(requestId)
  const project = await realpath(cwd)
  try {
    await checkBoomerangDirectory(root, uid)
    const path = join(root, `${requestId}.json`)
    const result = await readPrivateReceipt(path, uid)
    if (result.requestId !== requestId || result.cwd !== project)
      throw new Error("SwizBoomerang receipt does not belong to this request and project directory")
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export type BoomerangToolResult =
  | ({ state: "prepared"; invocation: string; guidance: string } & BoomerangRequest)
  | { state: "pending"; requestId: string; guidance: string }
  | { state: "finished"; requestId: string; receipt: BoomerangReceipt }

/** MCP deliberately offers no execute action, approval flag, or host-execution fallback. */
export async function boomerangTool(input: object, cwd: string): Promise<BoomerangToolResult> {
  const parsed = inputSchema.parse(input)
  if (parsed.action === "collect") {
    if (!parsed.requestId || parsed.command || parsed.env || parsed.timeoutSeconds !== undefined)
      throw new Error("collect requires only action and requestId")
    const receipt = await readBoomerangReceipt(parsed.requestId, cwd)
    return receipt
      ? { state: "finished" as const, requestId: parsed.requestId, receipt }
      : {
          state: "pending" as const,
          requestId: parsed.requestId,
          guidance:
            "No completed receipt exists yet. Await any running native terminal call; do not launch a duplicate command.",
        }
  }
  if (!parsed.command || parsed.requestId)
    throw new Error("prepare requires command and generates its own requestId")
  const request = boomerangRequestSchema.parse({
    requestId: crypto.randomUUID(),
    command: parsed.command,
    cwd: await realpath(cwd),
    timeoutSeconds: parsed.timeoutSeconds,
    env: parsed.env,
  })
  return {
    state: "prepared" as const,
    ...request,
    invocation: boomerangInvocation(request),
    guidance: BOOMERANG_APPROVAL_GUIDANCE,
  }
}

export function renderBoomerangResult(result: BoomerangToolResult): string {
  if (result.state === "prepared")
    return `SwizBoomerang prepared ${result.requestId} (not executed).\n\n${result.invocation}\n\n${result.guidance}`
  if (result.state === "pending") return `SwizBoomerang ${result.requestId}: ${result.guidance}`
  const receipt = result.receipt
  return `SwizBoomerang ${result.requestId}: exit ${receipt.exitCode}; command exit ${receipt.commandExitCode ?? "unobserved"}; cleanup ${receipt.cleanup}.\nService: ${receipt.service}\n${receipt.error ? `${receipt.error}\n` : ""}\nstdout${receipt.stdoutTruncated ? " (truncated)" : ""}:\n${receipt.stdout}\nstderr${receipt.stderrTruncated ? " (truncated)" : ""}:\n${receipt.stderr}`
}
