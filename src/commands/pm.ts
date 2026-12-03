import type { Command } from "../types.ts"
import { runPmViaDaemon } from "./pm/client.ts"

export const pmCommand: Command = {
  name: "pm",
  description: "Manage npm packages through the daemon with pnpm project compatibility",
  usage: "swiz pm [options] <install|add|remove|update|run|exec|list|store> [arguments]",
  passthroughOptions: true,
  options: [
    { flags: "--help, -h", description: "Show package-manager commands and options" },
    { flags: "--frozen-lockfile", description: "Require a matching pnpm-lock.yaml" },
    { flags: "--filter <pattern>", description: "Select workspace packages" },
    { flags: "--dir, -C <path>", description: "Run in a different project directory" },
  ],
  async run(args) {
    process.exitCode = await runPmViaDaemon(args)
  },
}
