#!/usr/bin/env bun
import { GITHUB_IDENTITY_HOOK_TIMEOUT_SEC } from "../src/dispatch/timeouts.ts"
import { offlineSigningEnrolled, verifyOfflineCommit } from "../src/git-offline-signing.ts"
import type { SigningReceipt } from "../src/git-signing.ts"
import { signingPostflight } from "../src/git-signing.ts"
import {
  commitDidNotComplete,
  createdCommitSha,
  type GithubInvocation,
  identityHookSignal,
  identityHookTargets,
  identityRecovery,
  type ReceiptInput,
  takeSigningReceipt,
} from "../src/github-hook-identity.ts"
import {
  configureGithubCredentialHelper,
  githubIdentities,
  isGithubRepository,
} from "../src/github-identity.ts"
import { withIdentityTiming } from "../src/github-identity-timing.ts"
import { isGithubIncidentError } from "../src/github-incident.ts"
import {
  buildContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
} from "../src/SwizHook.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { hsoPostToolUseDenyBlock } from "../src/utils/hook-specific-output.ts"

async function processResult(
  input: ReceiptInput & { tool_response?: Parameters<typeof createdCommitSha>[0] },
  signal: AbortSignal
): Promise<SwizHookOutput> {
  const expected = takeSigningReceipt(input)
  const target = identityHookTargets(input).find((item) => item.kind !== "github")
  if (!target) return {}
  const sha = target.kind === "commit" ? createdCommitSha(input.tool_response) : undefined
  if (!sha && commitDidNotComplete(input.tool_response)) return {}
  if (target.kind === "commit" && !sha)
    return buildContextHookOutput(
      "PostToolUse",
      "No exact created commit SHA was present in the tool result. If the command committed successfully, run swiz gh --verify-signature <SHA> before pushing; this postflight has not verified a commit.",
      { rephrase: false }
    )
  return await checkResult(target, sha, expected, signal)
}

async function checkResult(
  target: GithubInvocation,
  sha: string | undefined,
  expected: SigningReceipt | undefined,
  signal: AbortSignal
): Promise<SwizHookOutput> {
  if (target.kind === "config") githubIdentities.clear()
  const options = { ...target.options, signal, signing: target.kind === "commit" }
  if (target.repositoryOnly && !(await isGithubRepository(options))) return {}
  if (target.explicitSigning && !expected && sha && (await offlineSigningEnrolled(options))) {
    const commit = await verifyOfflineCommit(options, sha)
    return buildContextHookOutput(
      "PostToolUse",
      `Commit ${commit} has a valid local OpenPGP signature. Uploaded-key verification will be attempted before push and deferred during GitHub API incidents.`,
      { rephrase: false }
    )
  }
  const account = await githubIdentities.resolve(target.args, options)
  if (!sha) {
    await configureGithubCredentialHelper(account, options)
    return buildContextHookOutput(
      "PostToolUse",
      `Git identity updated. Verified repository access as ${account.host}/${account.login}. Commit signing is checked separately.`,
      { rephrase: false }
    )
  }
  const receipt = await signingPostflight(account, options, sha, expected)
  return buildContextHookOutput(
    "PostToolUse",
    `Commit ${receipt.sha} is cryptographically signed by ${receipt.fingerprint}, uploaded to ${receipt.host}/${receipt.login}, with verified committer email ${receipt.email}.`,
    { rephrase: false }
  )
}

const hook: SwizHook<Record<string, any>> = {
  name: "posttooluse-github-identity",
  event: "postToolUse",
  matcher: "Bash",
  timeout: GITHUB_IDENTITY_HOOK_TIMEOUT_SEC,
  sideEffect: true,
  runDuringSkills: true,
  githubCooldownReason(input) {
    const sha = createdCommitSha(input.tool_response)
    if (!sha || !identityHookTargets(input).some((target) => target.kind === "commit"))
      return undefined
    return `Commit ${sha} was created locally. GitHub signature verification is unavailable and deferred. Retry swiz gh --verify-signature ${sha} when GitHub is available.`
  },
  async run(input, context) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    return await withIdentityTiming(async () => {
      try {
        return await processResult(input, identityHookSignal(context?.signal))
      } catch (error) {
        if (isGithubIncidentError(error)) throw error
        const reason = identityRecovery(
          error instanceof Error ? error : new Error("Identity verification failed.")
        )
        return { decision: "block", reason, hookSpecificOutput: hsoPostToolUseDenyBlock(reason) }
      }
    })
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
