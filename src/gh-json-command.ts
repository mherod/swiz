import { parseArgs } from "node:util"
import { currentGithubRepo, printGithubJson, supportsGithubFilter } from "./gh-api-command.ts"
import { type GithubCredentials, requestGithub } from "./github-http.ts"
import type { JsonLike } from "./schemas.ts"

const fields = {
  repo: new Set([
    "id",
    "name",
    "nameWithOwner",
    "description",
    "url",
    "isPrivate",
    "isFork",
    "isArchived",
    "visibility",
    "createdAt",
    "updatedAt",
    "defaultBranchRef",
  ]),
  issue: new Set([
    "id",
    "number",
    "title",
    "body",
    "state",
    "url",
    "createdAt",
    "updatedAt",
    "closedAt",
    "closed",
  ]),
  pr: new Set([
    "id",
    "number",
    "title",
    "body",
    "state",
    "url",
    "createdAt",
    "updatedAt",
    "closedAt",
    "mergedAt",
    "isDraft",
    "headRefName",
    "baseRefName",
    "headRefOid",
    "baseRefOid",
    "additions",
    "deletions",
    "changedFiles",
    "mergeable",
    "mergeStateStatus",
  ]),
}
type Subject = keyof typeof fields

function readFlags(args: string[], list: boolean, pr: boolean) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "string" },
      repo: { type: "string", short: "R" },
      jq: { type: "string", short: "q" },
      ...(list &&
        ({
          limit: { type: "string", short: "L" },
          state: { type: "string", short: "s" },
        } as const)),
      ...(list &&
        pr &&
        ({ head: { type: "string", short: "H" }, base: { type: "string", short: "B" } } as const)),
    },
  })
}

function statesFor(subject: Subject, state: string): string[] | undefined {
  const closed = subject === "pr" ? ["CLOSED", "MERGED"] : ["CLOSED"]
  if (state === "open") return ["OPEN"]
  if (state === "closed") return closed
  if (state === "all") return ["OPEN", ...closed]
  return state === "merged" && subject === "pr" ? ["MERGED"] : undefined
}

function repoArgument(value?: string): boolean {
  return value === undefined || /^(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+$/.test(value)
}

function recordNumber(value: string | undefined): number | null {
  const number = Number(value)
  return /^[1-9]\d*$/.test(value ?? "") && Number.isSafeInteger(number) ? number : null
}

function recordTarget(subject: Subject, list: boolean, positionals: string[], repo?: string) {
  if (positionals.length > (list ? 0 : 1)) return null
  if (subject === "repo") {
    if (repo || (positionals[0] && !/^[\w.-]+\/[\w.-]+$/.test(positionals[0]))) return null
    return { repo: positionals[0], number: 0 }
  }
  if (!repoArgument(repo)) return null
  if (list) return { repo, number: 0 }
  const number = recordNumber(positionals[0])
  return number === null ? null : { repo, number }
}

function listOptions(subject: Subject, values: ReturnType<typeof readFlags>["values"]) {
  const limit = Number(values.limit ?? 30)
  const states = statesFor(subject, String(values.state ?? "open"))
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !states) return null
  return { limit, states, head: values.head, base: values.base }
}

function parseJsonPlan(subject: Subject, action: string, args: string[]) {
  const list = action === "list"
  if (action !== "view" && !(list && subject !== "repo")) return null
  const { values, positionals } = readFlags(args, list, subject === "pr")
  const columns = values.json?.split(",")
  if (!columns || !columns.every((column) => fields[subject].has(column))) return null
  const target = recordTarget(subject, list, positionals, values.repo)
  const options = listOptions(subject, values)
  if (!target || !options || !supportsGithubFilter(values.jq)) return null
  return { subject, list, columns, jq: values.jq, ...target, ...options }
}

export function nativeJsonPlan(
  args: string[]
): NonNullable<ReturnType<typeof parseJsonPlan>> | null {
  const subject = args[0]
  if (subject !== "repo" && subject !== "issue" && subject !== "pr") return null
  try {
    return parseJsonPlan(subject, args[1] ?? "", args.slice(2))
  } catch {
    return null
  }
}

type JsonPlan = NonNullable<ReturnType<typeof nativeJsonPlan>>

function githubSelection(plan: JsonPlan) {
  const columns = plan.columns
    .map((field) => (field === "defaultBranchRef" ? "defaultBranchRef { name }" : field))
    .join(" ")
  if (plan.subject === "repo") return { parameters: "", selection: columns, variables: {} }
  const pr = plan.subject === "pr"
  const noun = pr ? "pullRequest" : "issue"
  if (!plan.list)
    return {
      parameters: ", $number: Int!",
      selection: `result: ${noun}(number: $number) { ${columns} }`,
      variables: { number: plan.number },
    }
  const filters = pr ? ", headRefName: $head, baseRefName: $base" : ""
  return {
    parameters: `, $limit: Int!, $states: [${pr ? "PullRequestState" : "IssueState"}!]!${pr ? ", $head: String, $base: String" : ""}`,
    selection: `result: ${noun}s(first: $limit, states: $states${filters}, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${columns} } }`,
    variables: {
      limit: plan.limit,
      states: plan.states,
      ...(pr && { head: plan.head, base: plan.base }),
    },
  }
}

export async function fetchNativeJson(
  plan: JsonPlan,
  credentials: GithubCredentials,
  cwd: string,
  signal?: AbortSignal
): Promise<JsonLike> {
  const [owner, name] = (await currentGithubRepo(cwd, plan.repo)).split("/")
  const { parameters, selection, variables } = githubSelection(plan)
  const query = `query($owner: String!, $name: String!${parameters}) { repository(owner: $owner, name: $name) { ${selection} } }`
  const reply = await requestGithub(credentials, "graphql", {
    signal,
    method: "POST",
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({ query, variables: { owner, name, ...variables } }),
  })
  if (reply.error) throw new Error(reply.error)
  const repo = JSON.parse(new TextDecoder().decode(reply.bytes)).data?.repository
  const result = plan.subject === "repo" ? repo : plan.list ? repo?.result?.nodes : repo?.result
  if (result == null) throw new Error("GitHub could not find the requested repository or record.")
  return result
}

export async function runNativeJson(
  plan: JsonPlan,
  credentials: GithubCredentials,
  cwd: string
): Promise<void> {
  printGithubJson(await fetchNativeJson(plan, credentials, cwd), plan.jq)
}
