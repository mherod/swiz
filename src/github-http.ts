import { getCACertificates } from "node:tls"
import { abortGhCall, recordGhIncident, reserveGhCall } from "./gh-call-window.ts"
import { acquireGhSlot, observeGhRateLimitHeaders } from "./gh-rate-limit.ts"
import { observeGithubResponse, parseRetryAfter } from "./gh-response.ts"
import {
  GithubConnectionError,
  GithubIncidentError,
  GithubTimeoutError,
  noteGithubIncident,
} from "./github-incident.ts"
import { proxyResponseError, transportNetworkError } from "./github-network.ts"

export { GithubConnectionError, GithubIncidentError, GithubTimeoutError }

const trustVariables = [
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
  "BUN_CONFIG_CA",
  "BUN_CONFIG_CA_FILE",
]

/** Git may start the credential helper outside both the shell and launchd.
 * Include macOS trust on the first request while respecting explicit CA choices. */
export function githubTlsOptions(
  runtime: Pick<NodeJS.Process, "platform" | "env" | "execArgv"> = process,
  readRoots: (source: "default" | "system") => string[] = getCACertificates
): { rejectUnauthorized: true; ca?: string[] } {
  const verified = { rejectUnauthorized: true } as const
  const { platform, env, execArgv } = runtime
  if (platform !== "darwin" || trustVariables.some((key) => env[key] !== undefined)) return verified
  const flags = [...execArgv, env.NODE_OPTIONS, env.BUN_OPTIONS].join(" ")
  if (/(?:^|\s)--use-(?:system|openssl|bundled)-ca(?:\s|$)/.test(flags)) return verified
  try {
    const roots = new Set(readRoots("default"))
    const initial = roots.size
    for (const root of readRoots("system")) roots.add(root)
    if (roots.size > initial) return { ...verified, ca: [...roots] }
  } catch {
    // Leave the runtime trust store intact if system roots cannot be enumerated.
  }
  return verified
}

let githubTls: ReturnType<typeof githubTlsOptions> | undefined

function requestTlsOptions() {
  githubTls ??= githubTlsOptions()
  return githubTls
}

export interface GithubCredentials {
  host: string
  token: string
}

export interface GithubRequest {
  method?: string
  headers?: Headers
  body?: BodyInit
  signal?: AbortSignal
  timeoutMs?: number
  onStart?: () => void
  /** Parallel probes in one identity check coalesce their timeouts here. */
  onTimeout?: () => never
}

export interface GithubReply {
  url: URL
  response: Response
  bytes: Uint8Array<ArrayBuffer>
  error?: string
}

function apiBase(host: string) {
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || host.includes(".."))
    throw new Error("Invalid GitHub hostname.")
  const cloud = host === "github.com" || host.endsWith(".ghe.com")
  const base = new URL(cloud ? `https://api.${host}/` : `https://${host}/api/v3/`)
  return { base, graphql: cloud ? "/graphql" : "/api/graphql" }
}

export function githubApiUrl(host: string, endpoint: string): URL {
  const { base, graphql } = apiBase(host)
  if (endpoint === "graphql") return new URL(graphql, base)
  if (/^[\\/]{2}|\\|[\r\n]/.test(endpoint)) throw new Error("Invalid GitHub API endpoint.")
  const url = new URL(endpoint.replace(/^\//, ""), base)
  if (url.origin !== base.origin || url.username || url.password || url.hash)
    throw new Error("GitHub API requests must stay on the verified HTTPS origin.")
  if (!url.pathname.startsWith(base.pathname) && url.pathname !== graphql)
    throw new Error("GitHub Enterprise API requests must stay under its API path.")
  return url
}

function requestHeaders(token: string, extra?: Headers): Headers {
  if (!token) throw new Error("A verified GitHub credential is required.")
  const headers = new Headers(extra)
  for (const name of [
    "authorization",
    "proxy-authorization",
    "host",
    "content-length",
    "transfer-encoding",
  ])
    if (headers.has(name)) throw new Error(`Cannot override the ${name} header on GitHub requests.`)
  headers.set("authorization", `Bearer ${token}`)
  if (!headers.has("accept")) headers.set("accept", "application/vnd.github+json")
  if (!headers.has("user-agent")) headers.set("user-agent", "swiz")
  return headers
}

function timeout(request: GithubRequest): never {
  if (request.onTimeout) return request.onTimeout()
  if (recordGhIncident("GitHub request timeout", false)) abortGhCall()
  const error = new GithubTimeoutError("The GitHub API request timed out.")
  noteGithubIncident(error)
  throw error
}

function transportTimedOut(error: Error): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return error.name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT"
}

function requestFailure(request: GithubRequest, signal: AbortSignal, error: Error): never {
  if (request.signal?.aborted && request.signal.reason?.name !== "TimeoutError")
    request.signal.throwIfAborted()
  const networkError = transportNetworkError(error)
  if (networkError) throw networkError
  if (signal.aborted || transportTimedOut(error)) return timeout(request)
  if (recordGhIncident("GitHub connection failure", false)) abortGhCall()
  const unavailable = new GithubConnectionError("Could not connect to the GitHub API.")
  noteGithubIncident(unavailable)
  throw unavailable
}

function responseError(response: Response, body: string, graphql: boolean): string | undefined {
  if (response.ok && !graphql) return undefined
  let message: string | undefined
  try {
    const json = JSON.parse(body)
    if (graphql && Array.isArray(json.errors) && json.errors.length)
      return (
        "GraphQL: " +
        json.errors
          .map((error: { message?: string }) => error?.message ?? "Request failed")
          .join("\n")
      )
    if (typeof json.message === "string") message = json.message
  } catch {
    // Some gateway failures have no JSON body.
  }
  return response.ok ? undefined : `HTTP ${response.status}: ${message ?? response.statusText}`
}

function inspectResponse(
  url: URL,
  response: Response,
  bytes: Uint8Array<ArrayBuffer>,
  request: GithubRequest
): GithubReply {
  const metadata = Object.fromEntries(response.headers)
  const graphql = ["/graphql", "/api/graphql"].includes(url.pathname)
  const body = !response.ok || graphql ? new TextDecoder().decode(bytes) : ""
  const error = responseError(response, body, graphql)
  if (
    request.onTimeout &&
    [408, 504].includes(response.status) &&
    !parseRetryAfter(metadata["retry-after"])
  )
    return timeout(request)
  observeGithubResponse({ status: response.status, headers: metadata, body }, !error, error)
  return { response, bytes, url, error }
}

async function fetchOnce(
  credentials: GithubCredentials,
  url: URL,
  request: GithubRequest
): Promise<GithubReply> {
  const headers = requestHeaders(credentials.token, request.headers)
  await acquireGhSlot({ skipBootstrap: true, signal: request.signal })
  request.signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(request.timeoutMs ?? 30_000)
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline
  reserveGhCall()
  request.onStart?.()
  const failed = (error: Error): never => requestFailure(request, signal, error)
  const response = await fetch(url, {
    tls: requestTlsOptions(),
    method: request.method,
    body: request.body,
    headers,
    signal,
    redirect: "manual",
  }).catch(failed)
  const networkError = proxyResponseError(response.status, response.headers.get("x-proxy-error"))
  if (networkError) {
    void response.body?.cancel().catch(() => {})
    request.signal?.throwIfAborted()
    throw networkError
  }
  const metadata = Object.fromEntries(response.headers)
  observeGhRateLimitHeaders(metadata)
  if ([410, 429].includes(response.status)) {
    void response.body?.cancel().catch(() => {})
    observeGithubResponse({ status: response.status, headers: metadata, body: "" }, false)
  }
  // Bun 1.3 can throw synchronously when an already-errored body is read.
  const bytes = await Promise.resolve()
    .then(() => response.bytes())
    .catch((error: Error) => {
      // The server already returned a client error. Its body only supplies more detail.
      if (
        response.status >= 400 &&
        response.status < 500 &&
        (!signal.aborted || signal.reason?.name === "TimeoutError")
      )
        return new Uint8Array()
      return failed(error)
    })
  return inspectResponse(url, response, bytes, request)
}

/** Never forward the selected credential to a different origin, including on redirects and Link headers. */
export async function requestGithub(
  credentials: GithubCredentials,
  endpoint: string,
  request: GithubRequest = {}
): Promise<GithubReply> {
  let url = githubApiUrl(credentials.host, endpoint)
  for (let redirects = 0; redirects <= 5; redirects++) {
    const reply = await fetchOnce(credentials, url, request)
    const location = reply.response.headers.get("location")
    if (!location || ![301, 302, 303, 307, 308].includes(reply.response.status)) return reply
    if (request.method && request.method !== "GET" && request.method !== "HEAD") return reply
    url = githubApiUrl(credentials.host, new URL(location, url).href)
  }
  throw new Error("Too many GitHub API redirects.")
}

export function nextGithubPage(reply: GithubReply): string | undefined {
  const link = reply.response.headers.get("link") ?? ""
  const next = /<([^>]+)>\s*;\s*rel="next"/i.exec(link)?.[1]
  return next ? new URL(next, reply.url).href : undefined
}
