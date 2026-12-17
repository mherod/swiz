import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import type { ResourceReadings } from "../utils/launch-resources.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { recordDiskDecision } from "./disk-decision.ts"
import * as capture from "./incoming-capture.ts"

const tmp = useTempDir("swiz-resource-log-")

test("resource decisions retain readings and reasons without copying the command", async () => {
  const enabled = spyOn(capture, "shouldCaptureIncomingPayloads").mockReturnValue(true)
  const dir = await tmp.create()
  const write = capture.appendSummaryToJsonl
  const append = spyOn(capture, "appendSummaryToJsonl").mockImplementation((name, summary) =>
    write(name, summary, dir)
  )
  const readings: ResourceReadings = {
    disk: [
      { bytes: 7 * 1024 ** 3, status: "ok" },
      { bytes: 0, status: "low" },
    ],
    memory: [
      { bytes: null, status: "invalid" },
      { bytes: null, status: "timeout" },
    ],
  }
  const empty = { disk: [], memory: [] }
  const input = {
    session_id: "session-123",
    tool_use_id: "call-456",
    _agent: "codex",
    _swizDispatchId: "dispatch-789",
    tool_input: { command: "do not log" },
    cwd: "private path",
    tool_response: "private response",
    tool_call_id: { command: "private command" },
    _env: { PRIVATE: "private environment" },
    reasons: ["private input"],
  }
  try {
    await recordDiskDecision("preToolUse", "deny", input, readings)
    await recordDiskDecision("codexShell", "pass", input, empty)
    const contents = await Bun.file(join(dir, "diskSpace.jsonl")).text()
    expect(contents).not.toMatch(/private|do not log/i)
    const lines = contents.trim().split("\n")
    const [first, second] = lines.map((line) => JSON.parse(line))
    expect(first).toMatchObject({
      session_id: "session-123",
      tool_use_id: "call-456",
      _agent: "codex",
      _swizDispatchId: "dispatch-789",
      trigger: "preToolUse:deny",
      ...readings,
      minimumBytes: { disk: 5 * 1024 ** 3, memory: 2 * 1024 ** 3 },
      reasons: ["disk-low", "memory-timeout"],
    })
    expect(second).toMatchObject({ trigger: "codexShell:pass", reasons: ["exempt"] })
    enabled.mockReturnValue(false)
    await recordDiskDecision("codexShell", "deny", input, readings)
    expect(append).toHaveBeenCalledTimes(2)
    enabled.mockReturnValue(true)
    append.mockRejectedValueOnce(new Error("ENOSPC"))
    await recordDiskDecision("permissionRequest", "deny", input, empty)
    expect(append).toHaveBeenCalledTimes(3)
    expect(append.mock.calls[2]?.[1].reasons).toEqual(["evaluation-error"])
  } finally {
    enabled.mockRestore()
    append.mockRestore()
  }
})

test("caller opt-out also suppresses daemon-side resource records", async () => {
  const append = spyOn(capture, "appendSummaryToJsonl").mockResolvedValue(undefined)
  try {
    for (const value of ["0", false, 0, { invalid: "value" }]) {
      const input = { _env: { SWIZ_CAPTURE_INCOMING: value } }
      await recordDiskDecision("resourceHook", "deny", input, { disk: [], memory: [] })
    }
    expect(append).not.toHaveBeenCalled()
  } finally {
    append.mockRestore()
  }
})
