import { basename, isAbsolute, normalize } from "node:path"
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
import { identicalFiles } from "./utils/identical-files.ts"
import { quotePosixShellArg, tokenizeShellSegment } from "./utils/shell-patterns.ts"

const HOOK_NAME = "swiz-offline-signatures"
const EVENT = `hook.${HOOK_NAME}.event`
const COMMAND = `hook.${HOOK_NAME}.command`
export const OFFLINE_SIGNERS = "swiz.offlineSigner"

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

async function config(
  options: IdentityOptions,
  key: string,
  flags: string[] = [],
  all = false
): Promise<string> {
  const result = await signingGit(options, ["config", ...flags, all ? "--get-all" : "--get", key])
  if (result.exitCode === 1 && !result.stderr) return ""
  return identityCommandOutput(result, `Read ${key}`)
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

async function matchesVerifierCommand(command: string, signal?: AbortSignal): Promise<boolean> {
  if (command === verifierCommand()) return true
  // Rebuild the entire command so only Bun's absolute path can vary. Even bunx
  // can have the same bytes as Bun but behave differently based on argv[0].
  const [bun] = tokenizeShellSegment(command)
  if (
    !bun ||
    !isAbsolute(bun) ||
    normalize(bun) !== bun ||
    !["bun", "bun.exe"].includes(basename(bun)) ||
    command !== verifierCommand(bun) ||
    !Bun.which(bun)
  )
    return false
  try {
    return await identicalFiles(process.execPath, bun, signal)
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
  const cmd = existing || verifierCommand()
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
  await checkActiveHook(options, cmd)
}

async function checkActiveHook(options: IdentityOptions, verifiedCommand?: string): Promise<void> {
  const [active, effective, eventEnabled, hookEnabled] = await Promise.all([
    signingGit(options, ["hook", "list", "pre-push"]),
    config(options, COMMAND),
    config(options, "hook.pre-push.enabled", ["--bool"]),
    config(options, `hook.${HOOK_NAME}.enabled`, ["--bool"]),
  ])
  if (
    eventEnabled === "false" ||
    hookEnabled === "false" ||
    !hasVerifier(identityCommandOutput(active, "Check active pre-push hooks")) ||
    (effective !== verifiedCommand && !(await matchesVerifierCommand(effective, options.signal)))
  )
    throw new Error("The repository's GitHub pre-push signature verifier must be active.")
}

/** Older or differently configured Git clients under Swiz must also enforce enrolled signatures. */
export async function checkOfflinePushHook(
  options: IdentityOptions,
  args: string[]
): Promise<void> {
  if (!(await config(options, OFFLINE_SIGNERS, [], true))) return
  if (args.includes("--no-verify"))
    throw new Error("Offline signatures require the Git pre-push hook.")
  await checkActiveHook(options)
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
