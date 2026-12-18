import { join } from "node:path"
import { quotePosixShellArg } from "./shell-patterns.ts"

/** Add verified identity responses to a fake gh executable without changing its business responses. */
export function githubIdentityShellFixture(login = "fixture", email = "test@example.com"): string {
  const status = quotePosixShellArg(JSON.stringify({ hosts: { "github.com": [{ login }] } }))
  const profile = quotePosixShellArg(JSON.stringify({ login, id: 1 }))
  const emails = quotePosixShellArg(JSON.stringify([[{ email, verified: true }]]))
  return `
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then printf '%s\\n' ${status}; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then printf '%s\\n' 'fixture-credential'; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "--hostname" ]; then
  case "$4" in
    user) printf '%s\\n' ${profile}; exit 0 ;;
    user/emails*) printf '%s\\n' ${emails}; exit 0 ;;
  esac
fi
`
}

function repositoryGrant(url: URL, method = "GET") {
  if (url.origin !== "https://api.github.com" || method !== "GET") return undefined
  const repo = url.pathname.match(/^\/repos\/([\w.-]+)\/([\w.-]+)$/)
  if (!repo) return undefined
  return Response.json({
    full_name: `${repo[1]}/${repo[2]}`,
    owner: { login: repo[1], type: "User", id: 1 },
    permissions: { pull: true, push: true, triage: true },
  })
}

/** Restrict a test's GitHub traffic to fixture responses, while preserving loopback daemon calls. */
export function installGithubFetchFixture(
  login = "fixture",
  email = "test@example.com",
  respond?: (url: URL, init?: RequestInit) => Response | undefined | Promise<Response | undefined>
): () => void {
  const original = globalThis.fetch
  const fixture = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return original(input, init)
    const custom = await respond?.(url, init)
    if (custom) return custom
    const endpoint = url.origin === "https://api.github.com" ? url.pathname : undefined
    if (endpoint === "/user") return Response.json({ login, id: 1 })
    if (endpoint === "/user/emails") return Response.json([{ email, verified: true }])
    const grant = repositoryGrant(url, init?.method)
    if (grant) return grant
    throw new Error("Unexpected GitHub fixture request")
  }
  globalThis.fetch = Object.assign(fixture, { preconnect: original.preconnect })
  return () => {
    globalThis.fetch = original
  }
}

export async function writeGithubFetchPreload(
  dir: string,
  login = "fixture",
  email = "test@example.com",
  respond = "undefined"
): Promise<string> {
  const path = join(dir, "github-fetch-fixture.ts")
  await Bun.write(
    path,
    `import { appendFileSync, existsSync } from "node:fs"
    import { installGithubFetchFixture } from ${JSON.stringify(import.meta.path)}
    installGithubFetchFixture(${JSON.stringify(login)}, ${JSON.stringify(email)}, ${respond})`
  )
  return path
}
