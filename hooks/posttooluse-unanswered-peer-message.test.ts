import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolHookInput } from "../src/schemas.ts"
import hook, {
  evaluatePosttooluseUnansweredPeerMessage,
} from "./posttooluse-unanswered-peer-message.ts"

const directories: string[] = []
const input: ToolHookInput = {
  session_id: "peer-hook-regression",
  cwd: tmpdir(),
  tool_name: "Bash",
  tool_input: { command: "git status" },
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })))
})

describe("posttooluse-unanswered-peer-message", () => {
  it("does not open a known Codex transcript", async () => {
    const file = spyOn(Bun, "file")
    try {
      expect(
        await evaluatePosttooluseUnansweredPeerMessage({
          ...input,
          _agent: "codex",
          transcript_path: join(tmpdir(), "unread-codex-transcript.jsonl"),
        })
      ).toEqual({})
      expect(file).not.toHaveBeenCalled()
    } finally {
      file.mockRestore()
    }
  })

  it("recognizes Codex transcript paths without an explicit agent", async () => {
    const file = spyOn(Bun, "file")
    try {
      expect(
        await evaluatePosttooluseUnansweredPeerMessage({
          ...input,
          transcript_path: join(tmpdir(), ".codex/sessions/rollout.jsonl"),
        })
      ).toEqual({})
      expect(file).not.toHaveBeenCalled()
    } finally {
      file.mockRestore()
    }
  })

  it("still emits Claude peer guidance and forwards cancellation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "swiz-peer-hook-"))
    directories.push(directory)
    const path = join(directory, "transcript.jsonl")
    const delivered = JSON.stringify({
      type: "user",
      message: { content: `<cross${"-"}session-message from-name="waiting-peer">Can you reply?` },
    })
    const tool = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: {} }] },
    })
    await Bun.write(path, [delivered, tool, tool, tool, ""].join("\n"))
    const payload = { ...input, _agent: "claude", transcript_path: path }
    expect(JSON.stringify(await hook.run(payload))).toContain("waiting-peer")
    expect(await hook.run(payload, { signal: AbortSignal.abort() })).toEqual({})
  })
})
