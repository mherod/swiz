/** Verify real OpenPGP signatures against public keys uploaded to the selected GitHub account. */
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import {
  backupRepositoryConfig,
  type GithubAccount,
  type IdentityOptions,
  type IdentityRunner,
  identityCommandOutput,
  runIdentityCommand,
} from "./github-identity.ts"
import { TMP_ROOT } from "./temp-paths.ts"
import type { SpawnWithTimeoutResult } from "./utils/process-utils.ts"

export interface UploadedSigningKey {
  key_id: string
  raw_key?: string
  revoked: boolean
  expires_at: string | null
  can_sign: boolean
  emails?: Array<{ email: string; verified: boolean }>
  subkeys?: UploadedSigningKey[]
}

export interface SigningReceipt {
  fingerprint: string
  primaryFingerprint: string
  email: string
  host: string
  login: string
  sha?: string
}

function statusValues(text: string, name: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`[GNUPG:] ${name} `))
    .map((line) => line.slice(`[GNUPG:] ${name} `.length).trim().split(/\s+/))
}

export function verifiedSigningFingerprint(
  result: SpawnWithTimeoutResult
): Pick<SigningReceipt, "fingerprint" | "primaryFingerprint"> {
  identityCommandOutput(result, "Cryptographic signature verification")
  if (
    /\[GNUPG:\] (?:BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|KEYEXPIRED|SIGEXPIRED|NO_PUBKEY|FAILURE)\b/.test(
      result.stderr
    )
  ) {
    throw new Error("Signature is invalid, expired, revoked, or has no uploaded public key.")
  }
  const valid = statusValues(result.stderr, "VALIDSIG")
  const fingerprint = valid[0]?.[0]
  const primary = valid[0]?.[9] ?? fingerprint
  if (
    valid.length !== 1 ||
    !fingerprint ||
    !primary ||
    !/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/i.test(fingerprint) ||
    !/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/i.test(primary)
  ) {
    throw new Error("Expected exactly one valid OpenPGP signature with full fingerprints.")
  }
  return { fingerprint: fingerprint.toUpperCase(), primaryFingerprint: primary.toUpperCase() }
}

function activeKey(key: UploadedSigningKey, now: number): boolean {
  return key.revoked === false && (key.expires_at === null || Date.parse(key.expires_at) > now)
}

function uploadedSigner(
  primary: UploadedSigningKey | undefined,
  fingerprint: string
): UploadedSigningKey | undefined {
  return (
    primary &&
    [primary, ...(primary.subkeys ?? [])].find(
      (key) => key.key_id?.toUpperCase() === fingerprint.slice(-16)
    )
  )
}

export function assertUploadedSigningKey(
  keys: UploadedSigningKey[],
  fingerprint: string,
  primaryFingerprint: string,
  email: string,
  now = Date.now()
): void {
  const primary = keys.find((key) => key.key_id?.toUpperCase() === primaryFingerprint.slice(-16))
  const signer = uploadedSigner(primary, fingerprint)
  if (
    !primary ||
    !signer ||
    !activeKey(primary, now) ||
    !activeKey(signer, now) ||
    signer.can_sign !== true
  ) {
    throw new Error(
      "The actual signing key/subkey must be current, signing-capable and uploaded to the selected GitHub account."
    )
  }
  if (
    !primary.emails?.some(
      (entry) => entry.verified === true && entry.email.toLowerCase() === email.toLowerCase()
    )
  ) {
    throw new Error(`Committer email ${email} is not verified on the uploaded GPG key.`)
  }
}

interface SigningContext {
  options: IdentityOptions
  account: GithubAccount
  run: IdentityRunner
  program: string
  key: string
  keys: UploadedSigningKey[]
}

function command(
  ctx: SigningContext,
  args: string[],
  stdin?: string,
  env = ctx.options.env ?? process.env
) {
  return ctx.run(args, { cwd: ctx.options.cwd, env, signal: ctx.options.signal, stdin })
}

function git(ctx: SigningContext, args: string[]) {
  return command(ctx, ["git", ...(ctx.options.gitArgs ?? []), ...args])
}

async function config(ctx: SigningContext, key: string): Promise<string> {
  const result = await git(ctx, ["config", "--get", key])
  return result.exitCode === 1 ? "" : identityCommandOutput(result, `Read ${key}`)
}

async function signingContext(
  account: GithubAccount,
  options: IdentityOptions,
  run: IdentityRunner
): Promise<SigningContext> {
  const ctx: SigningContext = { options, account, run, program: "gpg", key: "", keys: [] }
  const [format, key, specific, generic, keys] = await Promise.all([
    config(ctx, "gpg.format"),
    config(ctx, "user.signingkey"),
    config(ctx, "gpg.openpgp.program"),
    config(ctx, "gpg.program"),
    account.api<UploadedSigningKey[]>(
      `users/${account.login}/gpg_keys?per_page=100`,
      options.signal
    ),
  ])
  if (format && format !== "openpgp")
    throw new Error(
      "Automatic signing checks require OpenPGP. The configured SSH/S/MIME format has been preserved; use its verification workflow."
    )
  if (
    !Array.isArray(keys) ||
    !keys.length ||
    keys.some((item) => !item.raw_key?.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----"))
  ) {
    throw new Error(
      `No usable uploaded GPG public keys for ${account.host}/${account.login}. Upload the intended existing public key before committing.`
    )
  }
  return { ...ctx, program: specific || generic || "gpg", key, keys }
}

async function withUploadedKeyring<T>(
  ctx: SigningContext,
  action: (directory: string, env: Record<string, string | undefined>) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(TMP_ROOT, "swiz-gpg-verify-"))
  try {
    const env = { ...(ctx.options.env ?? process.env), GNUPGHOME: directory }
    identityCommandOutput(
      await command(
        ctx,
        [
          ctx.program,
          "--homedir",
          directory,
          "--batch",
          "--no-options",
          "--no-autostart",
          "--import",
        ],
        ctx.keys.map((key) => key.raw_key).join("\n"),
        env
      ),
      "Load uploaded public keys into isolated keyring"
    )
    return await action(directory, env)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function usableLocalKey(
  row: string[],
  fingerprint: string,
  primary: string,
  uploaded: Set<string | undefined>
): boolean {
  return (
    uploaded.has(fingerprint) &&
    uploaded.has(primary) &&
    !/[deri]/.test(row[1] ?? "") &&
    !!row[11]?.includes("s") &&
    row[14] !== "#"
  )
}

function keyFingerprint(row?: string[]): string | undefined {
  return row?.[0] === "fpr" ? row[9] : undefined
}

function localSigningKeys(
  rows: string[][],
  uploaded: Set<string | undefined>
): Array<{ fingerprint: string; primary: string }> {
  const candidates: Array<{ fingerprint: string; primary: string }> = []
  let primary: string | undefined
  for (const [index, row] of rows.entries()) {
    if (!["sec", "ssb"].includes(row[0] ?? "")) continue
    const fingerprint = keyFingerprint(rows[index + 1])
    if (row[0] === "sec") primary = fingerprint
    if (fingerprint && primary && usableLocalKey(row, fingerprint, primary, uploaded))
      candidates.push({ fingerprint, primary })
  }
  return candidates
}

async function chooseSigningKey(
  ctx: SigningContext,
  directory: string,
  env: Record<string, string | undefined>
): Promise<string> {
  const flags = ["--batch", "--with-colons", "--with-subkey-fingerprint"]
  const [local, publicKeys] = await Promise.all([
    command(ctx, [ctx.program, ...flags, "--list-secret-keys"]),
    command(
      ctx,
      [ctx.program, "--homedir", directory, "--no-options", ...flags, "--list-keys"],
      undefined,
      env
    ),
  ])
  const rows = identityCommandOutput(local, "List local signing keys")
    .split("\n")
    .map((line) => line.split(":"))
  const uploaded = new Set(
    identityCommandOutput(publicKeys, "List uploaded key fingerprints")
      .split("\n")
      .map((line) => line.split(":"))
      .filter((row) => row[0] === "fpr")
      .map((row) => row[9])
  )
  const matches = new Set<string>()
  for (const { fingerprint, primary } of localSigningKeys(rows, uploaded)) {
    try {
      assertUploadedSigningKey(ctx.keys, fingerprint, primary, ctx.account.email)
      matches.add(fingerprint)
    } catch {
      /* Other accounts' keys remain untouched. */
    }
  }
  if (matches.size !== 1)
    throw new Error(
      `Signing key is unset and ${matches.size} matching local signing keys were found. Configure the intended user.signingkey fingerprint; no key was generated or uploaded.`
    )
  return `${[...matches][0]}!`
}

async function configureSigning(
  ctx: SigningContext,
  directory: string,
  env: Record<string, string | undefined>
): Promise<void> {
  const scope =
    (await config(ctx, "extensions.worktreeConfig")) === "true" ? "--worktree" : "--local"
  if (!ctx.key) {
    ctx.key = await chooseSigningKey(ctx, directory, env)
    await backupRepositoryConfig(ctx.options, scope, ctx.run)
    identityCommandOutput(
      await git(ctx, ["config", scope, "user.signingkey", ctx.key]),
      "Configure matching repository signing key"
    )
  }
  const enabled = await git(ctx, ["config", "--bool", "--get", "commit.gpgsign"])
  if (enabled.stdout.trim() !== "true") {
    await backupRepositoryConfig(ctx.options, scope, ctx.run)
    identityCommandOutput(
      await git(ctx, ["config", scope, "commit.gpgsign", "true"]),
      "Enable repository commit signing"
    )
    const checked = await git(ctx, ["config", "--bool", "--get", "commit.gpgsign"])
    if (checked.stdout.trim() !== "true")
      throw new Error(
        "A command/environment override disables commit.gpgsign. Remove that override before committing."
      )
  }
}

export async function signingPreflight(
  account: GithubAccount,
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<SigningReceipt> {
  const ctx = await signingContext(account, options, run)
  return withUploadedKeyring(ctx, async (directory, env) => {
    await configureSigning(ctx, directory, env)
    const probe = `Swiz signing preflight ${randomUUID()}\n`
    const signed = await command(
      ctx,
      [
        ctx.program,
        "--batch",
        "--status-fd=2",
        "--armor",
        "--local-user",
        ctx.key,
        "--detach-sign",
      ],
      probe
    )
    identityCommandOutput(
      signed,
      "GPG signing probe; unlock the intended key or attach its hardware token"
    )
    const data = join(directory, "probe.txt")
    const signature = join(directory, "probe.asc")
    await Promise.all([Bun.write(data, probe), Bun.write(signature, signed.stdout)])
    const verified = verifiedSigningFingerprint(
      await command(
        ctx,
        [
          ctx.program,
          "--homedir",
          directory,
          "--batch",
          "--no-options",
          "--no-auto-key-retrieve",
          "--status-fd=2",
          "--verify",
          signature,
          data,
        ],
        undefined,
        env
      )
    )
    const created = statusValues(signed.stderr, "SIG_CREATED")
    if (created.length !== 1 || created[0]?.at(-1)?.toUpperCase() !== verified.fingerprint)
      throw new Error("GPG signing probe fingerprint mismatch.")
    assertUploadedSigningKey(
      ctx.keys,
      verified.fingerprint,
      verified.primaryFingerprint,
      account.email
    )
    return { ...verified, host: account.host, login: account.login, email: account.email }
  })
}

export async function signingPostflight(
  account: GithubAccount,
  options: IdentityOptions,
  sha: string,
  expected?: SigningReceipt,
  run: IdentityRunner = runIdentityCommand
): Promise<SigningReceipt> {
  const [receipt] = await verifyUploadedCommitSignatures(account, options, [sha], expected, run)
  return receipt!
}

/** Fetch the uploaded keys once for the entire group, retaining a fresh isolated keyring per push. */
export async function verifyUploadedCommitSignatures(
  account: GithubAccount,
  options: IdentityOptions,
  shas: string[],
  expected?: SigningReceipt,
  run: IdentityRunner = runIdentityCommand
): Promise<SigningReceipt[]> {
  if (shas.some((sha) => !/^[a-f0-9]{7,64}$/i.test(sha)))
    throw new Error("Postflight requires the exact created commit SHA.")
  const ctx = await signingContext(account, options, run)
  return withUploadedKeyring(ctx, async (_directory, env) => {
    const receipts: SigningReceipt[] = []
    for (const sha of shas) receipts.push(await verifyCommit(ctx, sha, env, expected))
    return receipts
  })
}

async function verifyCommit(
  ctx: SigningContext,
  sha: string,
  env: Record<string, string | undefined>,
  expected?: SigningReceipt
): Promise<SigningReceipt> {
  const { options, account } = ctx
  const commit = identityCommandOutput(
    await git(ctx, ["rev-parse", "--verify", `${sha}^{commit}`]),
    "Resolve committed SHA"
  )
  const object = identityCommandOutput(
    await git(ctx, ["cat-file", "commit", commit]),
    "Read commit signature"
  )
  const header = object.split("\n\n", 1)[0] ?? ""
  if (!/^gpgsig -----BEGIN PGP SIGNATURE-----$/m.test(header))
    throw new Error(`Commit ${commit} is unsigned or is not signed with OpenPGP. Do not push it.`)
  const email = header.match(/^committer .* <([^<>]+)> \d+ [+-]\d+$/m)?.[1]?.toLowerCase()
  if (email !== account.email)
    throw new Error(`Commit ${commit} committer does not match the selected GitHub identity.`)
  const verified = verifiedSigningFingerprint(
    await command(
      ctx,
      [
        "git",
        ...(options.gitArgs ?? []),
        "-c",
        "gpg.format=openpgp",
        "-c",
        `gpg.openpgp.program=${ctx.program}`,
        "verify-commit",
        "--raw",
        commit,
      ],
      undefined,
      env
    )
  )
  assertUploadedSigningKey(ctx.keys, verified.fingerprint, verified.primaryFingerprint, email)
  const receipt = { ...verified, email, host: account.host, login: account.login, sha: commit }
  if (
    expected &&
    (["fingerprint", "primaryFingerprint", "email", "host", "login"] as const).some(
      (key) => expected[key] !== receipt[key]
    )
  )
    throw new Error(`Commit ${commit} does not match the preflight key/account. Do not push it.`)
  return receipt
}
