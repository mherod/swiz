import { AsyncLocalStorage } from "node:async_hooks"
import { GhCallLimitReached, withGhCallLimit } from "./gh-call-window.ts"
import { GithubNetworkError } from "./github-network.ts"

/** Base error for transient GitHub API incidents (timeouts, 5xx, connection failures). */
export class GithubIncidentError extends Error {
  readonly isGithubIncident = true
}

export class GithubConnectionError extends GithubIncidentError {}

export class GithubTimeoutError extends GithubIncidentError {}

const incidents = new AsyncLocalStorage<{ error?: Error }>()

export function noteGithubIncident(error: Error): void {
  const scope = incidents.getStore()
  if (scope) scope.error ??= error
}

export async function withGithubIncidents<T>(run: () => T | Promise<T>): Promise<T> {
  const scope: { error?: Error } = {}
  return incidents.run(scope, () =>
    withGhCallLimit(async () => {
      const result = await run()
      if (scope.error) throw scope.error
      return result
    })
  )
}

/**
 * True when an error reflects a GitHub API incident (timeout, connection failure,
 * 5xx/gateway outage, rate limit, or shared cooldown) rather than a definitive
 * authorization denial, account mismatch, or local validation error.
 */
export function isGithubIncidentError<T>(error: T): boolean {
  if (error instanceof GhCallLimitReached || error instanceof GithubIncidentError) return true
  return error instanceof Error && "isGithubIncident" in error && error.isGithubIncident === true
}

/** Optional lookups can defer for either reason. Credential and signing
 * fallbacks must remain limited to actual GitHub incidents. */
export function isGithubLookupUnavailable<T>(error: T): boolean {
  return error instanceof GithubNetworkError || isGithubIncidentError(error)
}
