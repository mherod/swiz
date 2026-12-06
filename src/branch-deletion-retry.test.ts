import { describe, expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import guardianAwareness, {
  evaluateGuardianAwareness,
} from "../hooks/pretooluse-guardian-awareness.ts"
import { executeDispatch } from "./dispatch/execute.ts"
import { getHookSpecificOutput } from "./utils/hook-specific-output.ts"
import { makeTempGitRepo, useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-ref-retry-")
const session = "ref-retry-session"
const deletion = "git branch -d -- prune/one prune/two"
const readback = "git for-each-ref --format='%(refname) %(objectname)' refs/heads"
const permissionError =
  "error: could not delete references: Unable to create '/repo/.git/packed-refs.lock': Permission denied"

function execution(
  cwd: string,
  command: string,
  output: string,
  exitCode: number,
  thread = session
) {
  return JSON.stringify({
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: thread,
      item: {
        type: "CommandExecution",
        command: ["/bin/sh", "-c", command],
        cwd: pathToFileURL(cwd).href,
        status: exitCode === 0 ? "completed" : "failed",
        aggregated_output: output,
        exit_code: exitCode,
      },
    },
  })
}

function call(cwd: string, command: string, id: string, extraTool = "") {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: id,
      input: `text(await tools.exec_command(${JSON.stringify({ cmd: command, workdir: cwd })}));${extraTool}`,
    },
  })
}

function result(id: string, output: string, code: number) {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: id,
      output: [{ type: "input_text", text: JSON.stringify({ exit_code: code, output }) }],
    },
  })
}

async function check(cwd: string, path: string, command: string, enabled = true) {
  return getHookSpecificOutput(
    await evaluateGuardianAwareness({
      _agent: "codex",
      tool_name: "Bash",
      cwd,
      session_id: session,
      transcript_path: path,
      tool_input: { command },
      _effectiveSettings: { gitSandboxEnforcement: enabled },
    })
  )
}

async function transcript(cwd: string, lines: string[]) {
  const path = join(cwd, "session.jsonl")
  await Bun.write(path, `${lines.join("\n")}\n`)
  return path
}

describe("branch deletion retry guard", () => {
  test("denies the same ref across spellings and reads, preserving other branches and checkouts", async () => {
    const dir = await tmp.create()
    const other = await tmp.create()
    const path = await transcript(dir, [
      execution(dir, deletion, permissionError, 1),
      JSON.stringify({ type: "compacted" }),
      execution(dir, readback, "refs/heads/prune/one", 0),
    ])
    for (const command of [
      deletion,
      "git branch --delete prune/two",
      "git branch -D -- prune/one",
      "git status --short && git branch -d -- prune/one",
      "git branch -d -- prune/one || git status",
    ]) {
      const decision = await check(dir, path, command)
      expect(decision?.permissionDecision).toBe("deny")
      expect(decision?.permissionDecisionReason).toContain("git for-each-ref")
    }
    expect((await check(dir, path, readback))?.permissionDecision).not.toBe("deny")
    expect((await check(dir, path, "git branch -d -- prune/three"))?.permissionDecision).not.toBe(
      "deny"
    )
    expect((await check(dir, path, "git branch -rd -- prune/one"))?.permissionDecision).not.toBe(
      "deny"
    )
    expect((await check(other, path, deletion))?.permissionDecision).not.toBe("deny")
    expect(
      (await check(other, path, `git -C '${dir}' branch -d prune/one`))?.permissionDecision
    ).toBe("deny")
    expect((await check(dir, path, deletion, false))?.permissionDecision).not.toBe("deny")
    const escalated = await evaluateGuardianAwareness({
      _agent: "codex",
      tool_name: "Bash",
      tool_input: { command: deletion, sandbox_permissions: "require_escalated" },
      cwd: dir,
      session_id: session,
      transcript_path: path,
      _guardianReview: {
        requested: true,
        source: "codex-transcript",
        priorSandboxAttempt: "permission-failed",
      },
    })
    expect(getHookSpecificOutput(escalated)?.permissionDecision).toBe("deny")
  })

  test("requires an attributable failed Git ref write and a matching session", async () => {
    const dir = await tmp.create()
    for (const line of [
      execution(dir, deletion, permissionError, 0),
      execution(dir, deletion, permissionError, 1, "another-session"),
      execution(dir, "git status", permissionError, 1),
      execution(dir, deletion, "error: The branch 'prune/one' is not fully merged.", 1),
      execution(dir, deletion, "fatal: Unable to create '.git/packed-refs.lock': File exists", 128),
      execution(dir, deletion, "fatal: Unable to create '.git/index.lock': Permission denied", 128),
      execution(dir, deletion, "fatal: unable to access object database: Permission denied", 128),
      execution(dir, `printf '%s' "${permissionError}"; ${deletion}`, permissionError, 1),
      JSON.stringify({ type: "message", payload: permissionError }),
    ]) {
      expect(
        (await check(dir, await transcript(dir, [line]), deletion))?.permissionDecision
      ).not.toBe("deny")
    }
  })

  test("pairs single literal tool calls with their terminal result and ignores ambiguous wrappers", async () => {
    const dir = await tmp.create()
    const first = call(dir, deletion, "previous")
    for (const lines of [
      [first, result("other", permissionError, 1)],
      [
        call(dir, deletion, "previous", 'await tools.exec_command({cmd:"git status"})'),
        result("previous", permissionError, 1),
      ],
      [call(await tmp.create(), deletion, "previous"), result("previous", permissionError, 1)],
    ]) {
      expect(
        (await check(dir, await transcript(dir, lines), deletion))?.permissionDecision
      ).not.toBe("deny")
    }
    const path = await transcript(dir, [
      first,
      result("previous", permissionError, 1),
      call(dir, deletion, "current"),
    ])
    expect((await check(dir, path, deletion))?.permissionDecision).toBe("deny")
  })

  test("uses the session checkout for direct calls and distinguishes unavailable and successful receipts", async () => {
    const dir = await tmp.create()
    const start = (id: string) =>
      JSON.stringify({ type: "session_meta", payload: { id, cwd: dir } })
    const direct = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "functions.exec_command",
        call_id: "del",
        arguments: JSON.stringify({ cmd: deletion }),
      },
    })
    const failed = result(
      "del",
      "fatal: cannot lock ref 'refs/heads/prune/one': Read-only file system",
      128
    )
    const path = await transcript(dir, [start(session), direct])
    expect((await check(dir, path, deletion))?.permissionDecision).not.toBe("deny")
    await transcript(dir, [start("different"), direct, failed])
    expect((await check(dir, path, deletion))?.permissionDecision).not.toBe("deny")
    await transcript(dir, [
      start(session),
      direct,
      failed,
      execution(dir, "git branch -d prune/one", "Deleted branch prune/one", 0),
    ])
    expect((await check(dir, path, "git branch -d prune/one"))?.permissionDecision).not.toBe("deny")
    expect((await check(dir, path, "git branch -d prune/two"))?.permissionDecision).toBe("deny")
  })

  test("waits for a yielded deletion's own terminal exit before blocking a retry", async () => {
    const dir = await tmp.create()
    const first = call(dir, deletion, "start")
    const yielded = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "start",
        output: [
          { type: "input_text", text: JSON.stringify({ session_id: 47, output: permissionError }) },
        ],
      },
    })
    const poll = (id: string, processId: number) =>
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: id,
          input: `text(await tools.write_stdin({session_id:${processId},chars:""}))`,
        },
      })
    const waiting = [first, yielded, poll("unrelated", 49), result("unrelated", "", 1)]
    expect(
      (await check(dir, await transcript(dir, waiting), deletion))?.permissionDecision
    ).not.toBe("deny")
    const finished = [...waiting, poll("finish", 47), result("finish", "", 1)]
    expect((await check(dir, await transcript(dir, finished), deletion))?.permissionDecision).toBe(
      "deny"
    )
  })

  test("recognizes the same ref store from another linked worktree or an explicit Git directory", async () => {
    const repo = await makeTempGitRepo(tmp)
    const linked = join(await tmp.create(), "linked")
    expect(
      Bun.spawnSync(["git", "worktree", "add", "--detach", linked, "HEAD"], { cwd: repo }).exitCode
    ).toBe(0)
    const item = JSON.parse(
      execution(repo, deletion, "error: cannot lock ref 'refs/heads/prune/one': EPERM", 1)
    )
    item.payload.item.command = ["git", "branch", "-d", "--", "prune/one", "prune/two"]
    const path = await transcript(repo, [JSON.stringify(item)])
    expect((await check(linked, path, "git branch -d prune/one"))?.permissionDecision).toBe("deny")
    expect(
      (await check(linked, path, `git --git-dir='${repo}/.git' branch -d prune/one`))
        ?.permissionDecision
    ).toBe("deny")
    expect((await check(linked, path, readback))?.permissionDecision).not.toBe("deny")
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "blocks a second Git process after a real packed-ref denial and permits readback",
    async () => {
      const dir = await makeTempGitRepo(tmp)
      const trace = join(dir, "git-trace.jsonl")
      function git(args: string[], traced = false) {
        return Bun.spawnSync(["git", ...args], {
          cwd: dir,
          env: traced ? { ...process.env, GIT_TRACE2_EVENT: trace } : process.env,
        })
      }
      for (const name of ["prune/one", "prune/two"]) expect(git(["branch", name]).exitCode).toBe(0)
      expect(git(["pack-refs", "--all", "--prune"]).exitCode).toBe(0)
      const readArgs = ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]
      const deleteArgs = ["branch", "-d", "--", "prune/one", "prune/two"]
      const before = git(readArgs).stdout.toString()
      const path = await transcript(dir, [])
      const dispatch = async (command: string) => {
        const { response } = await executeDispatch({
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            _agent: "codex",
            cwd: dir,
            session_id: session,
            transcript_path: path,
            tool_name: "Bash",
            tool_input: { command },
          }),
          daemonContext: true,
          settingsHomeOverride: dir,
          manifestProvider: async () => [
            { event: "preToolUse", matcher: "Bash", hooks: [{ hook: guardianAwareness }] },
          ],
          replayPendingMutations: async () => {},
        })
        return getHookSpecificOutput(response)
      }
      const attempt = async () => {
        const decision = await dispatch(deletion)
        if (decision?.permissionDecision === "deny") return decision
        const proc = git(deleteArgs, true)
        expect(proc.exitCode).toBe(1)
        const stderr = proc.stderr.toString()
        expect(stderr).toMatch(
          /packed-refs\.lock.*(?:Permission denied|Operation not permitted|Read-only file system)/i
        )
        await transcript(dir, [execution(dir, deletion, stderr, proc.exitCode)])
        return decision
      }
      const gitDir = join(dir, ".git")
      await chmod(gitDir, 0o555)
      try {
        expect((await attempt())?.permissionDecision).not.toBe("deny")
        expect((await attempt())?.permissionDecision).toBe("deny")
        expect((await dispatch(readback))?.permissionDecision).not.toBe("deny")
        const after = git(readArgs, true)
        expect(after.exitCode).toBe(0)
        expect(after.stdout.toString()).toBe(before)
        const starts = (await Bun.file(trace).text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((event) => event.event === "start")
        expect(starts.map((event) => event.argv.slice(1))).toEqual([deleteArgs, readArgs])
      } finally {
        await chmod(gitDir, 0o755)
      }
    }
  )
})
