#!/usr/bin/env bun
/** Require a command-scoped registry for dependency installs, unless explicitly offline. */

import { preToolUseDeny, runSwizHookAsMain, type SwizShellHook } from "../src/SwizHook.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { findInstallWithoutRegistry } from "../src/utils/dependency-commands.ts"

export { findInstallWithoutRegistry } from "../src/utils/dependency-commands.ts"

const hook: SwizShellHook = {
  name: "pretooluse-install-registry",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,
  run(input) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    const violation = findInstallWithoutRegistry(input.tool_input?.command ?? "")
    if (!violation) return {}
    return preToolUseDeny(
      [
        `Blocked ${violation.command}: dependency installs must specify a registry in the command invocation.`,
        "Use --registry=<registry-url> (or --registry <registry-url>) on each install command; choose the registry appropriate for this project.",
        "For modern Yarn, use YARN_NPM_REGISTRY_SERVER=<registry-url> yarn install.",
        "Offline installs are allowed with --offline, or YARN_ENABLE_NETWORK=0 yarn install. --prefer-offline and --frozen-lockfile alone can still access the network.",
        "To reuse compatible dependencies from an existing worktree checkout without an online registry, copy its node_modules with:",
        '  ditto "/path/to/existing-worktree/node_modules" "/path/to/current-worktree/node_modules"',
        "Use a checkout with the same lockfile, platform, and runtime; verify any workspace symlinks still point to the intended checkout.",
      ].join("\n\n")
    )
  },
}

export default hook

if (import.meta.main) await runSwizHookAsMain(hook)
