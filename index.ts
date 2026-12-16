#!/usr/bin/env bun

import { shutdownSignalsClaimed } from "./src/shutdown-claim.ts"

// Bun's monotonic clock starts at process launch, before preloads and static imports.
const CLI_PROCESS_STARTED_AT = 0

// Guard: require invocation via the globally linked `swiz` command.
// The shell sets process.env._ to the command that was actually executed.
// When run via `swiz`, it ends with "/swiz"; when run via `bun index.ts`, it points to bun.
// Direct invocations by agents or interactive shells are blocked unless SWIZ_DIRECT=1 is set.

const invokedAs = process.env._ ?? ""
const isSwizBinary =
  invokedAs.endsWith("/swiz") || invokedAs.endsWith("\\swiz") || invokedAs === "swiz"
// MCP clients spawn `swiz mcp` directly instead of through a shell, so `_`
// still names the parent client even when the linked swiz binary was executed.
// A stdio MCP server is only useful with piped stdout, which keeps this
// exception narrower than ordinary direct checkout invocations.
const isMcpStdioServer = process.argv[2] === "mcp" && process.stdout.isTTY !== true

// A host can spawn the linked command directly, leaving _ set to its parent.
// Verify the entry file against PATH before accepting such a hook dispatch.
async function isLinkedHookDispatch(): Promise<boolean> {
  if (process.argv[2] !== "dispatch" || process.stdin.isTTY || process.stdout.isTTY) return false
  const linked = Bun.which("swiz")
  if (!linked) return false
  try {
    const [exe, entry] = await Promise.all([Bun.file(linked).stat(), Bun.file(Bun.main).stat()])
    return exe.dev === entry.dev && exe.ino === entry.ino
  } catch {
    return false
  }
}

if (
  !isSwizBinary &&
  !isMcpStdioServer &&
  !process.env.SWIZ_DIRECT &&
  !(await isLinkedHookDispatch())
) {
  process.stderr.write(
    "Error: swiz must be invoked via the globally linked command.\n" +
      "\n" +
      "  Run: swiz <command>\n" +
      "\n" +
      "If you haven't linked yet, run: bun link\n" +
      "To bypass this check: SWIZ_DIRECT=1 bun index.ts <command>\n"
  )
  process.exit(1)
}

// Signal listeners for tidy exit and cleanup.
let claimedSignalDeferred = false
const handleSignal = async (signal: string) => {
  // A command that claimed SIGINT/SIGTERM finishes its current step on the first one;
  // a repeat still exits immediately.
  if ((signal === "SIGINT" || signal === "SIGTERM") && shutdownSignalsClaimed()) {
    if (!claimedSignalDeferred) {
      claimedSignalDeferred = true
      process.stderr.write(
        `\nReceived ${signal}. Finishing the current step; send it again to exit now.\n`
      )
      return
    }
  }
  // Use stderr to avoid polluting stdout if the output is being piped.
  process.stderr.write(`\nReceived ${signal}. Cleaning up...\n`)

  // Give process.on("exit") handlers a moment to run by exiting,
  // but if we exit abruptly async cleanup won't happen.
  // Actually, process.exit() runs process.on('exit') handlers synchronously.

  // Standard exit codes: 128 + signal number
  // SIGINT (2) -> 130, SIGTERM (15) -> 143, SIGHUP (1) -> 129, SIGQUIT (3) -> 131
  const exitCodes: Record<string, number> = {
    SIGINT: 130,
    SIGTERM: 143,
    SIGHUP: 129,
    SIGQUIT: 131,
  }

  process.exitCode = exitCodes[signal] ?? 1
  process.exit()
}

process.on("SIGINT", () => void handleSignal("SIGINT"))
process.on("SIGTERM", () => void handleSignal("SIGTERM"))
process.on("SIGHUP", () => void handleSignal("SIGHUP"))
process.on("SIGQUIT", () => void handleSignal("SIGQUIT"))

// Global timeout: ensure the CLI terminates if it exceeds a requested budget.
// Useful for CI environments or automated runs where a hang is unacceptable.
const timeoutSeconds = parseInt(process.env.SWIZ_TIMEOUT ?? "0", 10)
if (timeoutSeconds > 0) {
  setTimeout(() => {
    process.stderr.write(`\nGlobal timeout reached (${timeoutSeconds}s). Exiting...\n`)
    process.exit(1)
  }, timeoutSeconds * 1000).unref()
}

function shouldUseThinDispatch(argv: string[]): boolean {
  if (argv[0] !== "dispatch" || process.env.SWIZ_TEST_FORCE_DISPATCH_FAILURE === "1") return false
  const args = argv.slice(1)
  const positional: string[] = []
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--agent" && index + 1 < args.length) index++
    else positional.push(args[index]!)
  }
  const event = positional[0]
  return !!event && event !== "replay" && event !== "stop" && event !== "subagentStop"
}

async function loadAllCommands(): Promise<import("./src/types.ts").Command[]> {
  const [
    skill,
    hooks,
    install,
    uninstall,
    status,
    statusLine,
    settings,
    state,
    tasks,
    shim,
    dispatch,
    transcript,
    continueModule,
    issue,
    stash,
    crossRepoIssue,
    idea,
    reflect,
    sentiment,
    session,
    ciWait,
    memory,
    model,
    plugins,
    manage,
    mcp,
    mergetool,
    pushWait,
    pushCi,
    doctor,
    enforcement,
    emergencyBypass,
    usage,
    daemon,
  ] = await Promise.all([
    import("./src/commands/skill.ts"),
    import("./src/commands/hooks.ts"),
    import("./src/commands/install.ts"),
    import("./src/commands/uninstall.ts"),
    import("./src/commands/status.ts"),
    import("./src/commands/status-line.ts"),
    import("./src/commands/settings.ts"),
    import("./src/commands/state.ts"),
    import("./src/commands/tasks.ts"),
    import("./src/commands/shim.ts"),
    import("./src/commands/dispatch.ts"),
    import("./src/commands/transcript.ts"),
    import("./src/commands/continue.ts"),
    import("./src/commands/issue.ts"),
    import("./src/commands/stash.ts"),
    import("./src/commands/cross-repo-issue.ts"),
    import("./src/commands/idea.ts"),
    import("./src/commands/reflect.ts"),
    import("./src/commands/sentiment.ts"),
    import("./src/commands/session.ts"),
    import("./src/commands/ci-wait.ts"),
    import("./src/commands/memory.ts"),
    import("./src/commands/model.ts"),
    import("./src/commands/plugins.ts"),
    import("./src/commands/manage.ts"),
    import("./src/commands/mcp.ts"),
    import("./src/commands/mergetool.ts"),
    import("./src/commands/push-wait.ts"),
    import("./src/commands/push-ci.ts"),
    import("./src/commands/doctor.ts"),
    import("./src/commands/enforcement.ts"),
    import("./src/commands/emergency-bypass.ts"),
    import("./src/commands/usage.ts"),
    import("./src/commands/daemon.ts"),
  ])

  return [
    skill.skillCommand,
    hooks.hooksCommand,
    install.installCommand,
    uninstall.uninstallCommand,
    status.statusCommand,
    statusLine.statusLineCommand,
    settings.settingsCommand,
    state.stateCommand,
    tasks.tasksCommand,
    shim.shimCommand,
    dispatch.dispatchCommand,
    transcript.transcriptCommand,
    continueModule.continueCommand,
    issue.issueCommand,
    stash.stashCommand,
    crossRepoIssue.crossRepoIssueCommand,
    idea.ideaCommand,
    reflect.reflectCommand,
    sentiment.sentimentCommand,
    session.sessionCommand,
    ciWait.ciWaitCommand,
    memory.memoryCommand,
    model.modelCommand,
    plugins.pluginsCommand,
    manage.manageCommand,
    mcp.mcpCommand,
    mergetool.mergetoolCommand,
    pushWait.pushWaitCommand,
    pushCi.pushCiCommand,
    doctor.doctorCommand,
    enforcement.enforcementCommand,
    emergencyBypass.emergencyBypassCommand,
    usage.usageCommand,
    daemon.daemonCommand,
  ]
}

async function runGeneralCli(): Promise<void> {
  const cli = await import("./src/cli.ts")
  const [
    commands,
    { complianceCommand },
    { ghCommand },
    { boomerangCommand },
    { pmCommand },
    { worktreeCommand },
  ] = await Promise.all([
    loadAllCommands(),
    import("./src/commands/compliance.ts"),
    import("./src/commands/gh.ts"),
    import("./src/commands/boomerang.ts"),
    import("./src/commands/pm.ts"),
    import("./src/commands/worktree.ts"),
  ])
  for (const command of [
    ...commands,
    complianceCommand,
    ghCommand,
    boomerangCommand,
    pmCommand,
    worktreeCommand,
  ])
    cli.registerCommand(command)
  await cli.run()
}

const cliArgs = process.argv.slice(2)
if (shouldUseThinDispatch(cliArgs)) {
  const { runThinDispatch } = await import("./src/commands/dispatch-bootstrap.ts")
  await runThinDispatch(process.argv.slice(3), CLI_PROCESS_STARTED_AT)
} else {
  await runGeneralCli()
}
