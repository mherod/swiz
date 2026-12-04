import { isInstalledDeliveryScript } from "./utils/git-delivery-command.ts"
import { spawnWithTimeout } from "./utils/process-utils.ts"

interface ParentCommand {
  ppid: number
  executable: string
  command: string
}
type ParentReader = (pid: number) => Promise<ParentCommand | undefined>
export interface FetchGuard {
  login: string
  digest: string
}

async function readParent(pid: number): Promise<ParentCommand | undefined> {
  const result = await spawnWithTimeout(
    ["/bin/ps", "-ww", "-p", String(pid), "-o", "ppid=", "-o", "ucomm=", "-o", "args="],
    { timeoutMs: 800 }
  ).catch(() => undefined)
  const match = result?.stdout.trim().match(/^(\d+)\s+(\S+)\s+([^\n]+)$/)
  return result?.exitCode === 0 && match
    ? { ppid: Number(match[1]), executable: match[2]!, command: match[3]! }
    : undefined
}

function launcherGuard(command: string, origin: string, home: string): FetchGuard | undefined {
  const match =
    /^(?:\/[^\s]*\/)?(?:bun|node) (\S+) --configured-fetch \/\S*\/git (\S+) ([\w-]+) ([a-f\d]{64}) \d+ get$/.exec(
      command
    )
  if (
    !match ||
    match[2] !== origin ||
    !isInstalledDeliveryScript(match[1]!, home, "git-credential-for-account.mjs")
  )
    return undefined
  return { login: match[3]!.toLowerCase(), digest: match[4]! }
}

function isHttpsTransport(command: string, origin: string): boolean {
  const suffix = ` origin ${origin}`
  if (!command.endsWith(suffix)) return false
  return /^(?:\/[^\s]*\/)?(?:git-remote-https|git remote-https)$/.test(
    command.slice(0, -suffix.length)
  )
}

async function credentialTransport(
  parent: ParentCommand,
  origin: string,
  read: ParentReader,
  home: string | undefined
) {
  if (parent.executable !== "git" || !/^(?:\/[^\s]*\/)?git credential fill$/.test(parent.command))
    return { parent }
  const wrapper = await read(parent.ppid)
  if (!wrapper || !home || !["bun", "node"].includes(wrapper.executable)) return undefined
  const guard = launcherGuard(wrapper.command, origin, home)
  if (!guard) return undefined
  return { parent: await read(wrapper.ppid), guard }
}

async function fetchParent(transport: ParentCommand, origin: string, read: ParentReader) {
  const caller = await read(transport.ppid)
  // Some Git installations run git-remote-https through "git remote-https".
  if (caller?.executable === "git" && isHttpsTransport(caller.command, origin))
    return read(caller.ppid)
  return caller
}

function isRemoteProcess(parent: ParentCommand, origin: string): boolean {
  return (
    ["git", "git-remote-http", "git-remote-https"].includes(parent.executable) &&
    isHttpsTransport(parent.command, origin)
  )
}

function isNativeFetch(caller?: ParentCommand): boolean {
  return caller?.executable === "git" && /^(?:\/[^\s]*\/)?git fetch origin$/.test(caller.command)
}

/** Git's credential protocol carries no read/write verb. Verify the running Git processes themselves. */
export async function fetchProcessContext(
  origin: string,
  pid = process.ppid,
  read: ParentReader = readParent,
  home = process.env.HOME
): Promise<{ guard?: FetchGuard } | undefined> {
  const caller = await read(pid)
  if (!caller) return undefined
  const scope = await credentialTransport(caller, origin, read, home)
  const parent = scope?.parent
  if (!parent || !isRemoteProcess(parent, origin)) return undefined
  const fetch = await fetchParent(parent, origin, read)
  return isNativeFetch(fetch) ? { guard: scope.guard } : undefined
}
