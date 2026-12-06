#!/usr/bin/env bun

import {
  formatPreSkillShellCommandOutput,
  preSkillShellCommandDeny,
  preSkillShellCommandInputSchema,
} from "../src/dispatch/pre-skill-shell-command.ts"
import { runSwizHookAsMain, type SwizHook } from "../src/SwizHook.ts"
import { stripQuotedShellStrings } from "../src/utils/shell-patterns.ts"
import {
  evaluatePretooluseBannedCommands,
  hasSwizStashRetirement,
} from "./pretooluse-banned-commands.ts"
import protectSandbox from "./pretooluse-protect-sandbox.ts"

/** PowerShell's deletion cmdlet and built-in aliases are case-insensitive. */
const POWERSHELL_DELETE_COMMAND = String.raw`(?:Microsoft\.PowerShell\.Management\\)?(?:Remove-Item|del|erase|rd|ri|rm|rmdir)`
const POWERSHELL_QUOTED_DELETE_RE = new RegExp(
  String.raw`(&\s*|\.\s+)(["'])(${POWERSHELL_DELETE_COMMAND})\2(?=\s|$)`,
  "gi"
)
const POWERSHELL_DELETE_RE = new RegExp(
  String.raw`(?:^|[;|&\r\n{])\s*(?:\.\s+)?${POWERSHELL_DELETE_COMMAND}(?=\s|$)`,
  "i"
)

function hasPowerShellDeletion(command: string): boolean {
  // Unquote literal invocation targets before discarding quoted argument text.
  const normalized = command.replace(POWERSHELL_QUOTED_DELETE_RE, "$1$3")
  return POWERSHELL_DELETE_RE.test(stripQuotedShellStrings(normalized))
}

const preSkillShellCommandPolicy: SwizHook = {
  name: "preskillshellcommand-command-policy",
  event: "preSkillShellCommand",
  matcher: "Bash|PowerShell",
  timeout: 5,

  async run(rawInput) {
    const input = preSkillShellCommandInputSchema.parse(rawInput)
    const command = input.tool_input.command
    if (hasSwizStashRetirement(command)) {
      return preSkillShellCommandDeny(
        "Run stash retirement through an ordinary shell tool after the skill loads, so its recovery-entry workflow can be verified. Injected commands cannot establish that prerequisite."
      )
    }
    if (input.tool_name === "PowerShell" && hasPowerShellDeletion(command)) {
      return preSkillShellCommandDeny(
        "Do not use destructive PowerShell deletion in an injected skill command. Use a recoverable deletion workflow after the skill loads."
      )
    }
    // These checks have no task, skill-loading or delivery prerequisites.
    const policyInput = { ...input, tool_name: "Bash" }
    const sandbox = formatPreSkillShellCommandOutput(await protectSandbox.run(policyInput))
    if (sandbox.hookSpecificOutput?.permissionDecision === "deny") return sandbox
    const output = formatPreSkillShellCommandOutput(
      await evaluatePretooluseBannedCommands(policyInput)
    )
    return Object.keys(output).length > 0 ? output : sandbox
  },
}

export default preSkillShellCommandPolicy

if (import.meta.main) await runSwizHookAsMain(preSkillShellCommandPolicy)
