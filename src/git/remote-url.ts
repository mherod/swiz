export function isGithubRepoSlug(slug: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.split("/").some((s) => s === "." || s === "..")
}

export interface RemoteInfo {
  host: string
  slug: string // "owner/repo"
}

/**
 * Parse a git remote URL into {host, slug} for HTTPS, SSH colon, SSH slash,
 * and git+ssh:// formats. Returns null if the URL cannot be recognised.
 *
 * Handled formats:
 *   https://host/owner/repo[.git][/]
 *   [git+]ssh://[user@]host/owner/repo[.git]
 *   [user@]host:owner/repo[.git]     (SSH colon / SCP-like notation)
 */
const REMOTE_URL_PATTERNS: RegExp[] = [
  // HTTPS: https://host/owner/repo[.git][/]
  /^https?:\/\/([^/:]+)\/([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/)?$/,
  // SSH slash notation: [git+]ssh://[user@]host/owner/repo[.git]
  /^(?:git\+)?ssh:\/\/(?:[^@/]+@)?([^/]+)\/([^/\s]+\/[^/\s]+?)(?:\.git)?$/,
  // SSH colon notation: [user@]host:owner/repo[.git]
  /^(?:[^@\s:]+@)?([^:/\s]+):([^/\s]+\/[^/\s]+?)(?:\.git)?$/,
]

export function parseRemoteUrl(url: string): RemoteInfo | null {
  if (!url) return null
  for (const pattern of REMOTE_URL_PATTERNS) {
    const m = url.match(pattern)
    if (m?.[1] && m?.[2]) return { host: m[1], slug: m[2] }
  }
  return null
}
