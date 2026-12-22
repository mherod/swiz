import { LRUCache } from "lru-cache"
import { nativeApiPlan, readNativeApi, selectGithubJson } from "../../../gh-api-command.ts"
import { isGithubReadQuery } from "../../../gh-api-flags.ts"
import { fetchNativeJson, nativeJsonPlan } from "../../../gh-json-command.ts"
import { ghJson } from "../../../git-helpers.ts"
import { githubCredentials, githubQueryIdentity } from "../../../github-identity.ts"
import { isGithubLookupUnavailable, withGithubIncidents } from "../../../github-incident.ts"

export const GH_QUERY_TTL_MS = 20_000

interface GhCacheEntry {
  value: unknown
  expiresAt: number
}

type GhFetcher = (args: string[], cwd: string) => Promise<unknown>
type BoundQuery = { key: string; run: () => Promise<unknown> }

export class GhQueryCache {
  private entries = new LRUCache<string, GhCacheEntry>({ max: 500 })
  private _hits = 0
  private _misses = 0
  private _nativeReads = 0

  constructor(
    private readonly fetcher?: GhFetcher,
    private readonly identityKey: (args: string[], cwd: string) => Promise<string> = async () => ""
  ) {}

  private async bind(args: string[], cwd: string): Promise<BoundQuery> {
    if (!isGithubReadQuery(args))
      throw new Error("The GitHub query cache only supports hook reads.")
    const fetcher = this.fetcher
    if (fetcher) return { key: await this.identityKey(args, cwd), run: () => fetcher(args, cwd) }
    const { key, account } = await githubQueryIdentity(args, cwd)
    const api = nativeApiPlan(args)
    if (api)
      return {
        key,
        run: () =>
          this.native((signal) => readNativeApi(api, githubCredentials(account), cwd, signal)),
      }
    const json = nativeJsonPlan(args)
    if (json)
      return {
        key,
        run: () =>
          this.native(async (signal) => {
            const result = await fetchNativeJson(json, githubCredentials(account), cwd, signal)
            return selectGithubJson(result, json.jq)
          }),
      }
    // Choose gh only for unsupported syntax, never in response to a failed native request.
    return { key, run: () => ghJson(args, cwd) }
  }

  private async native(read: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
    this._nativeReads++
    try {
      return await read(AbortSignal.timeout(3_000))
    } catch (error) {
      if (isGithubLookupUnavailable(error)) throw error
      // Match ghJson for ordinary upstream errors and invalid JSON.
      return null
    }
  }

  private key(args: string[], cwd: string): string {
    return `${cwd}\x00${args.join("\x00")}`
  }

  async get(
    args: string[],
    cwd: string,
    ttlMs: number = GH_QUERY_TTL_MS
  ): Promise<{ hit: boolean; value: unknown }> {
    const query = await this.bind(args, cwd)
    const k = `${this.key(args, cwd)}\x00${query.key}`
    const entry = this.entries.get(k)
    if (entry && entry.expiresAt > Date.now()) {
      this._hits++
      return { hit: true, value: entry.value }
    }
    this._misses++
    const value = await withGithubIncidents(query.run)
    if (value !== null) this.entries.set(k, { value, expiresAt: Date.now() + Math.max(0, ttlMs) })
    return { hit: false, value }
  }

  invalidateProject(cwd: string): void {
    for (const k of this.entries.keys()) {
      if (k.startsWith(cwd)) this.entries.delete(k)
    }
  }

  invalidateAll(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  get hits(): number {
    return this._hits
  }

  get misses(): number {
    return this._misses
  }

  get nativeReads(): number {
    return this._nativeReads
  }

  get evictions(): number {
    return this.entries.size > 0 ? 0 : 0
  }
}
