import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { GhQueryCache } from "./commands/daemon/cache/gh-query-cache.ts"
import { GhCallLimitReached, getGhCallWindowStats, reserveGhCall } from "./gh-call-window.ts"
import { observeGhResult } from "./gh-response.ts"
import {
  assertUploadedSigningKey,
  type UploadedSigningKey,
  verifiedSigningFingerprint,
} from "./git-signing.ts"
import {
  commitDidNotComplete,
  createdCommitSha,
  githubInvocations,
} from "./github-hook-identity.ts"
import {
  GithubIdentityResolver,
  githubHost,
  type IdentityRunner,
  isGithubRepository,
  verifyDirectGithubAccount,
} from "./github-identity.ts"
import { TMP_ROOT } from "./temp-paths.ts"
import type { SpawnWithTimeoutResult } from "./utils/process-utils.ts"

const temporaryDirectories: string[] = []
afterAll(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

async function savedLoginConfig(contents: string): Promise<string> {
  const directory = await mkdtemp(join(TMP_ROOT, "swiz-identity-logins-"))
  temporaryDirectories.push(directory)
  await Bun.write(join(directory, "hosts.yml"), contents)
  return directory
}

const success = (value: unknown, exitCode = 0): SpawnWithTimeoutResult => ({
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
  exitCode,
  timedOut: false,
})

function fixture(
  options: {
    unverified?: boolean
    emailFailure?: boolean
    duplicate?: boolean
    mismatch?: boolean
  } = {}
) {
  const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = []
  const credentials = {
    personal: ["fixture", "personal"].join("-"),
    work: ["fixture", "work"].join("-"),
  }
  const run: IdentityRunner = async (args, { cwd, env }) => {
    calls.push({ args, env })
    if (args[0] === "git" && args.includes("GIT_COMMITTER_IDENT"))
      return success(
        `Person <${env.GIT_COMMITTER_EMAIL ?? (cwd === "/work" ? "work@example.com" : "personal@example.com")}> 1700000000 +0000`
      )
    if (args[0] === "git" && args.includes("get-url"))
      return success("https://github.com/example/repo.git")
    if (args[1] === "auth" && args[2] === "status")
      return success({
        hosts: {
          "github.com": [
            { login: "personal", active: true },
            { login: "work", active: false },
          ],
        },
      })
    if (args[1] === "auth" && args[2] === "token")
      return success(credentials[args.at(-1) as keyof typeof credentials])
    if (args[1] !== "api") throw new Error(`Unexpected command ${args.join(" ")}`)
    const login = env.GH_TOKEN === credentials.work ? "work" : "personal"
    const endpoint = args[4]
    if (endpoint === "user")
      return success({
        login: options.mismatch ? "unrelated" : login,
        id: login === "work" ? 22 : 11,
      })
    if (endpoint?.startsWith("user/emails"))
      return options.emailFailure
        ? success("denied", 1)
        : success([
            [
              {
                email: options.duplicate ? "work@example.com" : `${login}@example.com`,
                verified: !options.unverified,
              },
            ],
          ])
    if (endpoint?.includes("gpg_keys"))
      return success([
        [
          {
            revoked: false,
            raw_key: `public-key-fixture-${login}`,
            emails: [{ email: `${login}@example.com`, verified: true }],
          },
        ],
      ])
    throw new Error(`Unexpected API endpoint ${endpoint}`)
  }
  return { resolver: new GithubIdentityResolver(run), calls, run, credentials }
}

describe("GitHub identity selection", () => {
  const lookup = { cwd: "/work", env: {} }
  const timeout = { ...success(""), exitCode: null, timedOut: true }
  const unavailable = /GitHub identity verification is unavailable.*timed out/i

  test.each([
    "user",
    "user/emails",
    "gpg_keys",
  ])("counts a timed-out %s lookup once across parallel candidate accounts", async (endpoint) => {
    const { run } = fixture({ emailFailure: endpoint === "gpg_keys" })
    let timeouts = 0
    const resolver = new GithubIdentityResolver((args, options) => {
      if (args[1] === "api" && (args[4] === endpoint || args[4]?.includes(`${endpoint}?`))) {
        timeouts++
        return Promise.resolve(timeout)
      }
      return run(args, options)
    })
    await expect(resolver.resolve([], lookup)).rejects.toThrow(unavailable)
    expect(timeouts).toBe(2)
    expect(getGhCallWindowStats().incident).toBeUndefined()
    await expect(resolver.resolve([], lookup)).rejects.toThrow(GhCallLimitReached)
    expect(reserveGhCall).toThrow(GhCallLimitReached)
  })

  test("an in-flight hook deadline contributes to the same cooldown as a server failure", async () => {
    const { run } = fixture()
    const controller = new AbortController()
    const resolver = new GithubIdentityResolver(async (args, options) => {
      if (args[1] !== "api") return run(args, options)
      controller.abort(new DOMException("Hook deadline", "TimeoutError"))
      return { ...timeout, timedOut: false, aborted: true }
    })
    await expect(resolver.resolve([], { ...lookup, signal: controller.signal })).rejects.toThrow(
      unavailable
    )
    expect(() =>
      observeGhResult({ ...success("", 1), stderr: "HTTP 503: Service Unavailable" })
    ).toThrow(GhCallLimitReached)
  })

  test("a timeout on one candidate leaves a matching account unverified and can be retried", async () => {
    const { run, credentials } = fixture()
    let delayed = true
    const resolver = new GithubIdentityResolver((args, options) =>
      delayed && args[4] === "user" && options.env.GH_TOKEN === credentials.personal
        ? Promise.resolve(timeout)
        : run(args, options)
    )
    await expect(resolver.resolve([], lookup)).rejects.toThrow(unavailable)
    delayed = false
    expect((await resolver.resolve([], lookup)).login).toBe("work")
  })

  test.each([
    "uploaded keys",
    "plain gh account",
  ])("an independent %s verification reports gh's own request timeout", async (step) => {
    const { run } = fixture()
    let delayed = false
    const probe: IdentityRunner = (args, options) =>
      delayed && args[1] === "api"
        ? Promise.resolve({
            ...success("", 1),
            stderr: 'Get "https://api.github.com/user": context deadline exceeded',
          })
        : run(args, options)
    const account = await new GithubIdentityResolver(probe).resolve([], lookup)
    delayed = true
    const check = () =>
      step === "uploaded keys"
        ? account.api("users/work/gpg_keys?per_page=100")
        : verifyDirectGithubAccount(account, lookup, probe)
    await expect(check()).rejects.toThrow(unavailable)
    await expect(check()).rejects.toThrow(GhCallLimitReached)
  })

  test("caller cancellation, local credential timeouts and mismatches leave GitHub available", async () => {
    const { run } = fixture()
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const cancelled = new GithubIdentityResolver(async (args, options) => {
        if (args[1] !== "api") return run(args, options)
        controller.abort(new Error("Caller cancelled"))
        return { ...timeout, timedOut: false, aborted: true }
      })
      await expect(cancelled.resolve([], { ...lookup, signal: controller.signal })).rejects.toThrow(
        "Caller cancelled"
      )
      const local = new GithubIdentityResolver((args, options) =>
        args[2] === "token" ? Promise.resolve(timeout) : run(args, options)
      )
      await expect(local.resolve([], lookup)).rejects.toThrow(unavailable)
      await expect(
        local.resolve([], {
          ...lookup,
          signal: AbortSignal.abort(new DOMException("Expired", "TimeoutError")),
        })
      ).rejects.toThrow(unavailable)
      await expect(fixture({ unverified: true }).resolver.resolve([], lookup)).rejects.toThrow(
        "No authenticated GitHub account"
      )
    }
    reserveGhCall()
  })

  test("enumerates saved logins locally while still verifying every candidate", async () => {
    const config = await savedLoginConfig(
      "github.com:\n  user: personal\n  users:\n    personal: {}\n    work: {}\n"
    )
    const { resolver, calls } = fixture()
    expect(
      (await resolver.resolve([], { cwd: "/work", env: { GH_CONFIG_DIR: config } })).login
    ).toBe("work")
    expect(calls.some(({ args }) => args[1] === "auth" && args[2] === "status")).toBe(false)
    expect(calls.filter(({ args }) => args[1] === "auth" && args[2] === "token")).toHaveLength(2)
    expect(calls.filter(({ args }) => args[4] === "user")).toHaveLength(2)
    expect(calls.filter(({ args }) => args[4] === "user/emails?per_page=100")).toHaveLength(2)
    for (const options of [{ unverified: true }, { mismatch: true }, { duplicate: true }]) {
      await expect(
        fixture(options).resolver.resolve([], { cwd: "/work", env: { GH_CONFIG_DIR: config } })
      ).rejects.toThrow(/No authenticated|More than one/)
    }
  })

  test("falls back to CLI discovery when the saved config cannot be understood", async () => {
    for (const contents of ["invalid: [", "github.com:\n  unknown: shape\n"]) {
      const config = await savedLoginConfig(contents)
      const { resolver, calls } = fixture()
      expect(
        (await resolver.resolve([], { cwd: "/work", env: { GH_CONFIG_DIR: config } })).login
      ).toBe("work")
      expect(calls.some(({ args }) => args[1] === "auth" && args[2] === "status")).toBe(true)
    }
  })

  test("reuses verified public keys once within the same attempt and refreshes later checks", async () => {
    const { resolver, calls } = fixture({ emailFailure: true })
    const controller = new AbortController()
    const account = await resolver.resolve([], { cwd: "/work", env: {}, signal: controller.signal })
    const endpoint = "users/work/gpg_keys?per_page=100"
    const countKeyReads = () =>
      calls.filter(({ args }) => args.some((arg) => arg.includes("gpg_keys"))).length
    expect(countKeyReads()).toBe(2)
    expect(await account.api<unknown[]>(endpoint, controller.signal)).toEqual([
      {
        revoked: false,
        raw_key: "public-key-fixture-work",
        emails: [{ email: "work@example.com", verified: true }],
      },
    ])
    expect(countKeyReads()).toBe(2)
    await account.api(endpoint, controller.signal)
    expect(countKeyReads()).toBe(3)
    const later = new AbortController()
    await account.api(endpoint, later.signal)
    expect(countKeyReads()).toBe(4)
    later.abort(new Error("Verification cancelled"))
    await expect(account.api(endpoint, later.signal)).rejects.toThrow("Verification cancelled")
    expect(countKeyReads()).toBe(4)
  })

  test("discards selection keys when another verification operation reads first", async () => {
    const { resolver, calls } = fixture({ emailFailure: true })
    const first = new AbortController()
    const second = new AbortController()
    const account = await resolver.resolve([], { cwd: "/work", env: {}, signal: first.signal })
    const endpoint = "users/work/gpg_keys?per_page=100"
    await account.api(endpoint, second.signal)
    await account.api(endpoint, first.signal)
    expect(calls.filter(({ args }) => args.some((arg) => arg.includes("gpg_keys")))).toHaveLength(4)
  })

  test("does not reuse selection keys without a signal or after the original caller cancels", async () => {
    for (const cancelled of [false, true]) {
      const { resolver, calls } = fixture({ emailFailure: true })
      const original = new AbortController()
      const account = await resolver.resolve([], { cwd: "/work", env: {}, signal: original.signal })
      const endpoint = "users/work/gpg_keys?per_page=100"
      if (cancelled) {
        original.abort(new Error("Original verification cancelled"))
        await expect(account.api(endpoint, original.signal)).rejects.toThrow(
          "Original verification cancelled"
        )
        expect(
          calls.filter(({ args }) => args.some((arg) => arg.includes("gpg_keys")))
        ).toHaveLength(2)
      } else {
        await account.api(endpoint)
        await account.api(endpoint, original.signal)
        expect(
          calls.filter(({ args }) => args.some((arg) => arg.includes("gpg_keys")))
        ).toHaveLength(4)
      }
    }
  })

  test("bare gh must already use the selected account without replacing its credentials", async () => {
    const { resolver } = fixture()
    const account = await resolver.resolve([], { cwd: "/work", env: {} })
    const env = { GH_TOKEN: "original-fixture", GH_DEBUG: "api" }
    for (const [login, allowed] of [
      ["work", true],
      ["personal", false],
    ] as const) {
      const run: IdentityRunner = async (_args, options) => {
        expect(options.env.GH_TOKEN).toBe("original-fixture")
        expect(options.env.GH_DEBUG).toBeUndefined()
        return success(login)
      }
      const result = verifyDirectGithubAccount(account, { cwd: "/work", env }, run)
      if (allowed) await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toThrow("swiz gh")
    }
    expect(githubInvocations("gh pr list", "/work", {})[0]?.directGh).toBe(true)
    expect(githubInvocations("swiz gh pr list", "/work", {})[0]?.directGh).toBeUndefined()
  })

  test("Git hooks ignore local and non-GitHub origins without contacting those servers", async () => {
    for (const remote of [
      "/local/repo.git",
      "file:///local/repo.git",
      "https://gitlab.com/example/repo.git",
    ]) {
      const calls: string[][] = []
      const run: IdentityRunner = async (args) => {
        calls.push(args)
        return success(remote)
      }
      expect(
        await isGithubRepository({ cwd: "/repo", env: { GH_CONFIG_DIR: "/nonexistent" } }, run)
      ).toBe(false)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.[0]).toBe("git")
    }
    const cancelled: IdentityRunner = async () => ({
      ...success(""),
      exitCode: null,
      aborted: true,
    })
    await expect(isGithubRepository({ cwd: "/repo", env: {} }, cancelled)).rejects.toThrow(
      "time limit"
    )
  })

  test("daemon cache changes namespace when the repository identity changes", async () => {
    let identity = "personal"
    let fetches = 0
    const cache = new GhQueryCache(
      async () => ({ login: identity, fetch: ++fetches }),
      async () => identity
    )
    expect((await cache.get(["api", "user"], "/repo")).value).toEqual({
      login: "personal",
      fetch: 1,
    })
    expect((await cache.get(["api", "user"], "/repo")).hit).toBe(true)
    identity = "work"
    expect((await cache.get(["api", "user"], "/repo")).value).toEqual({ login: "work", fetch: 2 })
    expect(fetches).toBe(2)
  })
  test("concurrent checkouts select different accounts without switching global auth", async () => {
    const { resolver, calls, credentials } = fixture()
    const [work, personal] = await Promise.all([
      resolver.resolve([], { cwd: "/work", env: {} }),
      resolver.resolve([], { cwd: "/personal", env: {} }),
    ])
    expect(work.login).toBe("work")
    expect(personal.login).toBe("personal")
    expect(work.environment().GH_TOKEN).toBe(credentials.work)
    expect(personal.environment().GH_TOKEN).toBe(credentials.personal)
    expect(calls.some(({ args }) => args.includes("switch"))).toBe(false)
    expect(JSON.stringify(work)).not.toContain(credentials.work)
  })

  test("actual committer override wins and unrelated inherited tokens are removed", async () => {
    const { resolver, credentials } = fixture()
    const saved = await savedLoginConfig("github.com:\n  users:\n    personal: {}\n    work: {}\n")
    const account = await resolver.resolve([], {
      cwd: "/personal",
      env: {
        GH_CONFIG_DIR: saved,
        GIT_COMMITTER_EMAIL: "work@example.com",
        GH_TOKEN: credentials.personal,
        GITHUB_TOKEN: credentials.personal,
        GH_ENTERPRISE_TOKEN: "unrelated",
        GH_DEBUG: "api",
        GH_REPO: "github.com/example/explicit-repo",
      },
    })
    const env = account.environment()
    expect(account.login).toBe("work")
    expect(env.GH_TOKEN).toBe(credentials.work)
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined()
    expect(env.GH_DEBUG).toBeUndefined()
    expect(env.GH_REPO).toBe("github.com/example/explicit-repo")
  })

  test("cached account probes are single-flight and changing email selects again", async () => {
    const { resolver, calls } = fixture()
    await Promise.all(
      Array.from({ length: 6 }, () => resolver.resolve([], { cwd: "/work", env: {} }))
    )
    expect(calls.filter(({ args }) => args[1] === "auth" && args[2] === "status")).toHaveLength(1)
    await resolver.resolve([], {
      cwd: "/work",
      env: { GIT_COMMITTER_EMAIL: "personal@example.com" },
    })
    expect(calls.filter(({ args }) => args[1] === "auth" && args[2] === "status")).toHaveLength(2)
  })

  test("unverified, ambiguous and mismatched logins fail closed", async () => {
    for (const options of [{ unverified: true }, { duplicate: true }, { mismatch: true }]) {
      const { resolver } = fixture(options)
      await expect(resolver.resolve([], { cwd: "/work", env: {} })).rejects.toThrow(
        /No authenticated|More than one/
      )
    }
  })

  test("an expired account proof cannot authorize HTTPS when REST stops responding", async () => {
    const { run } = fixture()
    let available = true
    let failedProfiles = 0
    const resolver = new GithubIdentityResolver((args, options) => {
      if (!available && args[1] === "api" && args[4] === "user") {
        failedProfiles++
        return Promise.resolve(timeout)
      }
      return run(args, options)
    })
    const start = Date.now()
    using now = spyOn(Date, "now").mockReturnValue(start)
    expect((await resolver.resolve([], lookup)).login).toBe("work")
    now.mockReturnValue(start + 60_000)
    available = false
    await expect(resolver.resolve([], lookup)).rejects.toThrow(unavailable)
    expect(failedProfiles).toBeGreaterThan(0)
    available = true
    expect((await resolver.resolve([], lookup)).login).toBe("work")
  })

  test("uses verified GPG email only when the email endpoint is unavailable", async () => {
    const fallback = fixture({ emailFailure: true })
    expect((await fallback.resolver.resolve([], { cwd: "/work", env: {} })).login).toBe("work")
    const available = fixture({ unverified: true })
    await expect(available.resolver.resolve([], { cwd: "/work", env: {} })).rejects.toThrow()
    expect(available.calls.some(({ args }) => args.some((arg) => arg.includes("gpg_keys")))).toBe(
      false
    )
  })

  test("noreply numeric id remains valid after a login rename", async () => {
    const { resolver } = fixture()
    const account = await resolver.resolve([], {
      cwd: "/work",
      env: { GIT_COMMITTER_EMAIL: "22+old-name@users.noreply.github.com" },
    })
    expect(account.login).toBe("work")
  })

  test("rejects conflicting hosts, credential URLs and auth header overrides", async () => {
    const { run } = fixture()
    for (const args of [
      ["api", "https://api.github.com/user", "--hostname", "enterprise.example.com"],
      ["api", "https://user:password@github.com/user"],
      ["api", "user", "-H", "Authorization: other"],
      ["api", "user", "--header=Host: other.example"],
      ["api", "user", "--hostname", "github.com", "--hostname=enterprise.example.com"],
      ["issue", "list", "-Racme/repo", "--repo", "enterprise.example.com/acme/repo"],
      ["api", "http://github.com/user"],
    ])
      await expect(githubHost(args, { cwd: "/work", env: {} }, run)).rejects.toThrow()
    expect(
      await githubHost(
        ["pr", "list", "-Renterprise.example.com/acme/repo"],
        { cwd: "/work", env: {} },
        run
      )
    ).toBe("enterprise.example.com")
  })

  test("does not send an unbound enterprise token to a different host", async () => {
    const { resolver, calls } = fixture()
    await expect(
      resolver.resolve(["--hostname", "enterprise.example.com"], {
        cwd: "/work",
        env: { GH_ENTERPRISE_TOKEN: "private-enterprise-value" },
      })
    ).rejects.toThrow()
    expect(
      calls.some(
        ({ args, env }) =>
          args[0] === "gh" && env.GH_ENTERPRISE_TOKEN === "private-enterprise-value"
      )
    ).toBe(false)
  })
})

describe("identity hook command recognition", () => {
  test("recognizes real commands and command-scoped Git identity", () => {
    const [target] = githubInvocations(
      "GIT_COMMITTER_EMAIL=work@example.com git -C '/work checkout' -c user.name=Person commit -SABC -m 'Change'",
      "/base",
      {}
    )
    expect(target?.kind).toBe("commit")
    expect(target?.options.env?.GIT_COMMITTER_EMAIL).toBe("work@example.com")
    expect(target?.options.gitArgs).toEqual([
      "-C",
      "/work checkout",
      "-c",
      "user.name=Person",
      "-c",
      "user.signingkey=ABC",
    ])
  })

  test("does not interpret quoted examples, comments or heredoc data as commits", () => {
    expect(
      githubInvocations(
        "echo 'git commit -m test' # gh api user\ncat <<'EOF'\ngit commit\nEOF",
        "/repo",
        {}
      )
    ).toEqual([])
    expect(githubInvocations("git status && git commit --dry-run", "/repo", {})).toEqual([])
    expect(githubInvocations("swiz gh --check-signing", "/repo", {})).toEqual([])
  })

  test("recognizes delivery helpers and identity configuration changes", () => {
    expect(
      githubInvocations(
        "sh '/skills/scripts/github-delivery.sh' commit commit --message file",
        "/repo",
        {}
      )[0]?.kind
    ).toBe("commit")
    expect(
      githubInvocations("git config --local user.email work@example.com", "/repo", {})[0]?.kind
    ).toBe("config")
    expect(githubInvocations("git config --get user.email", "/repo", {})).toEqual([])
  })

  test("refuses unsigned or unresolved commit contexts", () => {
    for (const command of [
      "git commit --no-gpg-sign",
      'git -C "$TARGET" commit',
      "cd /other && git commit",
      "git commit -m a; git commit -m b",
    ])
      expect(() => githubInvocations(command, "/repo", {})).toThrow()
  })

  test("extracts the created SHA rather than moving HEAD", () => {
    expect(createdCommitSha({ output: "[main abc1234] Change\n 1 file changed" })).toBe("abc1234")
    expect(createdCommitSha("nothing to commit")).toBeUndefined()
    expect(createdCommitSha("[main (root-commit) abc1234] First")).toBe("abc1234")
    expect(createdCommitSha({ sha: "a".repeat(40) })).toBe("a".repeat(40))
    expect(commitDidNotComplete({ output: "nothing to commit", exit_code: 1 })).toBe(true)
    expect(commitDidNotComplete({ output: "[main abc1234] Change", exit_code: 0 })).toBe(false)
  })
})

describe("signing verification failures", () => {
  const fingerprint = "A".repeat(40)
  const primary = "B".repeat(40)
  const keys: UploadedSigningKey[] = [
    {
      key_id: primary.slice(-16),
      revoked: false,
      expires_at: null,
      can_sign: false,
      emails: [{ email: "work@example.com", verified: true }],
      subkeys: [
        { key_id: fingerprint.slice(-16), revoked: false, expires_at: null, can_sign: true },
      ],
    },
  ]

  test("validates the exact signing subkey and verified email", () => {
    expect(() =>
      assertUploadedSigningKey(keys, fingerprint, primary, "WORK@example.com")
    ).not.toThrow()
    expect(() => assertUploadedSigningKey(keys, fingerprint, primary, "other@example.com")).toThrow(
      "not verified"
    )
    expect(() =>
      assertUploadedSigningKey(
        [{ ...keys[0]!, revoked: true }],
        fingerprint,
        primary,
        "work@example.com"
      )
    ).toThrow("current")
  })

  test("requires cryptographic VALIDSIG and rejects expired signatures despite exit zero", () => {
    const result = {
      ...success(""),
      stderr: `[GNUPG:] VALIDSIG ${fingerprint} 2026-12-02 1 0 4 0 22 8 00 ${primary}\n`,
    }
    expect(verifiedSigningFingerprint(result)).toEqual({ fingerprint, primaryFingerprint: primary })
    expect(() =>
      verifiedSigningFingerprint({ ...result, stderr: `${result.stderr}[GNUPG:] EXPKEYSIG bad\n` })
    ).toThrow("expired")
    expect(() => verifiedSigningFingerprint(success(""))).toThrow("exactly one")
  })
})
