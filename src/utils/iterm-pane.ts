/**
 * Delivers text to one exact iTerm2 pane, without bringing iTerm2 forward or
 * switching tabs.
 *
 * Claude Code panes go through the optional iterm-ax helper, which refuses to
 * type over a draft or into a question. Everything else, and any machine
 * without a recent helper, uses AppleScript aimed at the same pane.
 */

import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { getHomeDirWithFallback } from "../home.ts"
import { spawnWithTimeout } from "./process-utils.ts"
import { isItermPaneId } from "./terminal-detection.ts"

/**
 * What became of a message:
 * - `sent`: it was submitted.
 * - `not-sent`: nothing was submitted, so trying again later is safe.
 * - `uncertain`: some of it may have been typed, so sending it again could repeat it.
 */
export type PaneDelivery = "sent" | "not-sent" | "uncertain"

const HELPER_PLUGIN = "iterm-ax@iterm-ax-plugin"
const HELPER_ENTRY = join("skills", "iterm-ax", "scripts", "iterm.mjs")
/** The first release with `prompt --no-label`. */
const HELPER_MIN_VERSION = "0.1.9"
const HELPER_READY_TIMEOUT_MS = 2_000
const HELPER_PROMPT_TIMEOUT_MS = 20_000
const HELPER_USAGE_ERROR = 2

async function helperVersion(root: string): Promise<string | null> {
  try {
    const { version } = (await Bun.file(join(root, "package.json")).json()) as { version?: unknown }
    return typeof version === "string" ? version : null
  } catch {
    return null
  }
}

async function claudePluginRoots(home: string): Promise<string[]> {
  try {
    const path = join(home, ".claude", "plugins", "installed_plugins.json")
    const installed = (await Bun.file(path).json()) as {
      plugins?: Record<string, { installPath?: unknown }[]>
    }
    return (installed.plugins?.[HELPER_PLUGIN] ?? [])
      .map((entry) => entry.installPath)
      .filter((root) => typeof root === "string")
  } catch {
    return []
  }
}

async function codexPluginRoots(home: string): Promise<string[]> {
  const cache = join(home, ".codex", "plugins", "cache", "iterm-ax-plugin", "iterm-ax")
  try {
    return (await readdir(cache)).map((version) => join(cache, version))
  } catch {
    return []
  }
}

/**
 * The newest installed iterm-ax helper that can send without a label, or null.
 * Only the user's own plugin installs count: a project folder could supply any
 * script under this name.
 */
export async function findItermAxHelper(
  home: string = getHomeDirWithFallback("")
): Promise<string | null> {
  if (!home) return null
  const roots = (await Promise.all([claudePluginRoots(home), codexPluginRoots(home)])).flat()
  const installs = await Promise.all(
    roots.map(async (root) => ({
      path: join(root, HELPER_ENTRY),
      version: (await helperVersion(root)) ?? "0.0.0",
      exists: await Bun.file(join(root, HELPER_ENTRY)).exists(),
    }))
  )
  const usable = installs
    .filter(({ exists, version }) => exists && Bun.semver.order(version, HELPER_MIN_VERSION) >= 0)
    .sort((a, b) => Bun.semver.order(b.version, a.version))
  return usable[0]?.path ?? null
}

interface HelperAnswer {
  status?: unknown
  inputMayHaveBeenSent?: unknown
  /** Present when another iterm-ax command held the lock for too long. */
  lock?: unknown
}

function parseHelperAnswer(stdout: string): HelperAnswer {
  try {
    return (JSON.parse(stdout) as HelperAnswer | null) ?? {}
  } catch {
    return {}
  }
}

/**
 * Whether the helper can take a message now. `busy` is worth another try later;
 * `unusable` is not, because it lacks permission or cannot be built.
 *
 * The helper compiles itself on first use, which can take half a minute. This
 * check types nothing, so a slow one is left to finish the build in the
 * background; stopping it would make every later attempt start again.
 */
async function helperReadiness(helper: string): Promise<"ready" | "busy" | "unusable"> {
  const proc = Bun.spawn(
    [process.execPath, helper, "permissions", "--format=json", "--lock-timeout=1"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" }
  )
  proc.unref()
  const finished = Promise.all([new Response(proc.stdout).text(), proc.exited])
  const result = await Promise.race([finished, Bun.sleep(HELPER_READY_TIMEOUT_MS).then(() => null)])
  if (!result) return "busy"
  const [stdout, exitCode] = result
  if (exitCode === 0) return "ready"
  return parseHelperAnswer(stdout).lock ? "busy" : "unusable"
}

/**
 * Read the helper's answer to a message. Null means it does not accept the text,
 * so another route may be tried. A refusal is `not-sent`: the pane holds a draft
 * or a question, and no other route may type there either. A failure that does
 * not say whether it typed anything is `uncertain`.
 */
export function readHelperAnswer(stdout: string, exitCode: number | null): PaneDelivery | null {
  if (exitCode === HELPER_USAGE_ERROR) return null
  const answer = parseHelperAnswer(stdout)
  if (answer.status === "ok") return "sent"
  return answer.inputMayHaveBeenSent === false || answer.lock ? "not-sent" : "uncertain"
}

async function promptThroughHelper(
  helper: string,
  { paneId, message, timeoutMs = HELPER_PROMPT_TIMEOUT_MS }: PaneMessage
): Promise<PaneDelivery | null> {
  const readiness = await helperReadiness(helper)
  if (readiness !== "ready") return readiness === "busy" ? "not-sent" : null
  const { stdout, exitCode } = await spawnWithTimeout(
    [
      process.execPath,
      helper,
      "prompt",
      "--no-label",
      "--format=json",
      "--lock-timeout=1",
      `--pane=p:${paneId}`,
      // Agents read a tab as a key press, so the helper does not accept one.
      `--text=${message.replace(/\t/g, "  ")}`,
    ],
    { timeoutMs }
  )
  return readHelperAnswer(stdout, exitCode)
}

/**
 * Windows are addressed by id because their order changes when the user clicks
 * another one.
 */
export function paneWriteScript(paneId: string, escapedMessage: string): string {
  return `if application "iTerm" is not running then return "missing"
tell application "iTerm"
  set windowIds to id of windows
  repeat with i from 1 to count of windowIds
    set windowId to item i of windowIds
    repeat with t from 1 to count of tabs of window id windowId
      if (id of sessions of tab t of window id windowId) contains "${paneId}" then
        tell session id "${paneId}" of tab t of window id windowId
          write text "${escapedMessage}" newline no
          write text ""
          delay 0.1
          write text ""
        end tell
        return "sent"
      end if
    end repeat
  end repeat
  return "missing"
end tell`
}

async function writeWithAppleScript(paneId: string, escapedMessage: string): Promise<PaneDelivery> {
  const { runScript } = await import("applescript-node")
  const result = await runScript(paneWriteScript(paneId, escapedMessage))
  if (!result.success) return "uncertain"
  return String(result.output).trim() === "sent" ? "sent" : "not-sent"
}

export interface PaneMessage {
  paneId: string
  message: string
  /** The same message, escaped for an AppleScript string. */
  escapedMessage: string
  /** The agent running in the pane, when known. */
  agentId?: string | null
  /** How long the helper may take over the message. */
  timeoutMs?: number
}

export async function deliverToItermPane(request: PaneMessage): Promise<PaneDelivery> {
  const { paneId, escapedMessage, agentId } = request
  if (!isItermPaneId(paneId)) return "not-sent"
  // The helper recognises only Claude Code's prompt box.
  const helper = agentId === "claude" ? await findItermAxHelper() : null
  const answer = helper ? await promptThroughHelper(helper, request) : null
  return answer ?? (await writeWithAppleScript(paneId, escapedMessage))
}
