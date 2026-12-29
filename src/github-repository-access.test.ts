import { describe, expect, spyOn, test } from "bun:test"
import {
  GithubIdentityResolver,
  githubIdentities,
  githubIdentityCacheKey,
  type IdentityRunner,
  verifyDirectGithubAccount,
} from "./github-identity.ts"
import type { SpawnWithTimeoutResult } from "./utils/process-utils.ts"

const result = (value: unknown, exitCode = 0): SpawnWithTimeoutResult => ({
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  exitCode,
  stderr: "",
  timedOut: false,
})

const logins = ["wren", "auk"]
const checkout = { cwd: "/checkout", env: {} }
type Access = "admin" | "push" | "pull" | "none" | "mismatch" | "wrong-id" | "timeout" | "denied"
type Grants = Record<string, Record<string, Access>>

function fixture(grants: Grants, signer = "auk") {
  const calls: string[] = []
  const pins = new Map<string, string>()
  const origin = Object.keys(grants)[0]!
  const run: IdentityRunner = async (args, { env }) => {
    if (args.includes("GIT_COMMITTER_IDENT"))
      return signer ? result(`A <${signer}@example.org> 1 +0000`) : result("", 1)
    if (args.includes("get-url")) return result(`https://github.com/${origin}.git`)
    if (args.includes("--get-urlmatch")) {
      const pin = pins.get(args.at(-1)!)
      return result(pin ?? "", pin ? 0 : 1)
    }
    if (args[2] === "status")
      return result({ hosts: { "github.com": logins.map((login) => ({ login })) } })
    if (args[2] === "token") return result(`fixture-${args.at(-1)}`)
    const login = env.GH_TOKEN?.slice("fixture-".length)
    if (!login || !logins.includes(login)) throw new Error("Unexpected test credential")
    const endpoint = args[4]!
    calls.push(`${login} ${endpoint}`)
    if (endpoint === "user") return result({ login, id: logins.indexOf(login) + 1 })
    if (endpoint.startsWith("user/emails"))
      return result([[{ email: `${login}@example.org`, verified: true }]])
    if (!endpoint.startsWith("repos/")) throw new Error("Unexpected probe")
    const slug = endpoint.slice(6)
    const permission = grants[slug]?.[login]
    if (!permission) return { ...result("", 1), stderr: "HTTP 404: Not Found" }
    if (permission === "denied") return { ...result("", 1), stderr: "HTTP 403: Forbidden" }
    if (permission === "timeout") return { ...result(""), exitCode: null, timedOut: true }
    const owner = slug.split("/")[0]!
    return result({
      full_name: permission === "mismatch" ? "somewhere/else" : slug,
      owner: {
        login: owner,
        id: permission === "wrong-id" ? 99 : logins.indexOf(owner) + 1,
        type: logins.includes(owner) ? "User" : "Organization",
      },
      permissions: {
        admin: permission === "admin",
        push: permission === "admin" || permission === "push",
        pull: permission !== "none",
      },
    })
  }
  return { resolver: new GithubIdentityResolver(run), calls, pins }
}

describe("repository account selection", () => {
  test.each([
    ["wren", "auk"],
    ["auk", "wren"],
  ])("selects %s for a private checkout while %s remains its signer", async (owner, signer) => {
    const slug = `${owner}/nest`
    const { resolver, calls } = fixture({ [slug]: { [owner]: "admin" } }, signer)
    const access = await resolver.resolve([], checkout)
    expect(access.login).toBe(owner)
    expect(access.environment().GH_TOKEN).toBe(`fixture-${owner}`)
    expect(JSON.stringify(access)).not.toContain("fixture-")
    expect(calls).toContain(`${signer} repos/${slug}`)
    expect(calls.some((call) => call.includes("user/emails"))).toBe(false)
    const signing = await resolver.resolve([], { ...checkout, signing: true })
    expect(signing.login).toBe(signer)
    expect(signing.email).toBe(`${signer}@example.org`)
  })

  test("uses the actual target and required access even when the checkout is a fork", async () => {
    const { resolver } = fixture({
      "auk/fork": { auk: "push", wren: "pull" },
      "team/upstream": { wren: "push" },
      "team/mixed": { wren: "push", auk: "pull" },
      "team/other": { auk: "pull" },
    })
    expect((await resolver.resolve(["api", "user"], checkout)).login).toBe("auk")
    const path = ["api", "repos/{owner}/{repo}/issues"]
    expect((await resolver.resolve(path, checkout)).login).toBe("auk")
    for (const args of [
      ["repo", "view", "team/upstream"],
      ["pr", "list", "-Rteam/upstream"],
      ["pr", "list", "--repo", "team/upstream"],
      ["api", "graphql", "-f", "owner=team", "-f", "name=upstream", "-f", "query=query { id }"],
      ["api", "repos/team/upstream/issues"],
      ["api", "https://api.github.com/repos/team/upstream"],
      ["pr", "view", "https://github.com/team/upstream/pull/1"],
    ]) {
      expect((await resolver.resolve(args, checkout)).login).toBe("wren")
    }
    const reader = { ...checkout, account: "auk" }
    const api = ["api", "repos/team/mixed/contents/README.md"]
    await expect(resolver.resolve(api, checkout)).rejects.toThrow(/ambiguous/i)
    expect((await resolver.resolve([...api, "-X", "PUT"], checkout)).login).toBe("wren")
    expect((await resolver.resolve(api, reader)).login).toBe("auk")
    await expect(resolver.resolve([...api, "-X", "PUT"], reader)).rejects.toThrow(/push/)
    const env = { GH_REPO: "team/other" }
    expect((await resolver.resolve([], { ...checkout, env })).login).toBe("auk")
    await expect(resolver.resolve(["repo", "delete", "team/other"], checkout)).rejects.toThrow(
      /admin/
    )
  })

  test("a scoped login must be authorized and cannot override another pin", async () => {
    const { resolver, pins } = fixture({ "wren/tools": { auk: "push", wren: "admin" } })
    expect((await resolver.resolve([], checkout)).login).toBe("wren")
    pins.set("https://github.com/wren/tools.git", "auk")
    expect((await resolver.resolve([], checkout)).login).toBe("auk")
    await expect(resolver.resolve([], { ...checkout, account: "wren" })).rejects.toThrow(
      /conflict/i
    )
    pins.set("https://github.com/wren/tools.git", "missing")
    await expect(resolver.resolve([], checkout)).rejects.toThrow(/missing/)
  })

  test("refuses ambiguous collaborators unless explicitly selected", async () => {
    const { resolver } = fixture({ "team/docs": { wren: "push", auk: "push" } })
    await expect(resolver.resolve([], checkout)).rejects.toThrow(/ambiguous/i)
    expect((await resolver.resolve([], { ...checkout, account: "wren" })).login).toBe("wren")
  })

  test("the same login cannot share cached responses across repositories", async () => {
    const { resolver } = fixture({ "team/a": { wren: "pull" }, "team/b": { wren: "pull" } })
    using lookup = spyOn(githubIdentities, "resolve").mockImplementation((args) =>
      resolver.resolve(args, checkout)
    )
    const key = (slug: string) =>
      githubIdentityCacheKey(["issue", "list", "-R", slug], checkout.cwd)
    const first = await key("team/a")
    expect(await key("team/b")).not.toBe(first)
    expect(await key("team/a")).toBe(first)
    expect(lookup).toHaveBeenCalledTimes(3)
  })

  test("repository access does not require a signing email", async () => {
    const { resolver } = fixture({ "team/docs": { wren: "pull" } }, "")
    expect((await resolver.resolve([], checkout)).login).toBe("wren")
    await expect(resolver.resolve([], { ...checkout, signing: true })).rejects.toThrow(/committer/)
  })

  test("plain gh must prove the selected login and access through its own token", async () => {
    const { resolver } = fixture({ "wren/nest": { wren: "admin" } })
    const account = await resolver.resolve(["pr", "merge", "1"], checkout)
    const direct =
      (login: string, push: boolean): IdentityRunner =>
      async (args) => {
        if (args[4] === "user") return result(login)
        expect(args[4]).toBe("repos/wren/nest")
        return result({
          full_name: "wren/nest",
          owner: { login: "wren", id: 1, type: "User" },
          permissions: { pull: true, push },
        })
      }
    const check = (login: string, push: boolean) =>
      verifyDirectGithubAccount(account, checkout, direct(login, push))
    await expect(check("auk", true)).rejects.toThrow(/not verified/)
    await expect(check("wren", false)).rejects.toThrow(/lacks verified/)
    await check("wren", true)
  })

  test("an owner name, email or explicit account cannot substitute for repository access", async () => {
    const { resolver } = fixture({ "auk/private": { wren: "mismatch", auk: "none" } })
    await expect(resolver.resolve([], checkout)).rejects.toThrow(/auk\/private/)
    await expect(resolver.resolve([], { ...checkout, account: "auk" })).rejects.toThrow(/access/)
  })

  test("does not infer a winner from an incomplete permission check", async () => {
    const { resolver } = fixture({ "team/docs": { wren: "timeout", auk: "push" } })
    await expect(resolver.resolve([], checkout)).rejects.toThrow(/timed out/)
  })

  test.each(["wrong-id", "denied", "mismatch"] as const)(
    "rejects %s evidence even with a second eligible credential",
    async (problem) => {
      const { resolver } = fixture({ "auk/private": { wren: "push", auk: problem } })
      await expect(resolver.resolve([], checkout)).rejects.toThrow(/auk\/private/)
      const selected = await resolver.resolve([], { ...checkout, account: "wren" })
      expect(selected.login).toBe("wren")
    }
  )
})
