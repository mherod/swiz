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

type GitDeliveryCommand = { args: string[]; offline: boolean }

function wrappedGithubCommand(args: string[]): GitDeliveryCommand | null {
  if (args[0] !== "gh" || !["--with-repo-account", "--with-active-account"].includes(args[1] ?? ""))
    return null
  const index = args.indexOf("--")
  const flags = args.slice(2, index)
  if (index < 2 || flags.some((flag) => flag !== "--offline") || args[index + 1] !== "git")
    return null
  return isGitTransportCommand(args[index + 2])
    ? { args: args.slice(index + 2), offline: flags.includes("--offline") }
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
