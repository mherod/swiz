import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import posttool from "../hooks/posttooluse-github-identity.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { recordGhIncident, setGhCallWindowForTests } from "./gh-call-window.ts"
import { checkOfflinePushHook, prepareOfflineSigning } from "./git-offline-signing.ts"
import { signingPostflight, signingPreflight, type UploadedSigningKey } from "./git-signing.ts"
import { githubInvocations } from "./github-hook-identity.ts"
import {
  configureGithubCredentialHelper,
  type GithubAccount,
  githubIdentities,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
} from "./github-identity.ts"
import { TMP_ROOT } from "./temp-paths.ts"
import { writeGithubFetchPreload } from "./utils/github-auth-fixture.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

const gpg = Bun.which("gpg")
const composableHooks =
  Bun.spawnSync([
    "git",
    "-c",
    "hook.swiz-capability.command=git version",
    "-c",
    "hook.swiz-capability.event=pre-push",
    "hook",
    "list",
    "pre-push",
  ]).exitCode === 0
const integration = gpg ? describe : describe.skip

test("only signing flags on the commit itself select offline signing for enrolled committers", () => {
  expect(githubInvocations("git commit -S -m saved", "/work", {})[0]?.explicitSigning).toBe(true)
  for (const command of ["git commit -m '-S'", "git commit -- -S"])
    expect(githubInvocations(command, "/work", {})[0]?.explicitSigning).toBe(false)
  expect(() => githubInvocations("git commit -S --no-gpg-sign", "/work", {})).toThrow()
  expect(githubInvocations("swiz gh --enable-offline-signing", "/work", {})).toEqual([])
})

integration("real OpenPGP identity pre/postflight", () => {
  let directory: string
  let options: IdentityOptions
  let account: GithubAccount
  let fingerprint: string
  let sha: string
  let keys: UploadedSigningKey[]

  async function run(args: string[]) {
    return runIdentityCommand(args, { cwd: options.cwd, env: options.env! })
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(TMP_ROOT, "swiz-signing-test-"))
    const keyring = join(directory, "gnupg")
    await mkdir(keyring, { mode: 0o700 })
    const globalConfig = join(directory, "gitconfig")
    await Bun.write(globalConfig, "")
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
    )
    options = {
      cwd: directory,
      env: {
        ...inherited,
        HOME: directory,
        GNUPGHOME: keyring,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }
    identityCommandOutput(await run(["git", "init", "--quiet"]), "Initialize fixture")
    identityCommandOutput(
      await run(["git", "remote", "add", "origin", "https://github.com/fixture/repo.git"]),
      "Configure fixture origin"
    )
    identityCommandOutput(
      await run(["git", "config", "user.name", "Signing Fixture"]),
      "Configure fixture name"
    )
    identityCommandOutput(
      await run(["git", "config", "user.email", "fixture@example.test"]),
      "Configure fixture email"
    )
    identityCommandOutput(
      await run(["git", "config", "gpg.program", gpg!]),
      "Configure fixture GPG"
    )
    identityCommandOutput(
      await run([
        gpg!,
        "--batch",
        "--pinentry-mode",
        "loopback",
        "--passphrase",
        "",
        "--quick-generate-key",
        "Signing Fixture <fixture@example.test>",
        "ed25519",
        "sign",
        "1d",
      ]),
      "Generate disposable fixture key"
    )
    const listed = identityCommandOutput(
      await run([gpg!, "--batch", "--with-colons", "--list-secret-keys"]),
      "Read fixture fingerprint"
    )
    fingerprint = listed
      .split("\n")
      .find((line) => line.startsWith("fpr:"))!
      .split(":")[9]!
    const raw = identityCommandOutput(
      await run([gpg!, "--armor", "--export", fingerprint]),
      "Export fixture public key"
    )
    keys = [
      {
        key_id: fingerprint.slice(-16),
        raw_key: raw,
        revoked: false,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        can_sign: true,
        emails: [{ email: "fixture@example.test", verified: true }],
        subkeys: [],
      },
    ]
    account = {
      host: "github.com",
      login: "fixture",
      email: "fixture@example.test",
      environment: (base = {}) => base,
      api: async <T>() => keys as T,
    }
  }, 15_000)

  afterAll(async () => {
    if (!directory) return
    await run(["gpgconf", "--homedir", options.env!.GNUPGHOME!, "--kill", "all"])
    await rm(directory, { recursive: true, force: true })
  })

  test("selects the only matching existing key and verifies a real signed commit", async () => {
    const receipt = await signingPreflight(account, options)
    expect(receipt.fingerprint).toBe(fingerprint)
    expect((await run(["git", "config", "--local", "user.signingkey"])).stdout.trim()).toBe(
      `${fingerprint}!`
    )
    expect(
      (await run(["git", "config", "--local", "--bool", "commit.gpgsign"])).stdout.trim()
    ).toBe("true")
    expect(await Bun.file(join(directory, ".git", "config.swiz-identity.bak")).exists()).toBe(true)
    identityCommandOutput(
      await run(["git", "commit", "--allow-empty", "-m", "fixture"]),
      "Create signed fixture commit"
    )
    sha = identityCommandOutput(await run(["git", "rev-parse", "HEAD"]), "Read fixture SHA")
    expect(await signingPostflight(account, options, sha, receipt)).toEqual({ ...receipt, sha })
    expect(await Bun.file(options.env!.GIT_CONFIG_GLOBAL!).text()).toBe("")
  })

  test("rejects missing uploaded keys and unsigned commits", async () => {
    const missing: GithubAccount = { ...account, api: async <T>() => [] as T }
    await expect(signingPreflight(missing, options)).rejects.toThrow("No usable uploaded")
    identityCommandOutput(
      await run([
        "git",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "unsigned fixture",
      ]),
      "Create unsigned negative fixture"
    )
    const unsigned = identityCommandOutput(
      await run(["git", "rev-parse", "HEAD"]),
      "Read unsigned fixture SHA"
    )
    await expect(signingPostflight(account, options, unsigned)).rejects.toThrow("unsigned")
    await expect(signingPostflight(account, options, "HEAD")).rejects.toThrow("exact created")
  })

  test("binds Git HTTPS helper without modifying identity or managed hooks", async () => {
    identityCommandOutput(
      await run(["git", "config", "core.hooksPath", "/managed/hooks"]),
      "Set fixture managed hooks"
    )
    expect(await configureGithubCredentialHelper(account, options)).toBe(true)
    expect(await configureGithubCredentialHelper(account, options)).toBe(false)
    expect((await run(["git", "config", "core.hooksPath"])).stdout.trim()).toBe("/managed/hooks")
    expect((await run(["git", "config", "user.email"])).stdout.trim()).toBe(account.email)
    const helper = (
      await run(["git", "config", "--get-all", "credential.https://github.com.helper"])
    ).stdout
    expect(helper.startsWith("\n!")).toBe(true)
    expect(helper).toContain("github-credential.ts")
    expect(helper).not.toContain("GH_TOKEN")
  })

  test("pretool and posttool deliver signing guidance for the exact landed SHA", async () => {
    const resolver = spyOn(githubIdentities, "resolve").mockResolvedValue(account)
    try {
      const command = `GNUPGHOME=${quotePosixShellArg(options.env!.GNUPGHOME!)} GIT_CONFIG_GLOBAL=${quotePosixShellArg(options.env!.GIT_CONFIG_GLOBAL!)} git commit -m fixture`
      const input = {
        cwd: directory,
        session_id: "signing-fixture",
        tool_use_id: "commit-fixture",
        tool_name: "Bash",
        tool_input: { command },
      }
      const before = await pretool.run(input)
      expect(JSON.stringify(before)).toContain("GPG signing verified")
      const after = await posttool.run({
        ...input,
        tool_response: { output: `[main ${sha.slice(0, 7)}] fixture\n` },
      })
      expect(JSON.stringify(after)).toContain(sha)
      expect(JSON.stringify(after)).toContain("cryptographically signed")
      expect(JSON.stringify(after)).not.toContain('"decision":"block"')
      expect(
        await posttool.run({
          ...input,
          tool_response: { output: "nothing to commit", exit_code: 1 },
        })
      ).toEqual({})
    } finally {
      resolver.mockRestore()
    }
  })

  test("credential configuration is unchanged if an intermediate write fails", async () => {
    const configPath = join(directory, ".git", "config")
    const before = await Bun.file(configPath).text()
    const failed = async (args: string[], context: Parameters<typeof runIdentityCommand>[1]) =>
      args.includes("--add")
        ? { stdout: "", stderr: "fixture write failure", exitCode: 1, timedOut: false }
        : runIdentityCommand(args, context)
    await expect(
      configureGithubCredentialHelper(
        { ...account, host: "enterprise.example.test" },
        options,
        failed
      )
    ).rejects.toThrow("Configure repository")
    expect(await Bun.file(configPath).text()).toBe(before)
    expect(await Bun.file(`${configPath}.lock`).exists()).toBe(false)
    await Bun.write(`${configPath}.lock`, "another writer")
    try {
      await expect(
        configureGithubCredentialHelper({ ...account, host: "enterprise.example.test" }, options)
      ).rejects.toThrow()
      expect(await Bun.file(`${configPath}.lock`).text()).toBe("another writer")
      expect(await Bun.file(configPath).text()).toBe(before)
    } finally {
      await rm(`${configPath}.lock`)
    }
  })

  test.skipIf(!composableHooks)(
    "accepts only equivalent Bun verifier commands",
    async () => {
      const repo = join(directory, "Bun's install")
      await mkdir(repo)
      const fixture = { cwd: repo, env: options.env! }
      const git = async (...args: string[]) =>
        identityCommandOutput(await runIdentityCommand(["git", ...args], fixture), args[0]!)
      await git("init", "--quiet")
      await git("remote", "add", "origin", "https://github.com/fixture/repo.git")
      await git("config", "user.useConfigOnly", "true")
      await git("config", "user.name", "Signing Fixture")
      await git("config", "user.email", account.email)
      await git("config", "user.signingkey", fingerprint)
      await git("config", "gpg.program", gpg!)
      await prepareOfflineSigning(fixture)
      const key = "hook.swiz-offline-signatures.command"
      const registered = await git("config", key)
      const alias = join(repo, "bun")
      await symlink(process.execPath, alias)
      await symlink(process.execPath, join(repo, "bunx"))
      const fake = join(repo, "bun.exe")
      const marker = join(repo, "executed")
      await Bun.write(fake, `#!/bin/sh\ntouch ${quotePosixShellArg(marker)}\necho ${Bun.version}\n`)
      await chmod(fake, 0o755)
      const command = (path: string) =>
        registered.replace(quotePosixShellArg(process.execPath), () => quotePosixShellArg(path))
      const alternate = command(alias)
      expect(alternate).not.toBe(registered)
      await git("config", key, alternate)
      await expect(checkOfflinePushHook(fixture, [])).resolves.toBeUndefined()
      await expect(checkOfflinePushHook(fixture, ["--no-verify"])).rejects.toThrow("pre-push")
      // Reinstalling a missing event must preserve the verified command.
      await git("config", "--unset", "hook.swiz-offline-signatures.event")
      expect(await prepareOfflineSigning(fixture)).toBe(account.email)
      expect(await git("config", key)).toBe(alternate)
      for (const invalid of [
        command("bun"),
        command(fake),
        command(join(repo, "bunx")),
        command(join(repo, "missing", "bun")),
        alternate.replace("--no-env-file", "--preload preload.ts"),
        alternate.replace("--config=/dev/null", "--config=other.toml"),
        alternate.replace("git-offline-push.ts", "other.ts"),
        `${alternate} || true`,
      ]) {
        const gitArgs = ["-c", `${key}=${invalid}`]
        await expect(checkOfflinePushHook({ ...fixture, gitArgs }, [])).rejects.toThrow(
          "must be active"
        )
      }
      expect(await Bun.file(marker).exists()).toBe(false)
      const gitArgs = ["-c", "hook.swiz-offline-signatures.enabled=false"]
      await expect(checkOfflinePushHook({ ...fixture, gitArgs }, [])).rejects.toThrow("pre-push")
      await git("config", key, `${alternate} --extra`)
      await expect(prepareOfflineSigning(fixture)).rejects.toThrow("configured differently")
    },
    15_000
  )

  test.skipIf(!composableHooks)(
    "signs offline and verifies the exact outgoing history before a real Git push",
    async () => {
      const repo = join(directory, "offline")
      const bare = join(directory, "published.git")
      await mkdir(repo)
      const env: NodeJS.ProcessEnv = {
        ...options.env,
        HOME: repo,
        GH_CONFIG_DIR: join(repo, "gh-config"),
        GH_HOST: "github.com",
        GH_TOKEN: "fixture-credential",
        GIT_COMMITTER_EMAIL: account.email,
      }
      const git = (args: string[]) => runIdentityCommand(["git", ...args], { cwd: repo, env })
      const ok = async (...args: string[]) => identityCommandOutput(await git(args), args[0]!)
      await ok("init", "--quiet", "-b", "main")
      await ok("init", "--bare", "--quiet", bare)
      await ok("remote", "add", "origin", "https://github.com/fixture/repo.git")
      await ok("config", "user.name", "Signing Fixture")
      await ok("config", "user.email", account.email)
      await ok("config", "user.signingkey", fingerprint)
      await ok("config", "gpg.program", gpg!)
      const managed = join(repo, "managed-hooks")
      await mkdir(managed)
      const existingHookLog = join(repo, "existing-hook-input")
      await Bun.write(
        join(managed, "pre-push"),
        `#!/bin/sh\ncat >> ${quotePosixShellArg(existingHookLog)}\n`
      )
      await chmod(join(managed, "pre-push"), 0o755)
      await ok("config", "core.hooksPath", managed)
      const existingHook = await ok("hook", "list", "pre-push")
      expect(existingHook).toBeTruthy()
      const enrollmentHome = join(repo, "enrollment-home")
      setGhCallWindowForTests(join(enrollmentHome, ".cache", "swiz", "gh-calls.db"))
      try {
        expect(recordGhIncident("HTTP 429", true)).toBe(true)
        const result = await runIdentityCommand(
          [
            process.execPath,
            join(import.meta.dir, "../index.ts"),
            "gh",
            "--enable-offline-signing",
          ],
          {
            cwd: repo,
            env: { ...env, HOME: enrollmentHome, SWIZ_DIRECT: "1", SWIZ_NO_DAEMON: "1" },
          }
        )
        expect(identityCommandOutput(result, "Enable offline signing during cooldown")).toContain(
          account.email
        )
      } finally {
        setGhCallWindowForTests()
      }
      const command = `GNUPGHOME=${quotePosixShellArg(env.GNUPGHOME!)} GIT_CONFIG_GLOBAL=${quotePosixShellArg(env.GIT_CONFIG_GLOBAL!)} GIT_CONFIG_NOSYSTEM=1 GIT_COMMITTER_EMAIL=${account.email} git commit -S -m offline`
      const input = { cwd: repo, tool_name: "Bash", tool_input: { command } }
      const resolver = spyOn(githubIdentities, "resolve").mockRejectedValue(
        new Error("Unexpected GitHub request while committing offline")
      )
      let commit: string
      try {
        expect(JSON.stringify(await pretool.run(input))).toContain("Local OpenPGP signing selected")
        expect(JSON.stringify(await pretool.run(input))).toContain("Local OpenPGP signing selected")
        await ok("commit", "-S", "--allow-empty", "-m", "offline")
        commit = await ok("rev-parse", "HEAD")
        expect(
          JSON.stringify(await posttool.run({ ...input, tool_response: { sha: commit } }))
        ).toContain(`Commit ${commit} has a valid local OpenPGP signature`)
        expect(resolver).not.toHaveBeenCalled()
      } finally {
        resolver.mockRestore()
      }
      expect(await ok("config", "core.hooksPath")).toBe(join(repo, "managed-hooks"))
      expect((await ok("config", "--get-all", "swiz.offlineSigner")).split("\n")).toHaveLength(1)
      expect(await ok("hook", "list", "pre-push")).toContain("swiz-offline-signatures")
      expect(await ok("hook", "list", "pre-push")).toContain(existingHook)
      await expect(checkOfflinePushHook({ cwd: repo, env }, [])).resolves.toBeUndefined()
      await expect(
        checkOfflinePushHook({ cwd: repo, env, gitArgs: ["-c", "hook.pre-push.enabled=false"] }, [])
      ).rejects.toThrow("pre-push")
      const cmdKey = "hook.swiz-offline-signatures.command"
      const registered = await ok("config", cmdKey)
      expect(registered).toContain("git-offline-push.ts")
      // The disposable hook invokes the installed verifier with only the upstream API transport replaced.
      const keysFile = join(repo, "fixture-uploaded-keys.json")
      const preload = await writeGithubFetchPreload(
        repo,
        account.login,
        account.email,
        `async url => {
          const keys = await Bun.file(${JSON.stringify(keysFile)}).json()
          if (keys === "outage") return new Response("unavailable", { status: 503 })
          if (url.pathname.endsWith("/gpg_keys")) return Response.json(keys)
        }`
      )
      await ok(
        "config",
        cmdKey,
        registered.replace(
          "--no-env-file",
          `--preload ${quotePosixShellArg(preload)} --no-env-file`
        )
      )
      await Bun.write(keysFile, "[]")
      let push = await git(["push", bare, "HEAD:refs/heads/topic"])
      expect(push.exitCode).not.toBe(0)
      expect(push.stderr).toContain("No usable uploaded")
      expect(await ok("ls-remote", "--refs", bare)).toBe("")
      await Bun.write(keysFile, JSON.stringify("outage"))
      push = await git(["push", bare, "HEAD:refs/heads/topic"])
      expect(push.exitCode, push.stderr).toBe(0)
      expect(push.stderr).toContain("outgoing signatures verified locally")
      expect(push.stderr).toContain("verification is deferred")
      expect(await ok("ls-remote", "--heads", bare)).toContain(commit!)
      await Bun.write(keysFile, JSON.stringify(keys))
      await ok("commit", "-S", "--allow-empty", "-m", "recovered signing")
      commit = await ok("rev-parse", "HEAD")
      await ok("push", bare, "HEAD:refs/heads/topic")
      expect(await ok("ls-remote", "--heads", bare)).toContain(commit!)
      expect(await Bun.file(existingHookLog).text()).toContain(`${commit!} refs/heads/topic`)
      await ok("tag", "-a", "already-published", "-m", "already published", commit!)
      await Bun.write(keysFile, "[]")
      await ok("push", bare, "refs/tags/already-published")
      await Bun.write(keysFile, JSON.stringify(keys))
      await ok("commit", "--allow-empty", "-m", "unsigned intermediate")
      await ok("commit", "-S", "--allow-empty", "-m", "signed tip")
      push = await git(["push", bare, "HEAD:refs/heads/topic"])
      expect(push.exitCode).not.toBe(0)
      expect(push.stderr).toContain("unsigned")
      expect(await ok("ls-remote", "--heads", bare)).toBe(`${commit!}\trefs/heads/topic`)
      await ok("tag", "unpublished-tip")
      expect((await git(["push", bare, "refs/tags/unpublished-tip"])).exitCode).not.toBe(0)
      expect(await ok("ls-remote", "--tags", bare, "refs/tags/unpublished-tip")).toBe("")
      await Bun.write(keysFile, JSON.stringify("outage"))
      push = await git(["push", bare, "HEAD:refs/heads/topic"])
      expect(push.exitCode).not.toBe(0)
      expect(push.stderr).toContain("Cryptographic signature verification")
      expect(await ok("ls-remote", "--heads", bare)).toBe(`${commit!}\trefs/heads/topic`)
    },
    30_000
  )
})
