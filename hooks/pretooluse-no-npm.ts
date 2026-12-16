#!/usr/bin/env bun
/**
 * PreToolUse hook: Redirect implausible package-manager usage.
 * Main guardrail: prevent blind npm/npx usage when project signals indicate a non-npm setup.
 *
 * Dual-mode: exports a SwizShellHook for inline dispatch and remains
 * executable as a standalone script for backwards compatibility and testing.
 */

import { resolve } from "node:path"
import { extractExecutableSubcommands } from "../src/command-utils.ts"
import { resolveShellCwd } from "../src/cwd.ts"
import { expandHomeVars, getHomeDirOrNull } from "../src/home.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { evaluateBunCommandPolicy } from "../src/utils/bun-command-policy.ts"
import { isPackageCacheMaintenance } from "../src/utils/disk-recovery.ts"
import { detectPackageManagerDetails, type PackageManager } from "../src/utils/package-detection.ts"
import { splitShellSegments, tokenizeShellSegment } from "../src/utils/shell-patterns.ts"
import { isConfiguredSkillPath, resolveCanonical } from "./sandbox-path-utils.ts"

// Equivalent subcommands across package managers
interface CmdMap {
  install: string
  add: string
  addDev: string
  addGlobal: string
  remove: string
  run: string
  test: string
  exec: string
  dlx: string
  update: string
  ci: string
}

const CMD: Record<PackageManager, CmdMap> = {
  bun: {
    install: "bun install",
    add: "bun add <pkg>",
    addDev: "bun add -D <pkg>",
    addGlobal: "bun add -g <pkg>",
    remove: "bun remove <pkg>",
    run: "bun run <script>",
    test: "bun test",
    exec: "bunx <cmd>",
    dlx: "bunx <pkg>",
    update: "bun update",
    ci: "bun install --frozen-lockfile",
  },
  pnpm: {
    install: "pnpm install",
    add: "pnpm add <pkg>",
    addDev: "pnpm add -D <pkg>",
    addGlobal: "pnpm add -g <pkg>",
    remove: "pnpm remove <pkg>",
    run: "pnpm run <script>",
    test: "pnpm test",
    exec: "pnpm exec <cmd>",
    dlx: "pnpm dlx <pkg>",
    update: "pnpm update",
    ci: "pnpm install --frozen-lockfile",
  },
  yarn: {
    install: "yarn install",
    add: "yarn add <pkg>",
    addDev: "yarn add -D <pkg>",
    addGlobal: "yarn global add <pkg>",
    remove: "yarn remove <pkg>",
    run: "yarn run <script>",
    test: "yarn test",
    exec: "yarn exec <cmd>",
    dlx: "yarn dlx <pkg>",
    update: "yarn upgrade",
    ci: "yarn install --frozen-lockfile",
  },
  npm: {
    install: "npm install",
    add: "npm install <pkg>",
    addDev: "npm install -D <pkg>",
    addGlobal: "npm install -g <pkg>",
    remove: "npm uninstall <pkg>",
    run: "npm run <script>",
    test: "npm test",
    exec: "npm exec <cmd>",
    dlx: "npx <pkg>",
    update: "npm update",
    ci: "npm ci",
  },
}

function buildDeny(from: string, to: string, pm: PackageManager): SwizHookOutput {
  return preToolUseDeny(
    `Use ${pm} instead. Project signals suggest ${pm} is the expected package manager.\n\n` +
      `  ${from}  →  ${to}`
  )
}

const SUBCMD_MAP: Record<string, keyof CmdMap> = {
  ci: "ci",
  exec: "exec",
  dlx: "dlx",
  run: "run",
  start: "run",
  test: "test",
  t: "test",
  update: "update",
  up: "update",
  upgrade: "update",
}

const REMOVE_SUBCMDS = new Set(["uninstall", "remove", "rm", "un", "r", "unlink"])
const INSTALL_SUBCMDS = new Set(["install", "i", "add"])

function classifySubcmd(subcmd: string, args: string): keyof CmdMap | null {
  if (INSTALL_SUBCMDS.has(subcmd)) {
    if (args.includes("-g")) return "addGlobal"
    if (args.includes("-D") || args.includes("--save-dev")) return "addDev"
    if (args.trim().length > 0 || subcmd === "add") return "add"
    return "install"
  }
  if (subcmd === "") return "install"
  if (REMOVE_SUBCMDS.has(subcmd)) return "remove"
  return SUBCMD_MAP[subcmd] ?? null
}

function isImplausibleInvocation(
  invoked: string,
  pm: PackageManager,
  signals: ReadonlySet<PackageManager>
): boolean {
  if (invoked === "npm" || invoked === "npx") return pm !== "npm" && !signals.has("npm")
  if (invoked === "yarn") return pm === "bun" || pm === "pnpm"
  return false
}

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"])
const PACKAGE_MANAGER_COMMANDS = new Set(["npm", "npx", "yarn", "pnpm", "pnpx", "bun", "bunx"])
const SHELL_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const MAX_SUBCOMMAND_DEPTH = 5

interface ParsedInvocation {
  invoked: string
  subcmd: string
  rest: string
  args: string[]
}

function packageManagerTokenIndex(tokens: string[]): number | null {
  let index = 0
  while (SHELL_ASSIGNMENT_RE.test(tokens[index] ?? "")) index++
  if (tokens[index] === "command") {
    index++
    while ((tokens[index] ?? "").startsWith("-")) index++
  }
  return PACKAGE_MANAGER_COMMANDS.has(tokens[index] ?? "") ? index : null
}

function parseSegment(segment: string): ParsedInvocation | null {
  const tokens = tokenizeShellSegment(segment)
  const invokedIndex = packageManagerTokenIndex(tokens)
  if (invokedIndex === null) return null

  return {
    invoked: tokens[invokedIndex]!.toLowerCase(),
    subcmd: tokens[invokedIndex + 1]?.toLowerCase() ?? "",
    rest: tokens.slice(invokedIndex + 2).join(" "),
    args: tokens.slice(invokedIndex + 1),
  }
}

function parseInvocations(command: string, depth = 0): ParsedInvocation[] {
  if (depth > MAX_SUBCOMMAND_DEPTH) return []
  const normalized = command.normalize("NFKC")
  const invocations = extractExecutableSubcommands(normalized).flatMap((subcommand) =>
    parseInvocations(subcommand, depth + 1)
  )

  for (const segment of splitShellSegments(normalized)) {
    const parsed = parseSegment(segment)
    if (parsed) invocations.push(parsed)
  }
  return invocations
}

function buildImplausibleDeny(parsed: ParsedInvocation, pm: PackageManager): SwizHookOutput {
  const { invoked, subcmd, rest } = parsed
  const target = CMD[pm]

  if (PACKAGE_RUNNERS.has(invoked)) {
    return buildDeny(`${invoked} <pkg>`, target.dlx, pm)
  }

  const kind = classifySubcmd(subcmd, rest)
  if (kind) {
    const fromCmd = CMD[invoked as PackageManager]?.[kind] ?? `${invoked} ${subcmd}`
    return buildDeny(fromCmd, target[kind], pm)
  }

  return buildDeny(`${invoked} ${subcmd}`, `${pm} ${subcmd}`, pm)
}

function buildAcceptedInvocation(
  parsed: ParsedInvocation,
  pm: PackageManager,
  signals: ReadonlySet<PackageManager>
): SwizHookOutput {
  const npmSignalReason =
    pm !== "npm" && signals.has("npm") ? " because npm project signals are also present" : ""
  return preToolUseAllow(
    `Continue in ${pm}-preferred package-command mode: '${parsed.invoked}' is accepted here${npmSignalReason}.`
  )
}

async function evaluateBunInvocations(
  invocations: ParsedInvocation[],
  cwd: string
): Promise<
  { output: SwizHookOutput; denied: true } | { output: SwizHookOutput | null; denied: false }
> {
  let output: SwizHookOutput | null = null
  for (const invocation of invocations) {
    if (invocation.invoked !== "bun") continue
    const policy = await evaluateBunCommandPolicy(invocation.args, cwd)
    if (policy.denial) return { output: preToolUseDeny(policy.denial), denied: true }
    output = preToolUseAllow(
      `${policy.intent === "runtime" ? "Bun runtime selected by explicit invocation" : "Bun package operation accepted"}. ${policy.context}`
    )
  }
  return { output, denied: false }
}

async function evaluatePackageInvocations(
  invocations: ParsedInvocation[],
  cwd: string,
  bunOutput: SwizHookOutput | null
): Promise<SwizHookOutput> {
  const detection = await detectPackageManagerDetails(cwd)
  if (!detection) return bunOutput ?? {}
  const { packageManager: pm, signals } = detection
  let implausible: ParsedInvocation | undefined
  for (const parsed of invocations) {
    if (!isImplausibleInvocation(parsed.invoked, pm, signals)) continue
    if (await executesSkillFile(parsed, cwd)) continue
    implausible = parsed
    break
  }

  if (!implausible) {
    return bunOutput ?? buildAcceptedInvocation(invocations[0]!, pm, signals)
  }

  return buildImplausibleDeny(implausible, pm)
}

/** A runtime wrapper for installed skill code does not manage project dependencies. */
async function executesSkillFile(parsed: ParsedInvocation, cwd: string): Promise<boolean> {
  if (!PACKAGE_RUNNERS.has(parsed.invoked) && !["exec", "run"].includes(parsed.subcmd)) {
    return false
  }
  const home = getHomeDirOrNull()
  if (!home) return false
  const canonicalHome = await resolveCanonical(home)
  for (const token of parsed.args) {
    if (token.startsWith("-") || !token.includes("/")) continue
    const path = await resolveCanonical(resolve(cwd, expandHomeVars(token, home)))
    if (
      (await isConfiguredSkillPath(path, canonicalHome, cwd)) &&
      (await Bun.file(path).exists())
    ) {
      return true
    }
  }
  return false
}

async function evaluate(input: ShellHookInput): Promise<SwizHookOutput> {
  if (!isShellTool(input.tool_name ?? "")) return {}

  const command: string = input.tool_input?.command ?? ""
  const invocations = parseInvocations(command).filter(
    ({ invoked, args }) => !isPackageCacheMaintenance([invoked, ...args])
  )
  if (invocations.length === 0) return {}

  const { cwd } = resolveShellCwd(input)
  const bun = await evaluateBunInvocations(invocations, cwd)
  if (bun.denied) return bun.output
  return await evaluatePackageInvocations(invocations, cwd, bun.output)
}

const pretoolusNoNpm: SwizShellHook = {
  name: "pretooluse-no-npm",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,

  run(input) {
    return evaluate(input as ShellHookInput)
  },
}

export default pretoolusNoNpm

// ─── Standalone execution (file-based dispatch / manual testing) ────────────
if (import.meta.main) await runSwizHookAsMain(pretoolusNoNpm)
