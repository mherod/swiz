import { describe, expect, test } from "bun:test"
import posttool from "../hooks/posttooluse-github-identity.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { daemonClientTimeoutMs } from "./dispatch/daemon-client.ts"
import { runEntry } from "./dispatch/engine.ts"
import { identityHookSignal } from "./github-hook-identity.ts"

describe("identity verification deadlines", () => {
  test("lets a slow verification finish before returning its decision", async () => {
    const result = await runEntry(
      {
        matcher: "Bash",
        hook: {
          hook: {
            ...pretool,
            async run(_input, context) {
              const signal = identityHookSignal(context?.signal)
              await Bun.sleep(4_000)
              signal.throwIfAborted()
              return { decision: "block", reason: "Invalid signing key" }
            },
          },
        },
      },
      JSON.stringify({ cwd: process.cwd(), session_id: "slow-signing-verification" }),
      process.cwd()
    )
    expect(result.execution.status).toBe("slow")
    expect(result.parsed?.decision).toBe("block")
    expect(result.parsed?.reason).toBe("Invalid signing key")
  }, 15_000)

  test("keeps identity verification inside the dispatch client deadline", () => {
    for (const hook of [pretool, posttool]) {
      expect(hook.timeout! * 1000).toBeGreaterThan(4_500)
      expect(daemonClientTimeoutMs(hook.event)).toBeGreaterThan(hook.timeout! * 1000)
    }
  })

  test("immediately propagates caller cancellation", () => {
    const controller = new AbortController()
    const signal = identityHookSignal(controller.signal)
    const reason = new Error("Caller cancelled verification")
    expect(signal.aborted).toBe(false)
    controller.abort(reason)
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe(reason)
    expect(identityHookSignal(controller.signal).reason).toBe(reason)
  })
})
