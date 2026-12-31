import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import {
  isClaudeTempPath,
  mentionsClaudeTemp,
  PUBLIC_TMP_ROOT,
  SWIZ_INCOMING_ROOT,
  SWIZ_MCP_CHANNEL_DRAIN_INTERVAL_MS,
  SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS,
  stopIncompleteTasksLogPath,
  swizDispatchLogPath,
  swizFollowUpIssueBodyPath,
  swizGhCacheDir,
  swizMcpChannelStatusPath,
  swizPseudoHookLogPath,
  TMP_ROOT,
  taskListSyncSentinelPath,
} from "./temp-paths.ts"

describe("TMP_ROOT", () => {
  test("equals os.tmpdir() — honours TMPDIR environment variable", () => {
    expect(TMP_ROOT).toBe(tmpdir())
  })

  test("is a non-empty string", () => {
    expect(typeof TMP_ROOT).toBe("string")
    expect(TMP_ROOT.length).toBeGreaterThan(0)
  })
})

describe("PUBLIC_TMP_ROOT", () => {
  test("uses stable /tmp for human-inspected captures", () => {
    expect(PUBLIC_TMP_ROOT).toBe("/tmp")
    expect(SWIZ_INCOMING_ROOT).toBe("/tmp/swiz-incoming")
  })

  test("taskListSyncSentinelPath uses PUBLIC_TMP_ROOT so daemon and CLI dispatch agree", () => {
    expect(taskListSyncSentinelPath("session-x")).toBe(
      "/tmp/swiz-tasklist-sync-session-x.timestamp"
    )
  })
})

describe("Claude's temp folder", () => {
  test.each([
    "/private/tmp/claude-501",
    "/tmp/claude-501/s/1/scratchpad/a.ts",
    "/private/tmp/claude-*/s",
  ])("isClaudeTempPath accepts %s", (path) => {
    expect(isClaudeTempPath(path)).toBe(true)
  })

  test.each([
    "/tmp/claude-notes.md",
    "/tmp/claude-501.log",
    "/repo/tmp/claude-501/a.ts",
    "/private/tmp/other/claude-501",
  ])("isClaudeTempPath rejects %s", (path) => {
    expect(isClaudeTempPath(path)).toBe(false)
  })

  test("mentionsClaudeTemp finds the folder inside a script", () => {
    expect(mentionsClaudeTemp('open("/private/tmp/claude-501/a.js", "w")')).toBe(true)
    expect(mentionsClaudeTemp('open("/tmp/claude-501-notes.md", "w")')).toBe(false)
  })
})

describe("path builder functions use TMP_ROOT", () => {
  test("stopIncompleteTasksLogPath starts with TMP_ROOT", () => {
    expect(stopIncompleteTasksLogPath()).toStartWith(TMP_ROOT)
  })

  test("stopIncompleteTasksLogPath ends with swiz-logging.log", () => {
    expect(stopIncompleteTasksLogPath()).toEndWith("swiz-logging.log")
  })

  test("swizDispatchLogPath starts with TMP_ROOT", () => {
    expect(swizDispatchLogPath()).toStartWith(TMP_ROOT)
  })

  test("swizPseudoHookLogPath starts with TMP_ROOT", () => {
    expect(swizPseudoHookLogPath()).toStartWith(TMP_ROOT)
  })

  test("MCP heartbeat freshness exceeds the drain interval", () => {
    expect(SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS).toBeGreaterThan(SWIZ_MCP_CHANNEL_DRAIN_INTERVAL_MS)
  })

  test("swizMcpChannelStatusPath starts with TMP_ROOT", () => {
    expect(swizMcpChannelStatusPath("project")).toStartWith(TMP_ROOT)
  })

  test("swizGhCacheDir defaults to TMP_ROOT/swiz-gh-cache", () => {
    const original = process.env.SWIZ_GH_CACHE_DIR
    try {
      delete process.env.SWIZ_GH_CACHE_DIR
      expect(swizGhCacheDir()).toBe(`${TMP_ROOT}/swiz-gh-cache`)
    } finally {
      if (original !== undefined) {
        process.env.SWIZ_GH_CACHE_DIR = original
      }
    }
  })

  test("swizGhCacheDir honours SWIZ_GH_CACHE_DIR override", () => {
    const original = process.env.SWIZ_GH_CACHE_DIR
    try {
      process.env.SWIZ_GH_CACHE_DIR = "/custom/gh/cache"
      expect(swizGhCacheDir()).toBe("/custom/gh/cache")
    } finally {
      if (original !== undefined) {
        process.env.SWIZ_GH_CACHE_DIR = original
      } else {
        delete process.env.SWIZ_GH_CACHE_DIR
      }
    }
  })

  test("swizFollowUpIssueBodyPath constructs timestamped path under TMP_ROOT", () => {
    expect(swizFollowUpIssueBodyPath(1234567890)).toBe(`${TMP_ROOT}/swiz-follow-up-1234567890.md`)
    expect(swizFollowUpIssueBodyPath("2026-08-17")).toBe(`${TMP_ROOT}/swiz-follow-up-2026-08-17.md`)
  })
})
