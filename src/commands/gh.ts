import { nativeApiPlan, runNativeApi } from "../gh-api-command.ts"
import { assertGhCallAvailable, reserveGhCall } from "../gh-call-window.ts"
import { nativeJsonPlan, runNativeJson } from "../gh-json-command.ts"
import { isLocalGhCommand } from "../gh-local.ts"
import { runGhPassthrough } from "../gh-passthrough.ts"
import { acquireGhSlot } from "../gh-rate-limit.ts"
import { prepareOfflineSigning } from "../git-offline-signing.ts"
import { signingPostflight, signingPreflight } from "../git-signing.ts"
import {
  cleanGithubEnvironment,
  configureGithubCredentialHelper,
  type GithubAccount,
  githubIdentities,
} from "../github-identity.ts"
import { githubTokenName } from "../github-identity-probe.ts"
import type { Command } from "../types.ts"

const signingArgumentCounts = new Map([
  ["--identity", 1],
  ["--check-signing", 1],
  ["--verify-signature", 2],
  ["--enable-offline-signing", 1],
])

async function runGithubOperation(
  args: string[],
  account: GithubAccount,
  cwd: string
): Promise<void> {
  const credentials = {
    host: account.host,
    token: account.environment({})[githubTokenName(account.host)]!,
  }
  const api = nativeApiPlan(args)
  if (api) return runNativeApi(api, credentials, cwd)
  const json = nativeJsonPlan(args)
  if (json) return runNativeJson(json, credentials, cwd)
  await acquireGhSlot()
  reserveGhCall()
  process.exitCode = await runGhPassthrough(args, { cwd, env: account.environment() })
}

function validateArguments(args: string[]): number | undefined {
  if (!args.length || args[0] === "auth")
    throw new Error("Use swiz gh <command> and manage saved logins with gh auth directly.")
  const expectedCount = signingArgumentCounts.get(args[0]!)
  if (expectedCount !== undefined && args.length !== expectedCount)
    throw new Error("Unexpected identity/signing arguments.")
  return expectedCount
}

export const ghCommand: Command = {
  name: "gh",
  description: "Access GitHub over HTTPS with the account verified for this checkout's Git email",
  usage:
    "swiz gh [--identity | --enable-offline-signing | --check-signing | --verify-signature SHA | <gh arguments>]",
  passthroughOptions: true,
  options: [
    {
      flags: "--enable-offline-signing",
      description:
        "Register local signing and GitHub verification at push for this checkout's committer",
    },
    {
      flags: "--identity",
      description: "Show the verified host, account and effective committer email",
    },
    {
      flags: "--check-signing",
      description: "Configure repository credentials and check OpenPGP signing",
    },
    {
      flags: "--verify-signature <SHA>",
      description: "Verify an exact commit against the account's uploaded keys",
    },
  ],
  async run(args) {
    const options = { cwd: process.cwd(), signal: AbortSignal.timeout(25_000) }
    const expectedCount = validateArguments(args)
    if (isLocalGhCommand(args)) {
      reserveGhCall()
      process.exitCode = await runGhPassthrough(args, {
        cwd: options.cwd,
        env: { ...cleanGithubEnvironment(process.env), GH_NO_UPDATE_NOTIFIER: "1" },
      })
      return
    }
    if (args[0] === "--enable-offline-signing") {
      const email = await prepareOfflineSigning(options)
      console.log(
        `Offline signing enabled for ${email}. Use git commit -S. Outgoing signatures are verified locally during GitHub API incidents; uploaded-key verification is deferred.`
      )
      return
    }
    assertGhCallAvailable()
    const account = await githubIdentities.resolve(expectedCount === undefined ? args : [], options)
    if (args[0] === "--identity") {
      console.log(
        JSON.stringify({ host: account.host, login: account.login, email: account.email })
      )
      return
    }
    if (args[0] === "--check-signing") {
      await configureGithubCredentialHelper(account, options)
      console.log(JSON.stringify(await signingPreflight(account, options)))
      return
    }
    if (args[0] === "--verify-signature") {
      console.log(JSON.stringify(await signingPostflight(account, options, args[1]!)))
      return
    }
    await runGithubOperation(args, account, options.cwd)
  },
}
