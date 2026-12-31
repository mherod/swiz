/** Read literal GitHub calls and their results as data. Never run code from a transcript. */
import { z } from "zod"
import type { parseAssistantToolBlocks } from "../transcript-summary.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { codexToolCallSites } from "../utils/shell-patterns.ts"

export type ToolBlock = ReturnType<typeof parseAssistantToolBlocks>[number]
type Data = Record<string, unknown>
export interface GithubCall {
  name: string
  input: Data
}
const record = z.record(z.string(), z.unknown())
const chunks = z.array(z.object({ type: z.enum(["text", "input_text"]), text: z.string() }))

/** A completed exec cell can contain a status header and a separate JSON text block. */
function unwrapOutput(raw: unknown): unknown {
  if (typeof raw === "string") {
    const body = raw.replace(/^Script completed\r?\nWall time [^\n]*\nOutput:\s*/, "").trim()
    return tryParseJsonLine(body) ?? body
  }
  const parts = chunks.safeParse(raw).data
  if (!parts) return raw
  const values = parts.filter(
    (part) => !/^Script completed\r?\nWall time [^\n]*\nOutput:\s*$/.test(part.text)
  )
  return values.length === 1 ? unwrapOutput(values[0]!.text) : undefined
}

export function githubReply(text: string): unknown {
  const value = unwrapOutput(tryParseJsonLine(text) ?? text)
  const response = record.safeParse(value).data
  if (!response) return value
  if (response.isError || response.error) return undefined
  if (response.structuredContent) return response.structuredContent
  return Array.isArray(response.content) ? unwrapOutput(response.content) : response
}

/** Only a single awaited call whose own result is displayed can account for the output. */
function returnsCall(tokens: string[], start: number, end: number): boolean {
  const prefix = tokens.slice(0, start).join(" ")
  const suffix = tokens.slice(end).join(" ").replace(/ ?;$/, "")
  if (prefix === "text ( await") return suffix === ")"
  if (prefix === "text ( ( await") return suffix === ") . structuredContent )"
  const name = /^(?:const|let|var) (\w+) = await$/.exec(prefix)?.[1]
  if (!name) return false
  const printed = suffix.replace(/^; /, "")
  return printed === `text ( ${name} )` || printed === `text ( ${name} . structuredContent )`
}

function nestedConnector(code: string): GithubCall | undefined {
  const { tokens, calls } = codexToolCallSites(code)
  const call = calls[0]
  if (calls.length !== 1 || !call || tokens[call.argument] !== "{") return undefined
  const end = tokens.lastIndexOf("}")
  const start = tokens.indexOf("tools")
  if (tokens[end + 1] !== ")" || !returnsCall(tokens, start, end + 2)) return undefined
  try {
    const args = record.safeParse(Bun.JSON5.parse(tokens.slice(call.argument, end + 1).join(" ")))
    return args.success ? { name: call.name, input: args.data } : undefined
  } catch {
    return undefined
  }
}

export function connectorCall(block: ToolBlock): GithubCall | undefined {
  const { name = "", input = {} } = block
  if (name.startsWith("mcp__")) return { name, input }
  if (name !== "exec" && name !== "functions.exec") return undefined
  const code = input.code ?? input.input
  return typeof code === "string" && code.includes("github_") ? nestedConnector(code) : undefined
}
