import { describe, expect, test } from "bun:test"
import posttool from "../hooks/posttooluse-github-identity.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { daemonClientTimeoutMs } from "./dispatch/daemon-client.ts"
import { runEntry } from "./dispatch/engine.ts"
import { PreToolUseStrategy } from "./dispatch/preToolUseStrategy.ts"
import { identityHookSignal } from "./github-hook-identity.ts"
import { preToolUseDeny } from "./SwizHook.ts"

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

  test("preserves the denial that cancelled an earlier identity check", async () => {
    let identityCancelled = false
    const response = await new PreToolUseStrategy().execute({
      canonicalEvent: "preToolUse",
      hookEventName: "PreToolUse",
      cwd: process.cwd(),
      enrichedPayloadStr: JSON.stringify({
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "git push" },
      }),
      filteredGroups: [
        {
          event: "preToolUse",
          matcher: "Bash",
          hooks: [
            {
              hook: {
                name: "pretooluse-earlier-pass",
                event: "preToolUse",
                run: () => ({}),
              },
            },
            {
              hook: {
                ...pretool,
                async run(_input, context) {
                  const signal = identityHookSignal(context?.signal)
                  await new Promise<void>((resolve) => {
                    if (signal.aborted) resolve()
                    else signal.addEventListener("abort", () => resolve(), { once: true })
                  })
                  identityCancelled = context?.signal?.aborted === true
                  return preToolUseDeny("Read GitHub origin failed (time limit).")
                },
              },
            },
            {
              hook: {
                name: "pretooluse-original-denial",
                event: "preToolUse",
                run: () => preToolUseDeny("Complete the required review before pushing."),
              },
            },
          ],
        },
      ],
    })
    expect(identityCancelled).toBe(true)
    expect(response.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(response.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Complete the required review before pushing."
    )
    expect(response.hookSpecificOutput?.permissionDecisionReason).not.toContain("time limit")
    expect(response.hookExecutions.map((execution: { file: string }) => execution.file)).toEqual([
      "pretooluse-earlier-pass",
      pretool.name,
      "pretooluse-original-denial",
    ])
  })
})
