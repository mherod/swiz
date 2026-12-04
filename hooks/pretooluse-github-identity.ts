#!/usr/bin/env bun
import { GITHUB_IDENTITY_HOOK_TIMEOUT_SEC } from "../src/dispatch/timeouts.ts"
import { githubVerificationCooldownMessage } from "../src/gh-call-window.ts"
import {
  checkOfflinePushHook,
  offlineSigningEnrolled,
  prepareOfflineSigning,
} from "../src/git-offline-signing.ts"
import { signingPreflight } from "../src/git-signing.ts"
import { checkConfiguredFetch } from "../src/github-fetch-origin.ts"
import { type GitTransport, usesGithubSsh } from "../src/github-git-transport.ts"
import {
  type GithubInvocation,
  identityHookSignal,
  identityHookTargets,
  identityRecovery,
  rememberSigningReceipt,
  singleGitTransport,
} from "../src/github-hook-identity.ts"
import {
  configureGithubCredentialHelper,
  githubIdentities,
  type IdentityOptions,
  isGithubRepository,
  verifyDirectGithubAccount,
} from "../src/github-identity.ts"
import { withIdentityTiming } from "../src/github-identity-timing.ts"
import { isGithubIncidentError } from "../src/github-incident.ts"
import {
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"

async function checkTransport(
  transport: GitTransport,
  options: IdentityOptions,
  input: ShellHookInput
): Promise<string | undefined> {
  if (transport.command === "fetch") {
    const checked = await checkConfiguredFetch(input.tool_input?.command ?? "", options)
    if (checked !== undefined) return checked
  }
  if (transport.command === "push") await checkOfflinePushHook(options, transport.args)
  if (!(await usesGithubSsh(transport, options))) return undefined
  return transport.offline
    ? "Git will authenticate over SSH. PR and CI status require the GitHub API. Enrolled outgoing signatures are verified locally if GitHub verification is unavailable."
    : ""
}

async function checkTarget(
  target: GithubInvocation,
  signal: AbortSignal,
  input: ShellHookInput
): Promise<string> {
  const options = { ...target.options, signal }
  if (target.transport) {
    const result = await checkTransport(target.transport, options, input)
    if (result !== undefined) return result
  }
  if (target.repositoryOnly && !(await isGithubRepository(options))) return ""
  if (target.explicitSigning && (await offlineSigningEnrolled(options))) {
    const email = await prepareOfflineSigning(options)
    return `Local OpenPGP signing selected for ${email}. Git will verify outgoing signatures before push, using local verification during GitHub API incidents.`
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
  githubCooldownReason(input) {
    const targets = identityHookTargets(input).filter((item) => item.kind !== "config")
    const target = targets.find((item) => item.transport || item.kind === "commit")
    if (!target) return undefined
    if (targets.length > 1) return githubVerificationCooldownMessage("This command")
    if (target.transport?.command === "fetch") {
      return githubVerificationCooldownMessage(
        "Git fetch",
        "Git retains its configured credential checks before reading remote refs."
      )
    }
    return githubVerificationCooldownMessage(`Git ${target.transport?.command ?? "commit"}`)
  },
  async run(input, context) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    return await withIdentityTiming(async () => {
      let transport: GitTransport | undefined
      try {
        const targets = identityHookTargets(input).filter((target) => target.kind !== "config")
        if (!targets.length) return {}
        transport = singleGitTransport(targets)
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
        if (isGithubIncidentError(error)) throw error
        return preToolUseDeny(
          identityRecovery(
            error instanceof Error ? error : new Error("Identity verification failed."),
            transport
          )
        )
      }
    })
  },
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
