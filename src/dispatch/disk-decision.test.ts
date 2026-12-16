import { expect, spyOn, test } from "bun:test"
import { recordDiskDecision } from "./disk-decision.ts"
import * as capture from "./incoming-capture.ts"

test("disk decisions distinguish the shell from native hooks without copying the command", async () => {
  const enabled = spyOn(capture, "shouldCaptureIncomingPayloads").mockReturnValue(true)
  const append = spyOn(capture, "appendPayloadToJsonl").mockResolvedValue(undefined)
  const input = {
    session_id: "session-123",
    tool_use_id: "call-456",
    _agent: "codex",
    _swizDispatchId: "dispatch-789",
    tool_input: { command: "do not log" },
    cwd: "private path",
    tool_response: "private response",
  }
  try {
    await recordDiskDecision("preToolUse", "deny", input)
    await recordDiskDecision("codexShell", "pass", input)
    const [first, second] = append.mock.calls
    expect(first?.[0]).toBe("diskSpace")
    expect(JSON.parse(JSON.stringify(first?.[1]))).toEqual({
      session_id: "session-123",
      tool_use_id: "call-456",
      _agent: "codex",
      _swizDispatchId: "dispatch-789",
      trigger: "preToolUse:deny",
    })
    expect(second?.[1].trigger).toBe("codexShell:pass")
    enabled.mockReturnValue(false)
    await recordDiskDecision("codexShell", "deny", input)
    expect(append).toHaveBeenCalledTimes(2)
    enabled.mockReturnValue(true)
    append.mockRejectedValueOnce(new Error("ENOSPC"))
    await recordDiskDecision("permissionRequest", "deny", input)
    expect(append).toHaveBeenCalledTimes(3)
  } finally {
    enabled.mockRestore()
    append.mockRestore()
  }
})
