#!/usr/bin/env bun
import { GITHUB_IDENTITY_HOOK_TIMEOUT_SEC } from "../src/dispatch/timeouts.ts"
import { GhCallLimitReached } from "../src/gh-call-window.ts"
import {
  checkOfflinePushHook,
  offlineSigningEnrolled,
  prepareOfflineSigning,
} from "../src/git-offline-signing.ts"
import { signingPreflight } from "../src/git-signing.ts"
import {
  type GithubInvocation,
  identityHookSignal,
  identityHookTargets,
  identityRecovery,
  rememberSigningReceipt,
} from "../src/github-hook-identity.ts"
import {
  configureGithubCredentialHelper,
  githubIdentities,
  isGithubRepository,
  verifyDirectGithubAccount,
} from "../src/github-identity.ts"
import { withIdentityTiming } from "../src/github-identity-timing.ts"
import {
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"

async function checkTarget(
  target: GithubInvocation,
  signal: AbortSignal,
  input: ShellHookInput
): Promise<string> {
  const options = { ...target.options, signal }
  if (target.pushArgs) await checkOfflinePushHook(options, target.pushArgs)
  if (target.repositoryOnly && !(await isGithubRepository(options))) return ""
  if (target.explicitSigning && (await offlineSigningEnrolled(options))) {
    const email = await prepareOfflineSigning(options)
    return `Local OpenPGP signing selected for ${email}. Git will verify outgoing signatures against GitHub before push.`
  }
  const account = await githubIdentities.resolve(target.args, options)
  if (target.directGh) await verifyDirectGithubAccount(account, options)
  const configured = await configureGithubCredentialHelper(account, options)
  if (target.kind === "commit") {
    const receipt = await signingPreflight(account, options)
    rememberSigningReceipt(input, receipt)
    return `GPG signing verified for ${account.host}/${account.login} (${account.email}); key ${receipt.fingerprint}.`
  }
  return configured
    ? `Repository HTTPS Git credentials now follow ${account.email} → ${account.host}/${account.login}. Swiz uses this account per command; use swiz gh for direct GitHub CLI calls.`
    : ""
}

const hook: SwizShellHook = {
  name: "pretooluse-github-identity",
  event: "preToolUse",
  matcher: "Bash",
  timeout: GITHUB_IDENTITY_HOOK_TIMEOUT_SEC,
  async run(input, context) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    return await withIdentityTiming(async () => {
      try {
        const targets = identityHookTargets(input).filter((target) => target.kind !== "config")
        if (!targets.length) return {}
        const signal = identityHookSignal(context?.signal)
        const messages: string[] = []
        for (const target of targets) {
          const message = await checkTarget(target, signal, input)
          if (message) messages.push(message)
        }
        return messages.length
          ? preToolUseAllowWithContext("", messages.join("\n"), { rephrase: false })
          : {}
      } catch (error) {
        if (error instanceof GhCallLimitReached) throw error
        return preToolUseDeny(
          identityRecovery(
            error instanceof Error ? error : new Error("Identity verification failed.")
          )
        )
      }
    })
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
