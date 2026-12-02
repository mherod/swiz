import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GIT_ADD_GUARDIAN_DENIAL_TOKEN } from "./guardian-review.ts"
import {
  enrichPayloadWithGuardianHistory,
  GUARDIAN_HISTORY_MAX_BYTES,
} from "./guardian-review-history.ts"
import { parseTranscriptSummary } from "./transcript-summary.ts"

const COMMAND = "sh scripts/github-delivery.sh commit stage --path src/example.ts"
const COMPACTION = JSON.stringify({ type: "compacted" })
const roots: string[] = []

function call(id: string, command = COMMAND, escalated = false, extra = ""): string {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: id,
      input: `text(await tools.exec_command(${JSON.stringify({
        cmd: command,
        ...(escalated ? { sandbox_permissions: "require_escalated" } : {}),
      })}));${extra}`,
    },
  })
}

function output(id: string, value: unknown): string {
  return JSON.stringify({
    timestamp: new Date(Date.now() - 1000).toISOString(),
    type: "response_item",
    payload: { type: "custom_tool_call_output", call_id: id, output: value },
  })
}

function failure(id: string): string {
  return output(id, { exit_code: 128, output: "fatal: index.lock: Operation not permitted" })
}

function denial(id: string, command: string): string[] {
  return [
    call(id, command, true),
    output(
      id,
      `Script error:\nCommand blocked by PreToolUse hook: ${GIT_ADD_GUARDIAN_DENIAL_TOKEN}`
    ),
  ]
}

async function fixture(lines: string[], command = COMMAND) {
  const root = await mkdtemp(join(tmpdir(), "swiz-guardian-history-"))
  roots.push(root)
  const path = join(root, "transcript.jsonl")
  const text = lines.join("\n")
  await Bun.write(path, text)
  return {
    payload: { transcript_path: path, tool_input: { command } },
    summary: parseTranscriptSummary(text),
  }
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

describe("Guardian history across compaction", () => {
  test.each([
    COMPACTION,
    JSON.stringify({ type: "event_msg", payload: { type: "context_compacted" } }),
  ])("recovers the prior exact failure across %s", async (boundary) => {
    const { payload, summary } = await fixture([
      call("prior"),
      failure("prior"),
      boundary,
      call("current", COMMAND, true),
    ])
    expect(summary.sessionLines).toHaveLength(1)
    expect((await enrichPayloadWithGuardianHistory(payload, summary))?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
  })

  test("keeps a batched prior attempt uncertain", async () => {
    const { payload, summary } = await fixture([
      call("prior", COMMAND, false, 'text(await tools.exec_command({cmd:"git status"}));'),
      failure("prior"),
      COMPACTION,
      call("current", COMMAND, true),
    ])
    expect((await enrichPayloadWithGuardianHistory(payload, summary))?.priorSandboxAttempt).toBe(
      "unknown"
    )
  })

  test("does not borrow a different command's permission failure", async () => {
    const { payload, summary } = await fixture([
      call("other", "touch /other/path"),
      failure("other"),
      COMPACTION,
      call("current", COMMAND, true),
    ])
    expect((await enrichPayloadWithGuardianHistory(payload, summary))?.priorSandboxAttempt).toBe(
      "not-attempted"
    )
  })

  test("a later successful sandbox attempt supersedes the older failure", async () => {
    const { payload, summary } = await fixture([
      call("old"),
      failure("old"),
      call("latest"),
      output("latest", { exit_code: 0, output: "done" }),
      COMPACTION,
      call("current", COMMAND, true),
    ])
    expect((await enrichPayloadWithGuardianHistory(payload, summary))?.priorSandboxAttempt).toBe(
      "succeeded"
    )
  })

  test("preserves unresolved git-add denials across compaction and fresh failed attempts", async () => {
    const command = "git add -- src/example.ts"
    const { payload, summary } = await fixture(
      [
        call("prior", command),
        failure("prior"),
        ...denial("one", command),
        call("again", command),
        failure("again"),
        ...denial("two", command),
        ...denial("three", command),
        COMPACTION,
        call("new-attempt", command),
        failure("new-attempt"),
        call("current", command, true),
      ],
      command
    )
    const context = await enrichPayloadWithGuardianHistory(payload, summary)
    expect(context?.priorSandboxAttempt).toBe("permission-failed")
    expect(context?.recentGitAddGuardianDenialCount).toBe(3)
  })

  test("a successful matching operation clears earlier git-add denials", async () => {
    const command = "git add -- src/example.ts"
    const { payload, summary } = await fixture(
      [
        call("prior", command),
        failure("prior"),
        ...denial("one", command),
        ...denial("two", command),
        ...denial("three", command),
        call("success", command, true),
        output("success", { exit_code: 0, output: "done" }),
        call("again", command),
        failure("again"),
        COMPACTION,
        call("current", command, true),
      ],
      command
    )
    const context = await enrichPayloadWithGuardianHistory(payload, summary)
    expect(context?.priorSandboxAttempt).toBe("permission-failed")
    expect(context?.recentGitAddGuardianDenialCount).toBe(0)
  })

  test("ordinary sandboxed calls never open the historical transcript", async () => {
    const read = spyOn(Bun, "file").mockImplementation(() => {
      throw new Error("unexpected I/O")
    })
    try {
      expect(
        await enrichPayloadWithGuardianHistory(
          { transcript_path: "/unused", tool_input: { command: COMMAND } },
          parseTranscriptSummary(call("ordinary"))
        )
      ).toBeNull()
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  test("bounded history cannot falsely prove no earlier attempt exists", async () => {
    const { payload, summary } = await fixture([
      call("old"),
      failure("old"),
      JSON.stringify({ type: "event_msg", payload: "x".repeat(GUARDIAN_HISTORY_MAX_BYTES + 1) }),
      COMPACTION,
      call("current", COMMAND, true),
    ])
    expect((await enrichPayloadWithGuardianHistory(payload, summary))?.priorSandboxAttempt).toBe(
      "unknown"
    )
  })

  test("respects caller cancellation before historical I/O", async () => {
    const { payload, summary } = await fixture([COMPACTION, call("current", COMMAND, true)])
    await expect(
      enrichPayloadWithGuardianHistory(payload, summary, AbortSignal.abort())
    ).rejects.toThrow()
  })
})
