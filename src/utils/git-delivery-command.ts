import { basename, join } from "node:path"

export function isInstalledDeliveryScript(
  path: string,
  home: string,
  script: "github-delivery.sh" | "git-credential-for-account.mjs"
): boolean {
  return [".claude", ".codex", ".agents", ".gemini"].some(
    (dir) => path === join(home, dir, "skills/scripts", script)
  )
}

export type GitTransportCommand = "fetch" | "ls-remote" | "pull" | "push"

export function isGitTransportCommand(value?: string): value is GitTransportCommand {
  return value === "fetch" || value === "ls-remote" || value === "pull" || value === "push"
}

type GithubDeliveryArgs = { args: string[]; account?: string; cwd?: string }
type GitDeliveryCommand = GithubDeliveryArgs & { offline: boolean }

/** Options belonging to the launcher, before the gh command or Git transport selector. */
export function deliveryGithubArgs(args: string[]): GithubDeliveryArgs {
  let account: string | undefined
  let cwd: string | undefined
  let index = 0
  while (index < args.length) {
    const option = args[index]
    if (option === "--account") account = args[++index]
    else if (option === "--cwd") cwd = args[++index]
    else if (option !== "--incident-exit") break
    index++
  }
  return { args: args.slice(index), account, cwd }
}

function wrappedGithubCommand(args: string[]): GitDeliveryCommand | null {
  if (args[0] !== "gh") return null
  const { args: command, account, cwd } = deliveryGithubArgs(args.slice(1))
  if (!["--with-repo-account", "--with-active-account"].includes(command[0] ?? "")) return null
  const index = command.indexOf("--")
  const flags = command.slice(1, index)
  if (index < 1 || flags.some((flag) => flag !== "--offline") || command[index + 1] !== "git")
    return null
  return isGitTransportCommand(command[index + 2])
    ? { args: command.slice(index + 2), offline: flags.includes("--offline"), account, cwd }
    : null
}

/** The two public spellings of the skills repository's Git transport launcher. */
export function gitDeliveryCommand(tokens: string[]): GitDeliveryCommand | null {
  const offset = ["sh", "bash"].includes(basename(tokens[0] ?? "")) ? 1 : 0
  if (basename(tokens[offset] ?? "") !== "github-delivery.sh") return null
  const args = tokens.slice(offset + 1)
  if (args[0] !== "git") return wrappedGithubCommand(args)
  const offline = args[1] === "--offline"
  const index = offline ? 2 : 1
  return isGitTransportCommand(args[index]) ? { args: args.slice(index), offline } : null
}
