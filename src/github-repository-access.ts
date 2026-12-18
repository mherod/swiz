import { z } from "zod"
import { type ApiFlags, apiMethod, githubApiTarget, isGithubReadQuery } from "./gh-api-flags.ts"
import { isGithubRepoSlug, parseRemoteUrl } from "./git/remote-url.ts"
import type { IdentityOptions, IdentityRunner } from "./github-identity.ts"

export type GithubPermission = "pull" | "triage" | "push" | "admin"

export class GithubRepositoryAccessError extends Error {}

export interface RepositoryAccess {
  slug: string
  permission: GithubPermission
  login?: string
}

const loginPattern = /^[a-z\d][a-z\d-]*$/i

export function accountArgument(args: string[]): { args: string[]; account?: string } {
  if (args[0] !== "--account") return { args }
  if (!loginPattern.test(args[1] ?? "") || args[2] === "--account")
    throw new Error("Expected one GitHub login after --account.")
  return { account: args[1], args: args.slice(2) }
}

/** Extract a command's repository operand, never a URL in an issue body or a filter. */
export function repositoryOperand(args: string[]): string | undefined {
  const [command = "", action = "", value] = args
  if (!value || value.startsWith("-")) return undefined
  if (command === "repo" && /^(?:view|clone|delete|edit|fork|sync|archive|unarchive)$/.test(action))
    return value
  if (["pr", "issue", "run"].includes(command) && value.startsWith("https://")) {
    const url = new URL(value)
    url.pathname = url.pathname.split("/").slice(0, 3).join("/")
    url.search = ""
    url.hash = ""
    return url.href
  }
  return undefined
}

function requiredPermission(args: string[]): GithubPermission {
  const [command = "", action = ""] = args
  if (["", "--identity", "--preflight"].includes(command) || isGithubReadQuery(args)) return "pull"
  if (command === "api") return apiPermission(args)
  if (command === "repo" && /^(?:delete|edit|archive|unarchive)$/.test(action)) return "admin"
  if (["pr", "issue"].includes(command)) return recordPermission(command, action, args)
  if (/^(?:clone|fork|status|view|list|diff|checks|watch|download|checkout|search)$/.test(action))
    return "pull"
  return "push"
}

function recordPermission(command: string, action: string, args: string[]): GithubPermission {
  if (command === "issue" && action === "delete") return "admin"
  if (/^(?:merge|ready|update-branch|lock|unlock|transfer|pin|unpin)$/.test(action)) return "push"
  if (action === "edit" && args.some((arg) => /^--(?:add-|remove-|milestone)/.test(arg)))
    return "triage"
  // Readers can submit issues and pull requests, including from forks.
  return "pull"
}

function apiPermission(args: string[]): GithubPermission {
  const api = githubApiTarget(args)
  if (!api) return "push"
  const { endpoint, flags } = api
  if (apiMethod(flags) === "HEAD") return "pull"
  if (endpoint === "graphql" && !args.some((arg) => /\bmutation\b/.test(arg))) return "pull"
  if (/\/issues\/\d+\/(?:labels|assignees|lock)\b/.test(endpoint)) return "triage"
  if (/\/repos\/[^/]+\/[^/]+(?:\/settings)?$/.test(`/${endpoint}`)) return "admin"
  if (apiMethod(flags) === "POST" && /\/(?:issues|pulls|comments)$/.test(endpoint)) return "pull"
  return "push"
}

function slugOf(value: string): string {
  const slug = parseRemoteUrl(value)?.slug ?? value.replace(/^[\w.-]+\/(?=[\w.-]+\/[\w.-]+$)/, "")
  if (!isGithubRepoSlug(slug)) throw new Error("Cannot verify the GitHub repository name.")
  return slug
}

function graphRepository(flags: ApiFlags): string | undefined {
  const fields = new Map<string, string>()
  for (const field of [...(flags.field ?? []), ...(flags["raw-field"] ?? [])]) {
    const match = /^(owner|repo|name)=(.+)$/.exec(field)
    if (match) fields.set(match[1]!, match[2]!)
  }
  const name = fields.get("name") ?? fields.get("repo")
  const owner = fields.get("owner")
  return owner && name ? `${owner}/${name}` : undefined
}

function apiRepository(args: string[], base?: string): string | undefined {
  const api = githubApiTarget(args)
  if (!api) return undefined
  const path = api.endpoint.split("?")[0]!.replace(/^https:\/\/[^/]+(?:\/api\/v3)?\//, "")
  const target =
    path === "graphql" ? graphRepository(api.flags) : path.match(/^\/?repos\/(.*)/)?.[1]
  if (!target) return undefined
  const [owner, name] = target.split("/")
  const [currentOwner, currentRepo] = base ? slugOf(base).split("/") : []
  const slug = [
    ["{owner}", ":owner"].includes(owner!) ? currentOwner : owner,
    ["{repo}", ":repo"].includes(name!) ? currentRepo : name,
  ].join("/")
  if (!isGithubRepoSlug(slug)) throw new Error("Cannot verify the GitHub API repository.")
  return slug
}

/** Ignore a global, unqualified credential.username. Preserve Git's URL matching rules. */
async function scopedUsername(url: string, options: IdentityOptions, run: IdentityRunner) {
  const result = await run(
    [
      "git",
      ...(options.gitArgs ?? []),
      "-c",
      "credential.username=",
      "config",
      "--get-urlmatch",
      "credential.username",
      url,
    ],
    { cwd: options.cwd, env: options.env ?? process.env, signal: options.signal }
  )
  if (
    result.timedOut ||
    result.aborted ||
    (result.exitCode !== 0 && (result.exitCode !== 1 || result.stderr))
  )
    throw new Error("Could not verify the repository credential username.")
  return result.stdout.trim().toLowerCase()
}

function selectedLogin(pins: string[], account?: string) {
  const choices = new Set([...pins, account?.toLowerCase()].filter(Boolean))
  const login = choices.values().next().value
  if (choices.size > 1 || (login && !loginPattern.test(login)))
    throw new Error("Invalid or conflicting GitHub account choices for the repository.")
  return login
}

export async function repositoryAccess(
  host: string,
  args: string[],
  base: string | undefined,
  options: IdentityOptions,
  run: IdentityRunner
): Promise<RepositoryAccess | undefined> {
  const slug = apiRepository(args, base) ?? (base && slugOf(base))
  if (!slug) {
    if (options.account) throw new Error("An explicit account requires a GitHub repository.")
    return undefined
  }
  const url = `https://${host}/${slug}`
  const urls = base?.startsWith("https://") && slugOf(base) === slug ? [base] : [url, `${url}.git`]
  const pins = await Promise.all(urls.map((value) => scopedUsername(value, options, run)))
  const login = selectedLogin(pins, options.account)
  return { slug, login, permission: options.permission ?? requiredPermission(args) }
}

const repoSchema = z.object({
  full_name: z.string(),
  owner: z.object({ login: z.string(), type: z.string().optional(), id: z.number().optional() }),
  permissions: z.object({
    admin: z.boolean().optional(),
    triage: z.boolean().optional(),
    push: z.boolean().optional(),
    pull: z.boolean(),
  }),
})

function verifiedMetadata(target: RepositoryAccess, output: string) {
  try {
    const repo = repoSchema.parse(JSON.parse(output))
    const slug = target.slug.toLowerCase()
    const sameOwner = repo.owner.login.toLowerCase() === slug.split("/")[0]
    if (repo.full_name.toLowerCase() === slug && sameOwner) return repo
  } catch {
    // Never include a response body in an authentication diagnostic.
  }
  throw new GithubRepositoryAccessError(`Could not verify repository metadata for ${target.slug}.`)
}

/** Only rank verified grants on the exact repository. A redirect may have changed the slug. */
export function repositoryRank(
  target: RepositoryAccess,
  login: string,
  output: string,
  userId?: number
): number | undefined {
  const { owner, permissions } = verifiedMetadata(target, output)
  const personal = owner.type === "User" && owner.login.toLowerCase() === login.toLowerCase()
  if (personal && userId !== undefined && owner.id !== userId)
    throw new GithubRepositoryAccessError(`Cannot verify the owner of ${target.slug}.`)
  if (permissions[target.permission] === undefined)
    throw new GithubRepositoryAccessError(
      `Could not verify ${target.permission} access to ${target.slug}.`
    )
  if (!permissions.pull || !permissions[target.permission]) return undefined
  return Number(personal)
}
