import { type ApiFlags, apiMethod, parseApiFlags } from "./gh-api-flags.ts"
import { getRepoSlug, git, isGithubRepoSlug } from "./git-helpers.ts"
import {
  type GithubCredentials,
  type GithubReply,
  githubApiUrl,
  nextGithubPage,
  requestGithub,
} from "./github-http.ts"
import type { JsonLike } from "./schemas.ts"

type ApiPlan = { endpoint: string; flags: ApiFlags }

export function supportsGithubFilter(filter?: string): boolean {
  return filter === undefined || /^\.(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?$/.test(filter)
}

function supportsApiOutput(flags: ApiFlags): boolean {
  if (!supportsGithubFilter(flags.jq)) return false
  return !flags.slurp || (!!flags.paginate && !flags.include && !flags.jq)
}

function supportsApiRequest(endpoint: string, flags: ApiFlags): boolean {
  const method = apiMethod(flags)
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) return false
  if (flags.paginate && (endpoint === "graphql" || method !== "GET")) return false
  if (flags.input && ["GET", "HEAD"].includes(method)) return false
  // These endpoints use signed cross-origin downloads. Let gh handle the transfer from the start.
  return (
    !/\/(?:tarball|zipball)(?:[/?]|$)|\/actions\/(?:artifacts\/\d+\/zip|(?:runs|jobs)\/\d+\/logs)(?:[/?]|$)/.test(
      endpoint
    ) && !flags.header?.some((header) => /^accept:\s*application\/octet-stream/i.test(header))
  )
}

function simpleFields(flags: ApiFlags): boolean {
  const names = new Set<string>()
  for (const field of [...(flags.field ?? []), ...(flags["raw-field"] ?? [])]) {
    const key = field.slice(0, field.indexOf("="))
    if (!field.includes("=") || !/^[\w.-]+$/.test(key) || names.has(key)) return false
    names.add(key)
  }
  return !flags.field?.some((field) => {
    const value = field.slice(field.indexOf("=") + 1)
    return (
      value.startsWith("@") || (/^[+-]?\d+$/.test(value) && !Number.isSafeInteger(Number(value)))
    )
  })
}

/** Decide the entire execution path before sending a request or consuming stdin. */
export function nativeApiPlan(args: string[]): ApiPlan | null {
  if (args[0] !== "api") return null
  try {
    const { values: flags, positionals } = parseApiFlags(args.slice(1))
    if (positionals.length !== 1 || !simpleFields(flags) || !supportsApiOutput(flags)) return null
    if (!supportsApiRequest(positionals[0]!, flags)) return null
    return { endpoint: positionals[0]!, flags }
  } catch {
    return null
  }
}

export async function currentGithubRepo(
  cwd: string,
  override = process.env.GH_REPO
): Promise<string> {
  const repo = override?.split("/").slice(-2).join("/") ?? (await getRepoSlug(cwd))
  if (!repo || !isGithubRepoSlug(repo))
    throw new Error("Cannot determine the GitHub repository from this checkout.")
  return repo
}

async function expandPlaceholders(value: string, cwd: string, encode: boolean): Promise<string> {
  const replace = (part: string) => (encode ? encodeURIComponent(part) : part)
  let result = value
  if (/\{(?:owner|repo)\}|:(?:owner|repo)\b/.test(result)) {
    const [owner, repo] = (await currentGithubRepo(cwd)).split("/")
    result = result
      .replace(/\{owner\}|:owner\b/g, () => replace(owner!))
      .replace(/\{repo\}|:repo\b/g, () => replace(repo!))
  }
  if (/\{branch\}|:branch\b/.test(result)) {
    const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd)
    if (!branch) throw new Error("Cannot determine the Git branch.")
    result = result.replace(/\{branch\}|:branch\b/g, () => replace(branch))
  }
  return result
}

function typedField(value: string): string | number | boolean | null {
  if (value === "true" || value === "false") return value === "true"
  if (value === "null") return null
  return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : value
}

async function requestFields(flags: ApiFlags, cwd: string) {
  const entries: Array<[string, ReturnType<typeof typedField>]> = []
  for (const [typed, fields] of [
    [false, flags["raw-field"]],
    [true, flags.field],
  ] as const) {
    for (const pair of fields ?? []) {
      const index = pair.indexOf("=")
      const value = pair.slice(index + 1)
      entries.push([
        pair.slice(0, index),
        typed ? typedField(await expandPlaceholders(value, cwd, false)) : value,
      ])
    }
  }
  return Object.fromEntries(entries)
}

function customHeaders(flags: ApiFlags): Headers {
  const headers = new Headers()
  for (const header of flags.header ?? []) {
    const i = header.indexOf(":")
    if (i < 1) throw new Error("Expected a GitHub header in name:value format.")
    headers.append(header.slice(0, i).trim(), header.slice(i + 1).trim())
  }
  return headers
}

async function prepareApiRequest(plan: ApiPlan, credentials: GithubCredentials, cwd: string) {
  const { flags } = plan
  const endpoint = await expandPlaceholders(plan.endpoint, cwd, true)
  const url = githubApiUrl(credentials.host, endpoint)
  const fields = await requestFields(flags, cwd)
  const method = apiMethod(flags)
  const headers = customHeaders(flags)
  let body: BodyInit | undefined
  if (["GET", "HEAD"].includes(method) || flags.input) {
    for (const [name, value] of Object.entries(fields)) url.searchParams.append(name, String(value))
  } else if (Object.keys(fields).length) {
    const { query, operationName, ...variables } = fields
    body = JSON.stringify(endpoint === "graphql" ? { query, operationName, variables } : fields)
  }
  if (flags.input)
    body = flags.input === "-" ? await Bun.stdin.bytes() : await Bun.file(flags.input).bytes()
  if (body !== undefined && !headers.has("content-type"))
    headers.set("content-type", "application/json")
  return { endpoint: url.href, request: { method, headers, body } }
}

function printHeaders(reply: GithubReply): void {
  const { response } = reply
  process.stdout.write(`HTTP/1.1 ${response.status} ${response.statusText}\r\n`)
  for (const [name, value] of response.headers) process.stdout.write(`${name}: ${value}\r\n`)
  process.stdout.write("\r\n")
}

function selectField(value: JsonLike, key: string): JsonLike {
  if (value === null) return null
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(`Cannot select field ${key} from a non-object JSON value.`)
  return Object.hasOwn(value, key) ? value[key]! : null
}

export function selectGithubJson(value: JsonLike, filter?: string): JsonLike {
  const path = filter?.slice(1).split(".").filter(Boolean) ?? []
  return path.reduce(selectField, value)
}

export function printGithubJson(value: JsonLike, filter?: string): void {
  const selected = selectGithubJson(value, filter)
  const output =
    filter && typeof selected === "string"
      ? selected
      : JSON.stringify(selected, null, process.stdout.isTTY ? 2 : 0)
  process.stdout.write(`${output}\n`)
}

function printRawPage(reply: GithubReply, flags: ApiFlags): boolean {
  return !!reply.error || (!flags.jq && (!flags.paginate || !!flags.include))
}

function renderPage(reply: GithubReply, flags: ApiFlags, pages: JsonLike[]): void {
  if (flags.include) printHeaders(reply)
  if (flags.silent || !reply.bytes.length) return
  if (printRawPage(reply, flags)) {
    process.stdout.write(reply.bytes)
    return
  }
  const value: JsonLike = JSON.parse(new TextDecoder().decode(reply.bytes))
  if (flags.jq) printGithubJson(value, flags.jq)
  else if (flags.slurp || Array.isArray(value)) pages.push(value)
  else process.stdout.write(reply.bytes)
}

async function fetchApiPages(
  plan: ApiPlan,
  credentials: GithubCredentials,
  cwd: string,
  signal?: AbortSignal
): Promise<GithubReply[]> {
  const { endpoint, request } = await prepareApiRequest(plan, credentials, cwd)
  const seen = new Set<string>()
  const replies: GithubReply[] = []
  let next: string | undefined = endpoint
  while (next) {
    if (seen.has(next)) throw new Error("GitHub returned a repeated pagination link.")
    seen.add(next)
    const reply = await requestGithub(credentials, next, { ...request, signal })
    replies.push(reply)
    if (reply.error) break
    next = plan.flags.paginate ? nextGithubPage(reply) : undefined
  }
  return replies
}

/** Return JSON directly to daemon callers, without rendering headers or writing to stdout. */
export async function readNativeApi(
  plan: ApiPlan,
  credentials: GithubCredentials,
  cwd: string,
  signal: AbortSignal
): Promise<JsonLike> {
  const replies = await fetchApiPages(plan, credentials, cwd, signal)
  if (plan.flags.silent || replies.some((reply) => reply.error || !reply.bytes.length)) return null
  const pages = replies.map((reply) =>
    selectGithubJson(JSON.parse(new TextDecoder().decode(reply.bytes)), plan.flags.jq)
  )
  if (plan.flags.slurp) return pages
  if (pages.length === 1) return pages[0]!
  return pages.flat()
}

export async function runNativeApi(
  plan: ApiPlan,
  credentials: GithubCredentials,
  cwd: string
): Promise<void> {
  const replies = await fetchApiPages(plan, credentials, cwd)
  const pages: JsonLike[] = []
  for (const reply of replies) {
    renderPage(reply, plan.flags, pages)
    if (reply.error) throw new Error(reply.error)
  }
  if (pages.length) printGithubJson(plan.flags.slurp ? pages : pages.flat())
}
