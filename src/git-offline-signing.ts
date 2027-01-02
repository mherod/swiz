import { fileURLToPath } from "node:url"
import { verifiedSigningFingerprint } from "./git-signing.ts"
import {
  effectiveCommitterEmail,
  githubRepositoryHost,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
  updateRepositoryGitConfig,
} from "./github-identity.ts"
import { CappedMap } from "./utils/capped-map.ts"
import type { SpawnWithTimeoutResult } from "./utils/process-utils.ts"
import { quotePosixShellArg, tokenizeShellSegment } from "./utils/shell-patterns.ts"

const HOOK_NAME = "swiz-offline-signatures"
const EVENT = `hook.${HOOK_NAME}.event`
const COMMAND = `hook.${HOOK_NAME}.command`
export const OFFLINE_SIGNERS = "swiz.offlineSigner"
const SIGNER_KEY = OFFLINE_SIGNERS.toLowerCase()
const ENABLED_KEYS = ["hook.pre-push.enabled", `hook.${HOOK_NAME}.enabled`]
const PUSH_KEYS = [SIGNER_KEY, COMMAND, ...ENABLED_KEYS]
const PUSH_PATTERN = `^(${PUSH_KEYS.map((key) => key.replaceAll(".", "\\.")).join("|")})$`

export function signingGit(
  options: IdentityOptions,
  args: string[],
  stdin?: string
): ReturnType<typeof runIdentityCommand> {
  return runIdentityCommand(["git", "--no-replace-objects", ...(options.gitArgs ?? []), ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
    stdin,
  })
}

function configOutput(result: SpawnWithTimeoutResult, key: string): string {
  if (
    result.exitCode === 1 &&
    !result.stderr &&
    !result.stdout &&
    !result.timedOut &&
    !result.aborted
  )
    return ""
  return identityCommandOutput(result, `Read ${key}`)
}

async function config(
  options: IdentityOptions,
  key: string,
  flags: string[] = [],
  all = false
): Promise<string> {
  const result = await signingGit(options, ["config", ...flags, all ? "--get-all" : "--get", key])
  return configOutput(result, key)
}

function keyHasEmail(listing: string, email: string): boolean {
  return listing.split("\n").some((line) => {
    const fields = line.split(":")
    if (fields[0] !== "uid" || /[redi]/.test(fields[1] ?? "")) return false
    const uid = fields[9]?.replace(/\\x([\da-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    )
    return (uid?.match(/<([^<>]+)>\s*$/)?.[1] ?? uid)?.toLowerCase() === email
  })
}

async function localSigner(options: IdentityOptions) {
  const [email, format, key, specific, generic] = await Promise.all([
    effectiveCommitterEmail(options),
    config(options, "gpg.format"),
    config(options, "user.signingkey"),
    config(options, "gpg.openpgp.program"),
    config(options, "gpg.program"),
  ])
  if (format && format !== "openpgp") throw new Error("Offline signing requires an OpenPGP key.")
  if (!/^(?:[A-F\d]{40}|[A-F\d]{64})!?$/i.test(key))
    throw new Error("Configure user.signingkey with the full local OpenPGP signing fingerprint.")
  const fingerprint = key.replace(/!$/, "").toUpperCase()
  const listed = await runIdentityCommand(
    [specific || generic || "gpg", "--batch", "--with-colons", "--list-secret-keys", fingerprint],
    {
      cwd: options.cwd,
      env: options.env ?? process.env,
      signal: options.signal,
    }
  )
  if (!keyHasEmail(identityCommandOutput(listed, "Read local signing key"), email))
    throw new Error(`The local signing key has no active user ID for ${email}.`)
  return { email, fingerprint, exact: key.endsWith("!") }
}

function hasVerifier(list: string): boolean {
  return list.split("\n").includes(HOOK_NAME)
}

async function requireHookSupport(options: IdentityOptions, cmd: string): Promise<void> {
  const probe = await signingGit(options, [
    "-c",
    `${COMMAND}=${cmd}`,
    "-c",
    `${EVENT}=pre-push`,
    "hook",
    "list",
    "pre-push",
  ])
  if (probe.exitCode !== 0 || !hasVerifier(probe.stdout))
    throw new Error("Offline signing requires Git with enabled config-based pre-push hooks.")
}

function verifierCommand(bun = process.execPath): string {
  const path = fileURLToPath(new URL("./git-offline-push.ts", import.meta.url))
  return `${quotePosixShellArg(bun)} --no-env-file --config=/dev/null ${quotePosixShellArg(path)}`
}

const ownCommand = verifierCommand()
let alternate: { command: string; bun: string } | undefined

function verifierBun(command: string): string | undefined {
  if (alternate?.command === command) return alternate.bun
  // Rebuild the entire command so only Bun's absolute path can vary. Even bunx
  // can have the same bytes as Bun but behave differently based on argv[0].
  const [bun] = tokenizeShellSegment(command)
  return bun && command === verifierCommand(bun) ? bun : undefined
}

async function matchesVerifierCommand(command: string, signal?: AbortSignal): Promise<boolean> {
  if (command === ownCommand) return true
  const bun = verifierBun(command)
  if (!bun) return false
  try {
    const { identicalBunExecutables } = await import("./commands/daemon/bun-comparison.ts")
    // Reuse only the parsed path. The files behind both paths can change at any time.
    if (!(await identicalBunExecutables(process.execPath, bun, signal))) return false
    alternate = { command, bun }
    return true
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

async function installPushVerifier(options: IdentityOptions, signer: string): Promise<void> {
  const [event, existing, signers] = await Promise.all([
    config(options, EVENT, ["--local"], true),
    config(options, COMMAND, ["--local"]),
    config(options, OFFLINE_SIGNERS, ["--local"], true),
  ])
  if (
    (event && event !== "pre-push") ||
    (existing && !(await matchesVerifierCommand(existing, options.signal)))
  )
    throw new Error(`The named Git hook ${HOOK_NAME} is already configured differently.`)
  const cmd = existing || ownCommand
  if (!event || !existing || !signers.split("\n").includes(signer)) {
    await requireHookSupport(options, cmd)
    await updateRepositoryGitConfig(
      options,
      runIdentityCommand,
      [
        ["--replace-all", COMMAND, cmd],
        ["--replace-all", EVENT, "pre-push"],
        ["--fixed-value", "--replace-all", OFFLINE_SIGNERS, signer, signer],
      ],
      "Register repository pre-push signature verification"
    )
  }
  await checkActiveHook(options, [], cmd)
}

function parsePushConfig(output: string) {
  let enrolled = false
  let command = ""
  const flags = new Set<string>()

  // Git emits key LF value NUL, or just key NUL for a valueless entry. Values can
  // contain newlines. Any signer enrolls the repo, but only the last command wins.
  for (const entry of output.split("\0")) {
    if (!entry) continue
    const separator = entry.indexOf("\n")
    const key = separator < 0 ? entry : entry.slice(0, separator)
    const value = separator < 0 ? "" : entry.slice(separator + 1)
    if (key === SIGNER_KEY) enrolled ||= !!value.trim()
    else if (key === COMMAND) command = value.trim()
    else if (ENABLED_KEYS.includes(key)) {
      // Unless every occurrence is literally true, ask Git to resolve the full
      // sequence. Even an overridden malformed boolean can invalidate the read.
      if (value !== "true") flags.add(key)
    } else throw new Error("Unexpected Git pre-push configuration.")
  }
  return { enrolled, command, flags }
}

// A warm daemon can avoid listing hooks for unenrolled repositories. This is only
// a scheduling hint. A fresh Git query always controls whether verification runs.
const unenrolled = new CappedMap<string, true>(64)

async function checkoutKey(cwd: string) {
  const { getCanonicalPathHash } = await import("./git-helpers.ts")
  return getCanonicalPathHash(cwd)
}

async function readPushHook(options: IdentityOptions, skip: boolean) {
  // A fresh CLI in an enrolled checkout needs neither a path lookup nor Git helpers.
  const key = unenrolled.size ? await checkoutKey(options.cwd) : undefined
  const list = () => signingGit(options, ["hook", "list", "pre-push"])
  const [result, listed] = await Promise.all([
    signingGit(options, ["config", "--null", "--get-regexp", PUSH_PATTERN]),
    skip || (key && unenrolled.get(key)) ? undefined : list(),
  ])
  const output = configOutput(result, "pre-push configuration")
  if (result.exitCode === 0 && !output.endsWith("\0"))
    throw new Error("Incomplete Git pre-push configuration.")
  const settings = parsePushConfig(output)
  if (!settings.enrolled) unenrolled.set(key ?? (await checkoutKey(options.cwd)), true)
  else if (key) unenrolled.delete(key)
  return { ...settings, hooks: () => listed ?? list() }
}

async function checkActiveHook(options: IdentityOptions, args: string[], verifiedCommand?: string) {
  const skip = args.includes("--no-verify")
  const settings = await readPushHook(options, skip)
  if (!settings.enrolled && !verifiedCommand) return
  if (skip) throw new Error("Offline signatures require the Git pre-push hook.")
  const [active, enabled] = await Promise.all([
    settings.hooks(),
    Promise.all([...settings.flags].map((flag) => config(options, flag, ["--bool"]))),
  ])
  if (
    enabled.includes("false") ||
    !hasVerifier(identityCommandOutput(active, "Check active pre-push hooks")) ||
    (settings.command !== verifiedCommand &&
      !(await matchesVerifierCommand(settings.command, options.signal)))
  )
    throw new Error("The repository's GitHub pre-push signature verifier must be active.")
}

/** Older or differently configured Git clients under Swiz must also enforce enrolled signatures. */
export async function checkOfflinePushHook(
  options: IdentityOptions,
  args: string[]
): Promise<void> {
  await checkActiveHook(options, args)
}

export async function prepareOfflineSigning(options: IdentityOptions): Promise<string> {
  const [signer, host] = await Promise.all([localSigner(options), githubRepositoryHost(options)])
  if (!host) throw new Error("Offline GitHub signing requires a recognized GitHub origin.")
  await installPushVerifier(options, JSON.stringify([signer.email, host]))
  return signer.email
}

/** Enrollment is per repository and committer. Other identities keep their online preflight. */
export async function offlineSigningEnrolled(options: IdentityOptions): Promise<boolean> {
  const registrations = await config(options, OFFLINE_SIGNERS, ["--local"], true)
  if (!registrations) return false
  const [email, host] = await Promise.all([
    effectiveCommitterEmail(options),
    githubRepositoryHost(options),
  ])
  return registrations.split("\n").includes(JSON.stringify([email, host]))
}

export async function verifyOfflineCommit(options: IdentityOptions, sha: string): Promise<string> {
  if (!/^[a-f\d]{7,64}$/i.test(sha)) throw new Error("Expected the exact created commit SHA.")
  const [signer, commit, signature] = await Promise.all([
    localSigner(options),
    signingGit(options, ["show", "-s", "--format=%H%x09%ce", sha]),
    signingGit(options, ["verify-commit", "--raw", sha]),
  ])
  const [full, email] = identityCommandOutput(commit, "Read local commit identity").split("\t")
  const valid = verifiedSigningFingerprint(signature)
  const matches =
    valid.fingerprint === signer.fingerprint ||
    (!signer.exact && valid.primaryFingerprint === signer.fingerprint)
  if (!matches || email?.toLowerCase() !== signer.email)
    throw new Error(
      "Local commit signature or committer differs from the configured signing identity."
    )
  return full!
}
