/** Git credential protocol entrypoint. Its stdout is consumed only by Git. */
import { GH_CALL_LIMIT_EXIT_CODE, GhCallLimitReached } from "./gh-call-window.ts"
import {
  configuredCredentialDuringIncident,
  credentialHost,
  verifiedRequestedCredential,
} from "./github-credential-incident.ts"
import { configuredFetchOrigin, configuredOriginAccount } from "./github-fetch-origin.ts"
import { fetchProcessContext } from "./github-fetch-process.ts"
import type { IdentityOptions } from "./github-identity.ts"
import { isGithubIncidentError } from "./github-incident.ts"

async function namedFetchCredential(
  options: IdentityOptions,
  fields: Record<string, string>
): Promise<string | undefined> {
  if (!process.env.GIT_EXEC_PATH || process.platform === "win32") return undefined
  const origin = await configuredFetchOrigin(options)
  if (!origin) return undefined
  const fetch = await fetchProcessContext(origin)
  if (!fetch) return undefined
  const account = await configuredOriginAccount(options, origin, "credential", fields, fetch.guard)
  return account ? `username=${account.login}\npassword=${account.token}\n\n` : undefined
}

export async function githubCredential(operation: string, input: string): Promise<string> {
  if (operation !== "get") return ""
  const fields = Object.fromEntries(
    input
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=")
        return [line.slice(0, separator), line.slice(separator + 1)]
      })
  )
  if (fields.protocol !== "https" || !fields.host) return "quit=true\n\n"
  const options = {
    cwd: process.cwd(),
    signal: AbortSignal.timeout(8_000),
  }
  try {
    return await verifiedCredential(options, fields)
  } catch (error) {
    if (
      !isGithubIncidentError(error) &&
      !(options.signal.aborted && error === options.signal.reason)
    )
      throw error
    return configuredCredentialDuringIncident(fields, options.cwd)
  }
}

async function verifiedCredential(
  options: IdentityOptions,
  fields: Record<string, string>
): Promise<string> {
  const host = await credentialHost(fields, options)
  if (!host) return ""
  const selected = await namedFetchCredential(options, fields)
  if (selected) return selected
  return verifiedRequestedCredential(fields, host, options)
}

async function main(): Promise<void> {
  try {
    process.stdout.write(await githubCredential(process.argv[2] ?? "", await Bun.stdin.text()))
  } catch (error) {
    if (error instanceof GhCallLimitReached) {
      process.stdout.write("quit=true\n\n")
      process.exitCode = GH_CALL_LIMIT_EXIT_CODE
      return
    }
    process.stderr.write(
      `Swiz GitHub identity: ${error instanceof Error ? error.message : "verification failed"}\n`
    )
    process.stdout.write("quit=true\n\n")
    process.exitCode = 1
  }
}

if (import.meta.main) void main()
