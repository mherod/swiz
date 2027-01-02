import { dirname, join } from "node:path"
import { DIM, GREEN, RED, RESET } from "../../ansi.ts"
import {
  bootoutLaunchAgent,
  getLaunchAgentPlistPath,
  isLaunchAgentLoaded,
  killLaunchAgentProcesses,
  loadLaunchAgent,
  SWIZ_DAEMON_LABEL,
  unloadLaunchAgent,
} from "../../launch-agents.ts"
import { formatUnifiedDiff } from "../../utils/diff-utils.ts"
import { readFileText } from "../../utils/file-utils.ts"
import { quotePosixShellArg } from "../../utils/shell-patterns.ts"
import { removeFile, writeWithBackup } from "./file-helpers.ts"

/** Minimum PATH directories the daemon needs. /usr/sbin is required for
 *  lsof and pgrep; /opt/homebrew/bin for bun on Apple Silicon. */
const REQUIRED_DAEMON_PATH_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
]

export const DAEMON_OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY"

function escapePlistString(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function daemonEnvironmentEntry(key: string, value: string): string {
  return `        <key>${key}</key>
        <string>${escapePlistString(value)}</string>`
}

function buildDaemonEnvironmentVariables(envPath: string): string {
  const entries = [
    daemonEnvironmentEntry("PATH", envPath),
    // The LaunchAgent execs `bun run <indexPath> daemon` directly, which trips the
    // globally-linked-command guard and makes launchd crash-loop the daemon every
    // ThrottleInterval. SWIZ_DIRECT is that guard's documented bypass.
    daemonEnvironmentEntry("SWIZ_DIRECT", "1"),
  ]
  const openRouterApiKey = process.env[DAEMON_OPENROUTER_API_KEY_ENV]
  if (openRouterApiKey) {
    entries.push(daemonEnvironmentEntry(DAEMON_OPENROUTER_API_KEY_ENV, openRouterApiKey))
  }
  return entries.join("\n")
}

/** True when the plist carries the `SWIZ_DIRECT` bypass the daemon needs to start at all. */
export function daemonLaunchAgentPlistHasDirectBypass(plist: string): boolean {
  return /<key>SWIZ_DIRECT<\/key>\s*<string>\s*1\s*<\/string>/.test(plist)
}

/** True when a plist from an older version still restarts the daemon on source edits. */
export function daemonLaunchAgentPlistHasWatcher(plist: string): boolean {
  return /\s--watch\s|<key>WatchPaths<\/key>/.test(plist)
}

export function daemonLaunchAgentPlistHasOpenRouterApiKey(plist: string): boolean {
  const keyPattern = new RegExp(
    `<key>${DAEMON_OPENROUTER_API_KEY_ENV}</key>\\s*<string>([\\s\\S]*?)</string>`
  )
  const match = keyPattern.exec(plist)
  return Boolean(match?.[1]?.trim())
}

export function redactDaemonLaunchAgentPlistSecrets(plist: string): string {
  const keyPattern = new RegExp(
    `(<key>${DAEMON_OPENROUTER_API_KEY_ENV}</key>\\s*<string>)([\\s\\S]*?)(</string>)`,
    "g"
  )
  return plist.replace(keyPattern, (_, prefix: string, _value: string, suffix: string) => {
    return `${prefix}&lt;redacted&gt;${suffix}`
  })
}

export function buildDaemonPath(bunPath: string, { preferRuntime = false } = {}): string {
  const dirs = [...REQUIRED_DAEMON_PATH_DIRS]
  const bunDir = dirname(bunPath)
  if (bunDir && bunDir !== ".") {
    if (preferRuntime) dirs.unshift(bunDir)
    else dirs.push(bunDir)
  }
  return [...new Set(dirs)].join(":")
}

export function buildDaemonLaunchAgentPlist(port: number, projectRoot = dirname(Bun.main)): string {
  // Use the stable project link across upgrades. A distribution without dev
  // dependencies can still run under the Bun that invoked the installer.
  const bunPath = Bun.which(join(projectRoot, "node_modules/.bin/bun")) ?? process.execPath
  const indexPath = join(projectRoot, "index.ts")
  const envPath = buildDaemonPath(bunPath, { preferRuntime: true })
  const command = `exec ${quotePosixShellArg(bunPath)} --use-system-ca run ${quotePosixShellArg(indexPath)} daemon --port ${port} 2>&1`

  // launchd has its own network context. Include macOS-trusted enterprise
  // roots without saving a shell's ephemeral proxy or certificate paths.
  // language=XML
  return `<?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
    "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0">
    <dict>
      <key>Label</key>
      <string>${SWIZ_DAEMON_LABEL}</string>

      <key>ProgramArguments</key>
      <array>
        <string>/bin/sh</string>
        <string>-c</string>
        <string>${escapePlistString(command)}</string>
      </array>

      <key>WorkingDirectory</key>
      <string>${escapePlistString(projectRoot)}</string>

      <!-- Tool calls wait for this service. Standard launchd jobs receive CPU
           and I/O throttling, which is unsuitable for interactive hook deadlines. -->
      <key>ProcessType</key>
      <string>Interactive</string>

      <key>RunAtLoad</key>
      <true/>

      <!-- Unconditional: a SIGTERM shutdown exits 143, which is neither a
           crash nor a successful exit, so conditional KeepAlive left the
           daemon down. Intentional stops use bootout, which removes the job. -->
      <key>KeepAlive</key>
      <true/>

      <key>AbandonProcessGroup</key>
      <true/>

      <key>ThrottleInterval</key>
      <integer>5</integer>

      <key>StandardOutPath</key>
      <string>/tmp/swiz-daemon.log</string>

      <key>StandardErrorPath</key>
      <string>/tmp/swiz-daemon.log</string>

      <key>EnvironmentVariables</key>
      <dict>
${buildDaemonEnvironmentVariables(envPath)}
      </dict>
    </dict>
  </plist>`
}

/** Install daemon LaunchAgent; used by `swiz install --daemon` and `swiz daemon --install`. */
export async function installDaemonLaunchAgent(port: number): Promise<void> {
  const plist = buildDaemonLaunchAgentPlist(port)
  const plistPath = getLaunchAgentPlistPath(SWIZ_DAEMON_LABEL)
  const wasLoaded = await isLaunchAgentLoaded(SWIZ_DAEMON_LABEL)

  if (wasLoaded) {
    const existingFile = Bun.file(plistPath)
    if (await existingFile.exists()) {
      await unloadLaunchAgent(plistPath)
    }
    await bootoutLaunchAgent(SWIZ_DAEMON_LABEL)
    await Bun.sleep(100)
  }

  await writeWithBackup(plistPath, plist)
  console.log(`Wrote ${plistPath}`)

  const loadExitCode = await loadLaunchAgent(plistPath)
  if (loadExitCode !== 0) throw new Error("launchctl load failed")
  console.log(`${wasLoaded ? "Reloaded" : "Loaded"} ${SWIZ_DAEMON_LABEL}`)
}

/** Uninstall daemon LaunchAgent; used by `swiz install --uninstall --daemon` and `swiz daemon --uninstall`. */
export async function uninstallDaemonLaunchAgent(): Promise<void> {
  const plistPath = getLaunchAgentPlistPath(SWIZ_DAEMON_LABEL)
  const isLoaded = await isLaunchAgentLoaded(SWIZ_DAEMON_LABEL)

  if (isLoaded) {
    const file = Bun.file(plistPath)
    if (await file.exists()) {
      await unloadLaunchAgent(plistPath)
    }

    // Modern macOS (Big Sur+) prefer bootout for a cleaner stop.
    // We try it even if unload by path was successful as a double-check.
    await bootoutLaunchAgent(SWIZ_DAEMON_LABEL)

    // Give it a moment to stop gracefully.
    await Bun.sleep(100)

    // Last resort: kill any stray processes matching the label.
    await killLaunchAgentProcesses(SWIZ_DAEMON_LABEL)
  }

  await removeFile(plistPath)

  if (isLoaded) {
    console.log(`Unloaded ${SWIZ_DAEMON_LABEL}`)
  }
}

export async function installDaemonForCli(port: number, dryRun: boolean): Promise<void> {
  const plistPath = getLaunchAgentPlistPath(SWIZ_DAEMON_LABEL)
  const proposed = buildDaemonLaunchAgentPlist(port)
  const existingContent = await readFileText(plistPath)
  const alreadyCurrent = existingContent.trim() === proposed.trim()

  if (dryRun) {
    if (alreadyCurrent) {
      console.log(`  ${DIM}daemon LaunchAgent: already installed${RESET}\n`)
    } else {
      console.log(`  ${GREEN}+ daemon LaunchAgent: ${plistPath}${RESET}\n`)
      const redactedExisting = redactDaemonLaunchAgentPlistSecrets(existingContent)
      const redactedProposed = redactDaemonLaunchAgentPlistSecrets(proposed)
      console.log(formatUnifiedDiff(plistPath, redactedExisting, redactedProposed))
      if (existingContent !== proposed && redactedExisting === redactedProposed) {
        console.log(
          `  ${DIM}${plistPath}: only redacted daemon environment secrets changed${RESET}\n`
        )
      }
    }
    return
  }

  if (alreadyCurrent) {
    console.log(`  ${DIM}daemon LaunchAgent: already installed${RESET}\n`)
    return
  }

  await installDaemonLaunchAgent(port)
}

export async function uninstallDaemonForCli(dryRun: boolean): Promise<void> {
  const plistPath = getLaunchAgentPlistPath(SWIZ_DAEMON_LABEL)
  const file = Bun.file(plistPath)
  const exists = await file.exists()
  const isLoaded = await isLaunchAgentLoaded(SWIZ_DAEMON_LABEL)

  if (dryRun) {
    if (!exists && !isLoaded) {
      console.log(`  ${DIM}daemon LaunchAgent: not installed${RESET}\n`)
    } else {
      const actions = []
      if (isLoaded) actions.push("unload")
      if (exists) actions.push("trash")
      console.log(`  ${RED}- daemon LaunchAgent: ${actions.join(" + ")} ${plistPath}${RESET}\n`)
    }
    return
  }

  if (!exists && !isLoaded) {
    console.log(`  ${DIM}daemon LaunchAgent: not installed${RESET}\n`)
    return
  }

  await uninstallDaemonLaunchAgent()
}
