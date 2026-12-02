import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import posttool from "../hooks/posttooluse-github-identity.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import {
  daemonClientTimeoutMs,
  resetDaemonBackoff,
  tryDaemonDispatch,
} from "./dispatch/daemon-client.ts"
import { runEntry } from "./dispatch/engine.ts"
import { executeDispatch } from "./dispatch/execute.ts"
import { PreToolUseStrategy } from "./dispatch/preToolUseStrategy.ts"
import { dispatchTimeoutSeconds, HOOK_CONTEXT_HUMANISE_TIMEOUT_MS } from "./dispatch/timeouts.ts"
import { resolveHookTimeoutSec } from "./dispatch/worker-types.ts"
import { identityHookSignal } from "./github-hook-identity.ts"
import { preToolUseDeny } from "./SwizHook.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-identity-deadline-")

describe("identity verification deadlines", () => {
  const payload = (command: string, tool_name = "Bash") =>
    JSON.stringify({
      cwd: process.cwd(),
      tool_name,
      tool_input: { command },
      tool_response: { sha: "a".repeat(40) },
    })

  test("lets a slow verification finish before returning its decision", async () => {
    const result = await runEntry(
      {
        matcher: "Bash",
        hook: {
          hook: {
            ...pretool,
            async run(_input, context) {
              const signal = identityHookSignal(context?.signal)
              await Bun.sleep(5_500)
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
    expect(result.execution.configuredTimeoutSec).toBe(7)
  }, 15_000)

  test("keeps identity verification inside the dispatch client deadline", () => {
    for (const hook of [pretool, posttool]) {
      expect(hook.timeout! * 1000).toBeGreaterThan(6_500)
      const clientMs = daemonClientTimeoutMs(hook.event, payload("git commit -m test"))
      expect(clientMs).toBeGreaterThanOrEqual(
        hook.timeout! * 1000 + HOOK_CONTEXT_HUMANISE_TIMEOUT_MS
      )
      expect(clientMs).toBeLessThan(dispatchTimeoutSeconds(hook.event) * 1000)
    }
  })

  test.each([
    ["preToolUse", "git commit -m test", 10_000],
    ["preToolUse", "git push", 10_000],
    ["preToolUse", "swiz gh api user", 10_000],
    ["postToolUse", "git commit -m test", 10_000],
    ["postToolUse", "git config user.email person@example.com", 10_000],
    ["preToolUse", "git config user.email person@example.com", 8_000],
    ["postToolUse", "git push", 8_000],
    ["postToolUse", "gh api user", 8_000],
    ["preToolUse", "swiz gh --identity", 8_000],
    ["preToolUse", "git commit --dry-run", 8_000],
    ["preToolUse", "echo 'git push'", 8_000],
    ["preToolUse", "git status", 8_000],
    ["stop", "git push", 8_000],
  ])("%s gives %s only its applicable transport budget", (event, command, expected) => {
    expect(daemonClientTimeoutMs(String(event), payload(String(command)))).toBe(Number(expected))
  })

  test("keeps ordinary and unverified-result payloads on their existing budgets", () => {
    expect(daemonClientTimeoutMs("preToolUse", payload("git push", "Edit"))).toBe(8_000)
    expect(daemonClientTimeoutMs("preToolUse", "not JSON")).toBe(8_000)
    expect(
      daemonClientTimeoutMs(
        "postToolUse",
        JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "git commit -m test" },
          tool_response: { exit_code: 1 },
        })
      )
    ).toBe(8_000)
    expect(resolveHookTimeoutSec(120, {})).toBe(5)
    expect(resolveHookTimeoutSec(7, { SWIZ_HOOK_TIMEOUT_CAP_SEC: "2" }, 7)).toBe(2)
  })

  test("does not extend an ordinary inline hook declaring a long timeout", async () => {
    const result = await runEntry(
      {
        matcher: "Bash",
        hook: {
          hook: {
            name: "ordinary-budget-check",
            event: "preToolUse",
            timeout: 120,
            run(_input, context) {
              expect(context?.timeoutMs).toBe(5_000)
              return {}
            },
          },
        },
      },
      payload("git push"),
      process.cwd()
    )
    expect(result.execution.configuredTimeoutSec).toBe(5)
  })

  test("returns an unverified denial when the longer identity deadline expires", async () => {
    const result = await runEntry(
      {
        matcher: "Bash",
        hook: {
          hook: {
            ...pretool,
            async run(_input, context) {
              const signal = identityHookSignal(context?.signal)
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true })
              )
              return preToolUseDeny(
                "Identity verification timed out; authentication remains unverified."
              )
            },
          },
        },
      },
      payload("git push"),
      process.cwd()
    )
    expect(result.execution.status).toBe("slow")
    expect(result.parsed?.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(result.parsed?.hookSpecificOutput?.permissionDecisionReason).toContain("unverified")
  }, 10_000)

  test("transport preserves a denial delivered after the ordinary client deadline", async () => {
    const savedNoDaemon = process.env.SWIZ_NO_DAEMON
    process.env.SWIZ_NO_DAEMON = ""
    resetDaemonBackoff()
    try {
      const result = await tryDaemonDispatch("preToolUse", "PreToolUse", payload("git push"), {
        fetch: async (_url, init) => {
          await Bun.sleep(8_200)
          init.signal?.throwIfAborted()
          return Response.json(preToolUseDeny("Signing identity is invalid."))
        },
      })
      expect(result.kind).toBe("response")
      if (result.kind === "response") {
        expect(result.response.hookSpecificOutput?.permissionDecision).toBe("deny")
      }
    } finally {
      if (savedNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
      else process.env.SWIZ_NO_DAEMON = savedNoDaemon
      resetDaemonBackoff()
    }
  }, 12_000)

  test("an expired transport or open circuit cannot allow an unverified identity", async () => {
    const savedNoDaemon = process.env.SWIZ_NO_DAEMON
    process.env.SWIZ_NO_DAEMON = ""
    const circuitPath = join(await temp.create(), "circuit.json")
    try {
      for (const openCircuit of [false, true]) {
        resetDaemonBackoff()
        if (openCircuit)
          await Bun.write(
            circuitPath,
            JSON.stringify({ openedAt: Date.now(), consecutiveTimeouts: 2 })
          )
        const result = await tryDaemonDispatch("preToolUse", "PreToolUse", payload("git push"), {
          timeoutMs: 10,
          circuitPath: openCircuit ? circuitPath : null,
          fetch: async (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(new Error("transport expired")), {
                once: true,
              })
            }),
        })
        expect(result.kind).toBe("response")
        if (result.kind === "response") {
          expect(result.response.hookSpecificOutput?.permissionDecision).toBe("deny")
          expect(result.response.hookSpecificOutput?.permissionDecisionReason).toContain(
            "remains unverified"
          )
        }
      }
    } finally {
      if (savedNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
      else process.env.SWIZ_NO_DAEMON = savedNoDaemon
      resetDaemonBackoff()
    }
  })

  test("delivers the original inner-expiry denial after the optional humaniser times out", async () => {
    const home = await temp.create()
    await mkdir(join(home, ".swiz"), { recursive: true })
    await Bun.write(
      join(home, ".swiz/settings.json"),
      JSON.stringify({ humaniseHookContext: true, autoSteer: false })
    )
    const savedNoDaemon = process.env.SWIZ_NO_DAEMON
    process.env.SWIZ_NO_DAEMON = ""
    resetDaemonBackoff()
    let rewriteCancelled = false
    try {
      const result = await tryDaemonDispatch("preToolUse", "PreToolUse", payload("git push"), {
        fetch: async (_url, init) => {
          const dispatched = await executeDispatch({
            canonicalEvent: "preToolUse",
            hookEventName: "PreToolUse",
            payloadStr: JSON.stringify({
              cwd: home,
              session_id: crypto.randomUUID(),
              tool_name: "Bash",
              tool_input: { command: "git push" },
            }),
            signal: init.signal ?? undefined,
            daemonContext: true,
            settingsHomeOverride: home,
            hookContextRewriter: async (_message, signal) =>
              new Promise<string>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    rewriteCancelled = true
                    reject(new Error("rewrite cancelled"))
                  },
                  { once: true }
                )
              }),
            manifestProvider: async () => [
              {
                event: "preToolUse",
                matcher: "Bash",
                hooks: [
                  {
                    hook: {
                      ...pretool,
                      async run(_input, context) {
                        const signal = identityHookSignal(context?.signal)
                        await new Promise<void>((resolve) =>
                          signal.addEventListener("abort", () => resolve(), { once: true })
                        )
                        return preToolUseDeny("Identity deadline fixture denial.")
                      },
                    },
                  },
                ],
              },
            ],
            repositoryCapabilityProvider: async () => ({
              canonicalRoot: home,
              repoKey: home,
              isRepo: true,
              repoSlug: null,
              hasGhCli: false,
              resolvedAt: Date.now(),
            }),
            replayPendingMutations: async () => {},
            disableTranscriptSummaryFallback: true,
          })
          init.signal?.throwIfAborted()
          return Response.json(dispatched.response)
        },
      })
      expect(rewriteCancelled).toBe(true)
      expect(result.kind).toBe("response")
      if (result.kind === "response") {
        expect(result.response.hookSpecificOutput?.permissionDecision).toBe("deny")
        expect(result.response.hookSpecificOutput?.permissionDecisionReason).toContain(
          "Identity deadline fixture denial."
        )
      }
    } finally {
      if (savedNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
      else process.env.SWIZ_NO_DAEMON = savedNoDaemon
      resetDaemonBackoff()
    }
  }, 15_000)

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
