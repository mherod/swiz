import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { getGitClient } from "../src/git/client.ts"
import { getIssueStore, resetIssueStore } from "../src/issue-store.ts"
import { fileClaimProjectKey } from "../src/session-file-claims.ts"
import { initTestGitRepo, useTempDir } from "../src/utils/test-utils.ts"
import { evaluatePosttooluseReadClaims } from "./posttooluse-read-claims.ts"

const SESSION = "session-reader"
const PEER = "session-peer"
const tmp = useTempDir("swiz-read-claims-")

let repo: string

function run(args: string[]): string {
  const result = getGitClient().runSync(args, { cwd: repo })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

beforeEach(async () => {
  const base = await tmp.create()
  mkdirSync(join(base, "repo"), { recursive: true })
  repo = realpathSync(join(base, "repo"))
  resetIssueStore()
  getIssueStore(join(base, "test.db"))
  await initTestGitRepo(repo)
  run(["config", "user.email", "test@example.invalid"])
  run(["config", "user.name", "Test"])
  run(["config", "commit.gpgsign", "false"])
  await Bun.write(join(repo, "clean.ts"), "export const a = 1\n")
  await Bun.write(join(repo, "dirty.ts"), "export const b = 1\n")
  run(["add", "."])
  run(["commit", "-q", "-m", "init"])
  await Bun.write(join(repo, "dirty.ts"), "export const b = 2\n")
})

afterEach(() => {
  resetIssueStore()
})

function claims() {
  return getIssueStore().fileClaims.list(fileClaimProjectKey(repo))
}

function read(toolName: string, toolInput: Record<string, unknown>, extra = {}) {
  return evaluatePosttooluseReadClaims({
    cwd: repo,
    session_id: SESSION,
    tool_name: toolName,
    tool_input: toolInput,
    ...extra,
  })
}

describe("posttooluse-read-claims", () => {
  test("reading a dirty unowned file advises without claiming it", async () => {
    const before = await Bun.file(join(repo, "dirty.ts")).text()
    const output = await read("Read", { file_path: join(repo, "dirty.ts") })
    expect(claims()).toEqual([])
    expect(JSON.stringify(output)).toContain("dirty.ts")
    expect(JSON.stringify(output)).toContain("Reading a file does not establish ownership")
    expect(await Bun.file(join(repo, "dirty.ts")).text()).toBe(before)
  })

  test("shell inspection leaves modified and untracked files unclaimed", async () => {
    await Bun.write(join(repo, "new.ts"), "untracked\n")
    const output = await read("Bash", { command: "sed -n 1,5p dirty.ts && cat new.ts clean.ts" })
    expect(claims()).toEqual([])
    expect(JSON.stringify(output)).toContain("dirty.ts, new.ts")
  })

  test("reading a staged change leaves it unclaimed and staged", async () => {
    await Bun.write(join(repo, "clean.ts"), "export const a = 2\n")
    run(["add", "clean.ts"])
    await read("Read", { file_path: join(repo, "clean.ts") })
    expect(claims()).toEqual([])
    expect(run(["diff", "--cached", "--name-only"])).toBe("clean.ts")
  })

  test("never claims a clean file", async () => {
    const output = await read("Read", { file_path: join(repo, "clean.ts") })
    expect(claims()).toEqual([])
    expect(output).toEqual({})
  })

  test("leaves a dirty file another session edited", async () => {
    getIssueStore().recordSessionEdit(fileClaimProjectKey(repo), PEER, join(repo, "dirty.ts"))
    await read("Read", { file_path: join(repo, "dirty.ts") })
    expect(claims()).toEqual([])
  })

  test.each([SESSION, PEER])(
    "does not read transcript history for files owned by %s",
    async (owner) => {
      const transcript = join(repo, "..", "unnecessary-history.jsonl")
      getIssueStore().recordSessionEdit(fileClaimProjectKey(repo), owner, join(repo, "dirty.ts"))
      const files = spyOn(Bun, "file")
      try {
        await read("Read", { file_path: join(repo, "dirty.ts") }, { transcript_path: transcript })
        expect(files).not.toHaveBeenCalledWith(transcript)
        expect(claims()).toEqual([])
      } finally {
        files.mockRestore()
      }
    }
  )

  test.each([SESSION, PEER])("preserves an explicit claim held by %s", async (owner) => {
    getIssueStore().fileClaims.mutate({
      projectKey: fileClaimProjectKey(repo),
      sessionId: owner,
      paths: [join(repo, "dirty.ts")],
      action: "claim",
      leaseMs: 60_000,
    })
    const before = claims()
    await read("Read", { file_path: join(repo, "dirty.ts") })
    expect(claims()).toEqual(before)
  })

  test("does not reclaim a file this session disowned", async () => {
    const transcript = join(repo, "..", "transcript.jsonl")
    const disown = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "mcp__swiz__FileOwnership",
            input: { action: "disown", sessionId: SESSION, paths: ["dirty.ts"] },
          },
        ],
      },
    }
    const result = (id: string) =>
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] },
      })
    const check = () =>
      read("Read", { file_path: join(repo, "dirty.ts") }, { transcript_path: transcript })
    const pending = `${JSON.stringify(disown)}\n${result("unrelated")}\n`
    await Bun.write(transcript, pending)
    expect(JSON.stringify(await check())).toContain("dirty.ts")
    await Bun.write(transcript, `${pending}${result("t1")}\n`)
    expect(await check()).toEqual({})
    expect(claims()).toEqual([])
  })

  test("ignores tools that read nothing", async () => {
    await read("Bash", { command: "git status" })
    expect(claims()).toEqual([])
  })
})
