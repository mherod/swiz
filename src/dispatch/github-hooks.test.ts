import { describe, expect, mock, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { bundledHookManifest, type HookGroup, hookIdentifier } from "../manifest.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { type DispatchRequest, executeDispatch } from "./execute.ts"
import { applyHookSettingFilters, filterGithubHooks } from "./filters.ts"
import { GITHUB_HOOK_IDENTIFIERS } from "./github-hooks.ts"
import { replayBlocking, replayContext, replayPreToolUse } from "./replay.ts"

const temp = useTempDir("swiz-github-hook-context-")

describe("GitHub hook execution context", () => {
  test("the inventory names registered hooks and preserves local checks", () => {
    const registered = new Set(
      bundledHookManifest.flatMap((group) => group.hooks.map(hookIdentifier))
    )
    for (const name of GITHUB_HOOK_IDENTIFIERS) expect(registered.has(name)).toBe(true)

    const localNames = filterGithubHooks(bundledHookManifest).flatMap((group) =>
      group.hooks.map(hookIdentifier)
    )
    for (const name of [
      "pretooluse-github-identity.ts",
      "posttooluse-upstream-sync-on-push.ts",
      "stop-personal-repo-issues.ts",
      "stop-ship-checklist.ts",
      "sessionstart-health-snapshot.ts",
    ]) {
      expect(localNames).not.toContain(name)
    }
    for (const name of [
      "stop-git-status.ts",
      "stop-quality-checks.ts",
      "stop-secret-scanner.ts",
      "pretooluse-banned-commands.ts",
      "posttooluse-commit-author-verification.ts",
      "posttooluse-verify-push.ts",
    ]) {
      expect(localNames).toContain(name)
    }
    expect(filterGithubHooks(bundledHookManifest, true)).toBe(bundledHookManifest)
  })

  test("filters inline and file hooks without mutating mixed groups", () => {
    const local = { file: "stop-git-status.ts" }
    const groups: HookGroup[] = [
      {
        event: "stop",
        hooks: [local, { file: "stop-ship-checklist.ts", async: true }],
      },
      {
        event: "preToolUse",
        hooks: [
          {
            hook: {
              name: "pretooluse-github-identity.ts",
              event: "preToolUse",
              run: () => ({}),
            },
          },
        ],
      },
    ]
    expect(filterGithubHooks(groups)).toEqual([{ event: "stop", hooks: [local] }])
    expect(groups[0]?.hooks).toHaveLength(2)
    expect(groups[1]?.hooks).toHaveLength(1)
  })

  for (const sample of [
    { event: "preToolUse", wire: "PreToolUse", name: "pretooluse-github-identity", async: false },
    {
      event: "postToolUse",
      wire: "PostToolUse",
      name: "posttooluse-upstream-sync-on-push",
      async: true,
    },
    { event: "stop", wire: "Stop", name: "stop-ship-checklist", async: false },
    {
      event: "sessionStart",
      wire: "SessionStart",
      name: "sessionstart-health-snapshot",
      async: false,
    },
  ]) {
    for (const daemonContext of [undefined, false, true]) {
      test(`${sample.event} executes GitHub hooks only in daemon context (${daemonContext})`, async () => {
        const cwd = await temp.create()
        const settingsHome = await temp.create()
        await mkdir(join(settingsHome, ".swiz"))
        await Bun.write(
          join(settingsHome, ".swiz", "settings.json"),
          JSON.stringify({ autoContinue: true, humaniseHookContext: false })
        )
        const github = mock(() => ({}))
        const local = mock(() => ({}))
        const replay = mock(async () => {})
        const payload = {
          cwd,
          session_id: crypto.randomUUID(),
          tool_name: "Bash",
          tool_input: { command: "echo fixture" },
          _agent: "claude",
          daemonContext: true,
          _daemonContext: true,
          _env: { SWIZ_DAEMON_CONTEXT: "1" },
        }
        const request: DispatchRequest = {
          canonicalEvent: sample.event,
          hookEventName: sample.wire,
          payloadStr: JSON.stringify(payload),
          daemonContext,
          settingsHomeOverride: settingsHome,
          disableTranscriptSummaryFallback: true,
          idleSecondsProvider: async () => 3600,
          repositoryCapabilityProvider: async () => ({
            canonicalRoot: cwd,
            repoKey: cwd,
            isRepo: true,
            repoSlug: "fixture/repository",
            hasGhCli: true,
            resolvedAt: Date.now(),
          }),
          replayPendingMutations: replay,
          manifestProvider: async () => [
            {
              event: sample.event,
              hooks: [
                {
                  hook: {
                    name: sample.name,
                    event: sample.event,
                    async: sample.async,
                    sideEffect: true,
                    run: github,
                  },
                },
                { hook: { name: "stop-git-status", event: sample.event, run: local } },
              ],
            },
          ],
        }

        const result = await executeDispatch(request)
        expect(local).toHaveBeenCalledTimes(1)
        expect(github).toHaveBeenCalledTimes(daemonContext ? 1 : 0)
        expect(replay).toHaveBeenCalledTimes(daemonContext ? 1 : 0)
        expect(result.timing.hookCount).toBe(daemonContext ? 2 : 1)
      })
    }
  }

  for (const replay of [replayPreToolUse, replayBlocking, replayContext]) {
    test(`${replay.name} cannot enable GitHub hooks with captured daemon fields`, async () => {
      const cwd = await temp.create()
      const github = mock(() => ({}))
      const local = mock(() => ({}))
      const groups: HookGroup[] = [
        {
          event: "sessionStart",
          hooks: [
            { hook: { name: "sessionstart-health-snapshot", event: "sessionStart", run: github } },
            { hook: { name: "local-replay-fixture", event: "sessionStart", run: local } },
          ],
        },
      ]
      const payload = { cwd, daemonContext: true, _daemonContext: true }
      const filtered = await applyHookSettingFilters(groups, payload)
      await replay(filtered, JSON.stringify(payload))
      expect(github).not.toHaveBeenCalled()
      expect(local).toHaveBeenCalledTimes(1)
    })
  }
})
