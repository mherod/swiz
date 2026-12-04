import { afterEach, expect, spyOn, test } from "bun:test"
import { GhCallLimitReached, getGhCallWindowStats, reserveGhCall } from "./gh-call-window.ts"
import { isGhRequestTimeout, observeGhResult, parseRetryAfter } from "./gh-response.ts"

const start = Date.UTC(2026, 11, 4)
let clock: ReturnType<typeof spyOn<typeof Date, "now">> | undefined
afterEach(() => clock?.mockRestore())

function failure(stderr: string, stdout = ""): void {
  observeGhResult({ exitCode: 1, stderr, stdout }, Boolean(stdout))
}

test.each([
  ["gh: HTTP 408: Request Timeout", true],
  ["gh: Gateway Timeout (HTTP 504)", true],
  ['Get "https://api.github.com/user": net/http: TLS handshake timeout', true],
  ['Get "https://api.github.com/user": context deadline exceeded', true],
  ["dial tcp 192.0.2.1:443: i/o timeout", true],
  ["HTTP 403: permission denied", false],
  ['Get "https://api.github.com/timeout": unexpected EOF', false],
  ["unknown flag: --timeout", false],
] as const)("recognizes request timeout evidence in %s", (stderr, expected) => {
  expect(isGhRequestTimeout({ exitCode: 1, stdout: "", stderr })).toBe(expected)
  expect(isGhRequestTimeout({ exitCode: 0, stdout: stderr, stderr: "" })).toBe(false)
})

test("two recent transient failures open one rolling cooldown and admit calls at expiry", () => {
  clock = spyOn(Date, "now").mockReturnValue(start)
  failure("gh: HTTP 502: Bad Gateway")
  reserveGhCall()
  clock.mockReturnValue(start + 60_000)
  failure("gh: Service Unavailable (HTTP 503)")
  reserveGhCall()
  clock.mockReturnValue(start + 60_001)
  expect(() => failure('Get "https://api.github.com/user": unexpected EOF')).toThrow(
    GhCallLimitReached
  )
  expect(getGhCallWindowStats()).toMatchObject({
    used: 1,
    remaining: 0,
    incident: { reason: "GitHub connection failure", retryAt: start + 120_001 },
  })
  clock.mockReturnValue(start + 120_000)
  expect(reserveGhCall).toThrow(GhCallLimitReached)
  clock.mockReturnValue(start + 120_001)
  reserveGhCall()
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test.each([
  ["HTTP 429", "gh: Too Many Requests (HTTP 429)", ""],
  ["HTTP 410", "HTTP 410: Gone", ""],
  ["GitHub rate limit", "GraphQL: API rate limit exceeded for user ID 1.", ""],
  ["GitHub rate limit", "gh: HTTP 403: You have exceeded a secondary rate limit", ""],
  ["GitHub rate limit", "", 'HTTP/2 403 Forbidden\r\n\r\n{"message":"API rate limit exceeded"}'],
  ["GitHub rate limit", "", 'HTTP/2 200 OK\r\n\r\n{"errors":[{"type":"RATE_LIMITED"}]}'],
])("opens immediately on %s (%s, %s)", (reason, stderr, stdout) => {
  expect(() => failure(stderr, stdout)).toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().incident?.reason).toBe(reason)
})

test.each([
  "gh: HTTP 500: Internal Server Error",
  "gh: Gateway Timeout (HTTP 504)",
  "HTTP 408: Request Timeout",
  "error connecting to api.github.com",
  'Post "https://github.example/api/graphql": dial tcp: i/o timeout',
  "GraphQL: Something went wrong while executing your query",
])("a single transient signal preserves the original result: %s", (stderr) => {
  failure(stderr)
  expect(getGhCallWindowStats().incident).toBeUndefined()
  expect(() => failure(stderr)).toThrow(GhCallLimitReached)
})

test("honors Retry-After or exhausted quota reset while keeping successful responses", () => {
  clock = spyOn(Date, "now").mockReturnValue(start)
  const until = start + 300_000
  const headers = `HTTP/2 200 OK\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${until / 1000}\r\n\r\n`
  observeGhResult({ exitCode: 0, stdout: `${headers}{"created":true}`, stderr: "" }, true)
  expect(getGhCallWindowStats().incident?.retryAt).toBe(until)
  expect(reserveGhCall).toThrow(GhCallLimitReached)
  // An older, still-running request cannot shorten the server's recovery time.
  expect(() => failure("", "HTTP/2 429\nRetry-After: 90\n\n{}")).toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().incident?.retryAt).toBe(until)
  clock.mockReturnValue(until)
  reserveGhCall()
  const future = new Date(until + 180_000).toUTCString()
  expect(() => failure("", `HTTP/2 503\r\nRetry-After: ${future}\r\n\r\n{}`)).toThrow(
    GhCallLimitReached
  )
  expect(getGhCallWindowStats().incident?.retryAt).toBe(until + 180_000)
  expect(parseRetryAfter("90", start)).toBe(start + 90_000)
  expect(parseRetryAfter("1.5", start)).toBeNull()
  expect(parseRetryAfter("later", start)).toBeNull()
})

test("ordinary errors, cancellations and issue content cannot open a cooldown", () => {
  for (let i = 0; i < 2; i++) {
    for (const stderr of [
      "HTTP 401: Bad credentials",
      "gh: HTTP 403: Resource not accessible by integration",
      "gh: Not Found (HTTP 404)",
      "unknown flag: --typo",
    ])
      failure(stderr)
    failure(
      "",
      "HTTP/2 403\n\n" + '{"message":"Resource not accessible","title":"rate limit exceeded"}'
    )
    observeGhResult(
      {
        exitCode: 0,
        stderr: "HTTP 429",
        stdout: "HTTP/2 200\n\nHTTP/2 429\nRetry-After: 800\n\nissue body",
      },
      true
    )
    observeGhResult({ exitCode: 130, stderr: "HTTP 503", stdout: "" })
  }
  expect(getGhCallWindowStats()).toMatchObject({ remaining: 100 })
  expect(getGhCallWindowStats().incident).toBeUndefined()
})
