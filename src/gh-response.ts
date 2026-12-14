import { abortGhCall, recordGhIncident } from "./gh-call-window.ts"
import { GithubIncidentError, noteGithubIncident } from "./github-incident.ts"
import { ghNetworkError, proxyResponseError } from "./github-network.ts"

export interface ParsedGhApiIncludeOutput {
  status: number | null
  headers: Record<string, string>
  body: string
}

function lastHttpHeaderStart(output: string): number {
  let lastIndex = -1
  for (const match of output.matchAll(/^HTTP\/\S+\s+\d{3}.*$/gm)) {
    lastIndex = match.index ?? -1
  }
  return lastIndex
}

export function parseGhApiIncludeOutput(output: string): ParsedGhApiIncludeOutput {
  const normalized = output.replace(/\r\n/g, "\n")
  const headerStart = lastHttpHeaderStart(normalized)
  if (headerStart < 0) return { status: null, headers: {}, body: output }

  const headerEnd = normalized.indexOf("\n\n", headerStart)
  if (headerEnd < 0) return { status: null, headers: {}, body: output }

  const headerBlock = normalized.slice(headerStart, headerEnd)
  const body = normalized.slice(headerEnd + 2)
  const [statusLine = "", ...headerLines] = headerBlock.split("\n")
  const status = Number(statusLine.match(/^HTTP\/\S+\s+(\d{3})/)?.[1]) || null
  const headers: Record<string, string> = {}

  for (const line of headerLines) {
    const separator = line.indexOf(":")
    if (separator < 0) continue
    const name = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (name) headers[name] = value
  }

  return { status, headers, body }
}

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null
  const until = /^\d+$/.test(value)
    ? now + Number(value) * 1000
    : /^[A-Za-z]{3}, [\d A-Za-z:]+ GMT$/.test(value)
      ? Date.parse(value)
      : NaN
  return Number.isSafeInteger(until) && until >= now ? until : null
}

interface GhResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

// gh emits both "HTTP 502: Bad Gateway" and "gh: Bad Gateway (HTTP 502)".
const HTTP_ERROR = /(?:^|\(|:\s+)HTTP(?:\/\d(?:\.\d)?)?\s+(\d{3})(?=[:)\s]|$)/im
const QUOTA =
  /\b(?:(?:primary|secondary) rate limit|(?:API |GraphQL )?rate limit (?:was )?(?:exceeded|reached)|abuse detection mechanism|RATE_LIMITED)\b/i
const TRANSPORT =
  /(?:^|:\s*)(?:error connecting to [\w.-]+|dial tcp\b|(?:Get|Post|Put|Patch|Delete|Head) "https?:\/\/[^"]+": [^\n]*(?:connection reset|connection refused|no such host|network is unreachable|EOF)\b)/im
const TRANSPORT_TIMEOUT =
  /(?:^|:\s*)(?:(?:Get|Post|Put|Patch|Delete|Head) "https?:\/\/[^"]+": [^\n]*(?:timeout|deadline exceeded)|dial tcp\b[^\n]*i\/o timeout|net\/http: TLS handshake timeout)\b/im
const GRAPHQL_INCIDENT =
  /(?:^|:\s*)GraphQL:\s*(?:Something went wrong while executing your query|Service Unavailable|Internal Server Error)\b/im

/** Only trust leading headers from gh api --include. A response body can contain arbitrary text. */
function leadingHeaders(stdout: string): ParsedGhApiIncludeOutput {
  const end = /\r?\n\r?\n/.exec(stdout)
  if (!end || !/^HTTP\/\S+\s+\d{3}\b/.test(stdout)) return { status: null, headers: {}, body: "" }
  const start = end.index + end[0].length
  return { ...parseGhApiIncludeOutput(stdout.slice(0, start)), body: stdout.slice(start) }
}

function apiErrorMessage(body: string): string {
  if (!body.startsWith("{") || body.length > 16_384) return ""
  try {
    const error = JSON.parse(body)
    if (typeof error.message === "string") return error.message
    if (
      Array.isArray(error.errors) &&
      error.errors.some(
        (item: { type?: string; extensions?: { code?: string } } | null) =>
          item?.type === "RATE_LIMITED" || item?.extensions?.code === "RATE_LIMITED"
      )
    )
      return "RATE_LIMITED"
  } catch {
    // A gh --jq filter may have transformed the body.
  }
  return ""
}

function retryDeadline(headers: Record<string, string>): number {
  const reset =
    headers["x-ratelimit-remaining"] === "0" ? Number(headers["x-ratelimit-reset"]) * 1000 : 0
  return Math.max(
    parseRetryAfter(headers["retry-after"]) ?? 0,
    Number.isSafeInteger(reset) ? reset : 0
  )
}

function isQuotaFailure(
  status: number | null,
  detail: string,
  headers: Record<string, string>
): boolean {
  if (status !== null && status !== 403 && status !== 200) return false
  if (QUOTA.test(detail)) return true
  return (
    status === 403 &&
    (headers["x-ratelimit-remaining"] === "0" || parseRetryAfter(headers["retry-after"]) !== null)
  )
}

function transientFailure(status: number | null, detail: string) {
  if (status !== null) {
    if (status === 408 || (status >= 500 && status < 600))
      return { reason: `HTTP ${status}`, immediate: false }
    if (status !== 200) return null
  } else if (TRANSPORT.test(detail) || TRANSPORT_TIMEOUT.test(detail)) {
    return { reason: "GitHub connection failure", immediate: false }
  }
  if (GRAPHQL_INCIDENT.test(detail))
    return { reason: "GitHub GraphQL server failure", immediate: false }
  return null
}

function networkFailure(response: ParsedGhApiIncludeOutput, stderr: string) {
  const code = response.status ?? (Number(HTTP_ERROR.exec(stderr)?.[1]) || null)
  return (
    proxyResponseError(code, response.headers["x-proxy-error"]) ??
    (code === null ? ghNetworkError(stderr) : undefined)
  )
}

function failureSignal(response: ParsedGhApiIncludeOutput, stderr: string) {
  const { status, headers, body } = response
  const code = status ?? (Number(HTTP_ERROR.exec(stderr)?.[1]) || null)
  if (code === 429 || code === 410) return { reason: `HTTP ${code}`, immediate: true }
  const detail = status === 403 || status === 200 ? `${stderr}\n${apiErrorMessage(body)}` : stderr
  if (isQuotaFailure(code, detail, headers)) return { reason: "GitHub rate limit", immediate: true }
  return transientFailure(code, detail)
}

function isCompletedFailure(exitCode: number | null): boolean {
  return exitCode !== null && exitCode > 0 && exitCode < 128
}

/** A completed gh request can report its own deadline before our process watchdog fires. */
export function isGhRequestTimeout(result: GhResult): boolean {
  if (!isCompletedFailure(result.exitCode)) return false
  if (ghNetworkError(result.stderr)) return false
  const code = HTTP_ERROR.exec(result.stderr)?.[1]
  return code ? code === "408" || code === "504" : TRANSPORT_TIMEOUT.test(result.stderr)
}

/** True when a completed gh failure reflects a transient GitHub outage, timeout, or quota limit. */
export function isGithubTransientFailure(result: GhResult, includeHeaders = false): boolean {
  if (!isCompletedFailure(result.exitCode)) return false
  const response = leadingHeaders(includeHeaders ? result.stdout : "")
  if (networkFailure(response, result.stderr)) return false
  return failureSignal(response, result.stderr) !== null
}

/** Observe once per completed gh process, before fallbacks or mutation accounting. */
export function observeGhResult(result: GhResult, includeHeaders = false): void {
  if (result.exitCode !== 0 && !isCompletedFailure(result.exitCode)) return
  const response = leadingHeaders(includeHeaders ? result.stdout : "")
  if (result.exitCode !== 0) {
    const error = networkFailure(response, result.stderr)
    if (error) throw error
  }
  observeGithubResponse(response, result.exitCode === 0, result.stderr)
}

/** Use the same incident state for a native HTTP response and a completed CLI command. */
export function observeGithubResponse(
  response: ParsedGhApiIncludeOutput,
  success: boolean,
  detail = ""
): void {
  const retryAt = retryDeadline(response.headers)
  if (success) {
    // A successful write that consumes the last quota slot still succeeded.
    if (retryAt > Date.now() || response.headers["x-ratelimit-remaining"] === "0")
      recordGhIncident("GitHub rate limit", true, retryAt)
    return
  }
  const signal = failureSignal(response, detail)
  if (!signal) return
  noteGithubIncident(new GithubIncidentError(signal.reason))
  if (recordGhIncident(signal.reason, signal.immediate || retryAt > Date.now(), retryAt))
    abortGhCall()
}

export async function readGhResult(
  child: {
    stdout: ReadableStream<Uint8Array>
    stderr: ReadableStream<Uint8Array>
    exited: Promise<number>
    exitCode: number | null
  },
  includeHeaders = false,
  signal?: AbortSignal
): Promise<GhResult> {
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const result = { stdout, stderr, exitCode: child.exitCode }
  if (!signal?.aborted) observeGhResult(result, includeHeaders)
  return result
}
