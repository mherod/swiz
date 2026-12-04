import { assertGhCallAvailable, reserveGhCall } from "../gh-call-window.ts"
import { acquireGhSlot } from "../gh-rate-limit.ts"
import { signingPostflight, signingPreflight } from "../git-signing.ts"
import { configureGithubCredentialHelper, githubIdentities } from "../github-identity.ts"
import type { Command } from "../types.ts"

export const ghCommand: Command = {
  name: "gh",
  description: "Run GitHub CLI with the account verified for this checkout's Git email",
  usage: "swiz gh [--identity | --check-signing | --verify-signature SHA | <gh arguments>]",
  passthroughOptions: true,
  options: [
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
    if (!args.length || args[0] === "auth")
      throw new Error("Use swiz gh <command>; manage saved logins with gh auth directly.")
    const special = ["--identity", "--check-signing", "--verify-signature"].includes(args[0]!)
    if (special && args.length !== (args[0] === "--verify-signature" ? 2 : 1))
      throw new Error("Unexpected identity/signing arguments.")
    const options = { cwd: process.cwd(), signal: AbortSignal.timeout(25_000) }
    assertGhCallAvailable()
    const account = await githubIdentities.resolve(special ? [] : args, options)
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
    await acquireGhSlot()
    reserveGhCall()
    const child = Bun.spawn(["gh", ...args], {
      cwd: options.cwd,
      env: account.environment(),
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exitCode = await child.exited
  },
}
