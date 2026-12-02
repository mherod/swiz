import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import posttool from "../hooks/posttooluse-github-identity.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { signingPostflight, signingPreflight, type UploadedSigningKey } from "./git-signing.ts"
import {
  configureGithubCredentialHelper,
  type GithubAccount,
  githubIdentities,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
} from "./github-identity.ts"
import { TMP_ROOT } from "./temp-paths.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

const gpg = Bun.which("gpg")
const integration = gpg ? describe : describe.skip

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
})
