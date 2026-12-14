import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { GhCallLimitReached } from "./gh-call-window.ts"
import {
  acquireGhSlot,
  getGhRateLimitStats,
  observeGhApiIncludeOutput,
  parseGhApiIncludeOutput,
  resetGhRateLimitStateForTests,
} from "./gh-rate-limit.ts"
import { githubIdentities } from "./github-identity.ts"
import { GithubNetworkError } from "./github-network.ts"

function includeResponse(headers: Record<string, string>, body = '{"ok":true}'): string {
  const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
  return ["HTTP/2 200 OK", ...headerLines, "", body].join("\r\n")
}

describe("gh-rate-limit", () => {
  let restoreSpawn = (): void => {}
  let restoreIdentity = (): void => {}

  afterEach(() => {
    restoreSpawn()
    restoreIdentity()
  })

  beforeEach(() => {
    resetGhRateLimitStateForTests()
    restoreSpawn = () => {}
    const identity = spyOn(githubIdentities, "resolve").mockResolvedValue({
      host: "github.com",
      login: "fixture",
      email: "fixture@example.test",
      environment: (base = {}) => base,
      api: async <T>() => [] as T,
    })
    restoreIdentity = () => identity.mockRestore()
  })

  function createMockSpawn(
    stdout = "",
    stderr = "",
    exitCode = 0,
    onSpawn?: (command: string[]) => void
  ): () => void {
    const previous = Bun.spawn

    Bun.spawn = ((command: string[]) => {
      onSpawn?.(command)
      return {
        exited: Promise.resolve(),
        exitCode,
        stdout: new ReadableStream({
          start(controller) {
            if (stdout) controller.enqueue(new TextEncoder().encode(stdout))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            if (stderr) controller.enqueue(new TextEncoder().encode(stderr))
            controller.close()
          },
        }),
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as typeof Bun.spawn

    return () => {
      Bun.spawn = previous
    }
  }

  test("parses gh api --include headers and body", () => {
    const parsed = parseGhApiIncludeOutput(
      includeResponse(
        {
          "X-RateLimit-Limit": "5000",
          "X-RateLimit-Remaining": "4998",
          "X-RateLimit-Reset": "2000000000",
        },
        '{"login":"mherod"}'
      )
    )

    expect(parsed.status).toBe(200)
    expect(parsed.headers["x-ratelimit-limit"]).toBe("5000")
    expect(parsed.headers["x-ratelimit-remaining"]).toBe("4998")
    expect(parsed.body).toBe('{"login":"mherod"}')
  })

  test("observeGhApiIncludeOutput updates stats from real GitHub headers", async () => {
    const body = observeGhApiIncludeOutput(
      includeResponse({
        "X-RateLimit-Limit": "5000",
        "X-RateLimit-Remaining": "4321",
        "X-RateLimit-Reset": "2000000000",
      })
    )

    expect(body).toBe('{"ok":true}')
    const stats = await getGhRateLimitStats()
    expect(stats).toEqual({ used: 679, limit: 5000, remaining: 4321 })
  })

  test("an identity refusal at cold start reaches the caller without a duplicate verification", async () => {
    const failure = new GithubNetworkError("policy")
    const verify = spyOn(githubIdentities, "resolve").mockRejectedValueOnce(failure)
    await expect(acquireGhSlot()).rejects.toBe(failure)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  test("denying only the optional quota lookup leaves ordinary calls available", async () => {
    let calls = 0
    restoreSpawn = createMockSpawn(
      "HTTP/2 403\r\nX-Proxy-Error: blocked-by-policy\r\nRetry-After: 90\r\n\r\n{}",
      "HTTP 403",
      1,
      () => {
        calls++
      }
    )
    await acquireGhSlot()
    await acquireGhSlot()
    expect(calls).toBe(1)
    expect((await getGhRateLimitStats()).remaining).toBe(4998)
  })

  test("acquireGhSlot uses an in-memory budget on cold start", async () => {
    const calls: string[][] = []
    restoreSpawn = createMockSpawn(
      includeResponse(
        {
          "X-RateLimit-Limit": "5000",
          "X-RateLimit-Remaining": "5000",
          "X-RateLimit-Reset": "2000000000",
        },
        "{}"
      ),
      "",
      0,
      (command) => calls.push(command)
    )

    await acquireGhSlot()

    const stats = await getGhRateLimitStats()
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe("gh")
    expect(calls[0]).toContain("rate_limit")
    expect(stats.limit).toBe(5000)
    expect(stats.used).toBe(1)
    expect(stats.remaining).toBe(4999)
  })

  test("honors short Retry-After before consuming the next slot", async () => {
    const reset = Math.ceil((Date.now() + 1000) / 1000)
    observeGhApiIncludeOutput(
      includeResponse({
        "Retry-After": "0",
        "X-RateLimit-Limit": "5000",
        "X-RateLimit-Remaining": "1",
        "X-RateLimit-Reset": String(reset),
      })
    )

    await acquireGhSlot()

    expect(await getGhRateLimitStats()).toEqual({ used: 5000, limit: 5000, remaining: 0 })
  })

  test("falls back to optimistic budget when bootstrap headers are unavailable", async () => {
    restoreSpawn = createMockSpawn("{}", "", 0)

    await acquireGhSlot()
    const stats = await getGhRateLimitStats()

    expect(stats).toEqual({ used: 1, limit: 5000, remaining: 4999 })
  })

  test("does not call /rate_limit repeatedly while budget is valid", async () => {
    let calls = 0
    restoreSpawn = createMockSpawn(includeResponse({}, "{}"), "", 0, () => {
      calls += 1
    })

    await acquireGhSlot()
    await acquireGhSlot()
    expect(calls).toBe(1)
  })

  test("identity probes consume slots without recursive bootstrap and fail promptly when throttled", async () => {
    let spawned = false
    restoreSpawn = createMockSpawn("", "", 0, () => {
      spawned = true
    })
    await acquireGhSlot({ skipBootstrap: true })
    expect(spawned).toBe(false)
    expect((await getGhRateLimitStats()).remaining).toBe(4999)
    observeGhApiIncludeOutput(includeResponse({ "Retry-After": "60" }))
    await expect(acquireGhSlot({ skipBootstrap: true })).rejects.toBeInstanceOf(GhCallLimitReached)
    await expect(
      acquireGhSlot({ skipBootstrap: true, signal: AbortSignal.abort() })
    ).rejects.toThrow()
    expect(spawned).toBe(false)
  })
})
