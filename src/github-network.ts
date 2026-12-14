/** Local transport and policy failures cannot authorize offline credentials.
 * Keep diagnostics independent of response bodies, proxy URLs and secrets. */
const messages = {
  policy: "Network policy blocked the GitHub request. Check the permitted destination and method.",
  authentication:
    "The proxy requires authentication (HTTP 407). Check the managed proxy credentials.",
  proxy: "The GitHub proxy connection failed. Check the configured proxy.",
  tls: "TLS certificate verification failed for the GitHub connection. Check the trusted CA bundle and keep verification enabled.",
}

export class GithubNetworkError extends Error {
  constructor(readonly kind: keyof typeof messages) {
    super(messages[kind])
    this.name = "GithubNetworkError"
  }

  /** A scheduled monitor may resume after a connection interruption. */
  get retryable(): boolean {
    return this.kind === "proxy"
  }
}

/** Preserve the reason across /gh-query without copying upstream data. A
 * refused daemon request must never fall through to a second transport. */
export function daemonNetworkError(response: Response): GithubNetworkError | undefined {
  const kind = response.headers.get("X-Swiz-Github-Network")
  if (response.status === 403 && kind && Object.hasOwn(messages, kind))
    return new GithubNetworkError(kind as keyof typeof messages)
  if (response.status === 401 || response.status === 403) return new GithubNetworkError("policy")
  return proxyResponseError(response.status, response.headers.get("x-proxy-error"))
}

/** A plain GitHub 403, including a quota response, is not a proxy denial. */
export function proxyResponseError(
  status: number | null,
  marker?: string | null
): GithubNetworkError | undefined {
  if (status === 407) return new GithubNetworkError("authentication")
  if (status && status >= 400 && marker?.trim()) {
    return new GithubNetworkError(
      status === 403 || /^blocked-by-/i.test(marker.trim()) ? "policy" : "proxy"
    )
  }
  return undefined
}

const certificateCodes = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
])

/** Only match transport diagnostics, never arbitrary issue text or a URL path. */
export function ghNetworkError(stderr: string): GithubNetworkError | undefined {
  const detail = Bun.stripANSI(stderr)
  if (/(?:^|:\s+)Proxy Authentication Required\s*$/im.test(detail))
    return new GithubNetworkError("authentication")
  if (
    /(?:^|:\s+)(?:tls: failed to verify certificate\b|x509: certificate\b|SSL certificate problem:)/im.test(
      detail
    )
  )
    return new GithubNetworkError("tls")
  const proxy =
    /(?:^|:\s+)(?:proxyconnect tcp:|CONNECT tunnel failed\b|proxy CONNECT (?:aborted|failed)\b)([^\r\n]*)/im.exec(
      detail
    )
  if (proxy) {
    const reason = proxy[1] ?? ""
    if (/\b(?:response 407|proxy authentication required)\b/i.test(reason))
      return new GithubNetworkError("authentication")
    if (/\b(?:response 403|forbidden|blocked-by-[\w-]+)\b/i.test(reason))
      return new GithubNetworkError("policy")
    return new GithubNetworkError("proxy")
  }
  return undefined
}

/** Bun can reject a proxy CONNECT before returning a Response. */
function classifyTransport(error: Error & { code?: string; status?: number; headers?: Headers }) {
  if (error instanceof GithubNetworkError) return error
  if (error.code === "ERR_PROXY_TUNNEL") {
    const marker = error.headers?.get?.("x-proxy-error")
    return (
      proxyResponseError(error.status ?? 403, marker) ??
      new GithubNetworkError(error.status === 403 ? "policy" : "proxy")
    )
  }
  if (error.code && certificateCodes.has(error.code)) return new GithubNetworkError("tls")
  return ghNetworkError(error.message)
}

export function transportNetworkError<T>(error: T): GithubNetworkError | undefined {
  let cause: Error | undefined = error instanceof Error ? error : undefined
  for (let depth = 0; depth < 3 && cause; depth++) {
    const diagnostic = classifyTransport(cause)
    if (diagnostic) return diagnostic
    cause = cause.cause instanceof Error ? cause.cause : undefined
  }
  return undefined
}
