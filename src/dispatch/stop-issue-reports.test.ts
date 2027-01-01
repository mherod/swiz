import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { fitsStopMessage, renderStopFinding } from "../stop-feedback.ts"
import { useTempDir, writeTask } from "../utils/test-utils.ts"
import { BlockingStrategy } from "./blockingStrategy.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"
import { executeDispatch } from "./execute.ts"
import { readStopReports } from "./stop-issue-reports.ts"

const { create } = useTempDir("swiz-stop-reports-")

const HOOK = "stop-git-status"
const URL = "https://github.com/mherod/swiz/issues/1234"
const FILE_ISSUE = `gh issue create --repo mherod/swiz --title "${HOOK}: wrong" --body-file /tmp/r.md`
const OFFER = `issue titled "${HOOK}: …"`

const line = (entry: object) => JSON.stringify(entry)

/** One finished Claude tool call. */
function call(name: string, input: object, output: unknown, failed = false, id = "call-1") {
  return [
    line({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }),
    line({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: failed }],
      },
    }),
  ]
}

const bash = (command: string, output: string = URL, failed = false, id = "call-1") =>
  call("Bash", { command }, output, failed, id)

/** One finished Codex tool call. */
function codexCall(type: "function_call" | "custom_tool_call", payload: object, output: string) {
  return [
    line({ type: "response_item", payload: { type, call_id: "c1", ...payload } }),
    line({ type: "response_item", payload: { type: `${type}_output`, call_id: "c1", output } }),
  ]
}

/** The connector returns structured data. Codex records what the exec cell rendered. */
function connector(name: string, input: object, output: object, id: string): [string, string] {
  const code = `const result = await tools.mcp__codex_apps__github_${name}(${line(input)}); text(result.structuredContent)`
  return [
    line({
      type: "response_item",
      payload: { type: "custom_tool_call", name: "exec", call_id: id, input: code },
    }),
    line({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: id,
        output: [
          { type: "input_text", text: "Script completed\nWall time 0.8 seconds\nOutput:\n" },
          { type: "input_text", text: line(output) },
        ],
      },
    }),
  ]
}

interface StopOptions {
  hooks?: Record<string, Record<string, unknown>>
  agentId?: string | null
  payload?: Record<string, unknown>
}

const BLOCK = { decision: "block", reason: "3 files are uncommitted.\nCommit your own changes." }

async function stop(transcript: string[] | null, options: StopOptions = {}) {
  const { hooks = { [HOOK]: BLOCK }, agentId = "claude", payload = {} } = options
  const cwd = await create()
  const path = join(cwd, "transcript.jsonl")
  if (transcript) await Bun.write(path, `${transcript.join("\n")}\n`)
  return new BlockingStrategy().execute({
    cwd,
    canonicalEvent: "stop",
    hookEventName: "Stop",
    agentId,
    enrichedPayloadStr: JSON.stringify({ cwd, transcript_path: path, ...payload }),
    filteredGroups: [
      {
        event: "stop",
        hooks: Object.entries(hooks).map(([name, output]) => ({
          hook: { name, event: "stop", run: () => output },
        })),
      },
    ],
  })
}

const PROMPT = line({ type: "user", message: { content: "Please finish the work." } })

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

/** A Stop block that reached Claude. */
const claudeBlock = (reason: string, minutes = 1) =>
  line({
    type: "user",
    isMeta: true,
    message: { role: "user", content: `Stop hook feedback:\n${reason}` },
    timestamp: minutesAgo(minutes),
  })

/** A Stop block that reached Codex, which escapes the text as XML. */
const codexBlock = (reason: string, minutes = 1) =>
  line({
    timestamp: minutesAgo(minutes),
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: `<hook_prompt hook_run_id="run-1">${reason.replaceAll('"', "&quot;")}</hook_prompt>`,
        },
      ],
    },
  })

describe("hitting the same Stop block again", () => {
  const DEMAND = `Blocked again. If you cannot resolve this, you must file a public mherod/swiz ${OFFER} now, then stop.`

  test("insists on the swiz issue while the agent stays stuck, and accepts it", async () => {
    const first = (await stop([PROMPT])).reason as string
    expect(first).not.toContain("Blocked again.")
    const second = (await stop([PROMPT, claudeBlock(first, 2)])).reason as string
    expect(second).toBe(`${BLOCK.reason} ${DEMAND}`)
    expect(fitsStopMessage(second)).toBe(true)

    const stuck = [PROMPT, claudeBlock(first, 2), claudeBlock(second)]
    const third = await stop(stuck)
    expect(third.decision).toBe("block")
    expect(third.reason).toBe(second)
    expect((await stop([...stuck, ...bash(FILE_ISSUE)])).decision).toBeUndefined()
  })

  test("insists in Codex too", async () => {
    const first = (await stop([PROMPT], { agentId: "codex" })).reason as string
    const second = await stop([PROMPT, codexBlock(first)], { agentId: "codex" })
    const wire = parseValidatedAgentDispatchWireJson(second, "stop", "Stop", "codex")
    expect(wire.reason).toBe(`${BLOCK.reason} ${DEMAND}`)
  })

  test("judges a subagent by its own blocks", async () => {
    const first = (await stop([PROMPT])).reason as string
    const own = join(await create(), "agent.jsonl")
    const payload = { agent_transcript_path: own }
    await Bun.write(own, PROMPT)
    expect((await stop([claudeBlock(first)], { payload })).reason).toBe(first)
    await Bun.write(own, claudeBlock(first))
    expect((await stop([PROMPT], { payload })).reason).toContain(DEMAND)
  })

  const blockBy = (hook: string) => `Something is wrong.\nFix it. File an issue titled "${hook}: …"`
  const cases: Array<[string, string[]]> = [
    ["a block from much earlier", [claudeBlock(blockBy(HOOK), 11)]],
    ["a block from another hook", [claudeBlock(blockBy("stop-quality-checks"))]],
    ["a block from a longer hook name", [claudeBlock(blockBy(`${HOOK}-extra`))]],
    ["a pasted block", [claudeBlock(blockBy(HOOK)).replace('"isMeta":true,', "")]],
    [
      "a command that printed a block",
      bash("cat notes", `Stop hook feedback:\n${blockBy(HOOK)}`).map((entry) =>
        line({ ...JSON.parse(entry), timestamp: minutesAgo(1) })
      ),
    ],
  ]
  test.each(cases)("keeps the ordinary offer after %s", async (_name, transcript) => {
    const { reason } = await stop([PROMPT, ...transcript])
    expect(reason).toContain(`Cannot resolve it? File a public mherod/swiz ${OFFER}`)
  })

  test("never demands an issue for a security block", async () => {
    const hook = "stop-secret-scanner"
    const { reason } = await stop([claudeBlock(blockBy(hook))], { hooks: { [hook]: BLOCK } })
    expect(reason).not.toContain("mherod/swiz")
  })

  test("falls back to the shorter offer when the demand does not fit", async () => {
    const action = `Run ${"a-long-command ".repeat(7)}now.`
    const hooks = { [HOOK]: { decision: "block", reason: `${"cause ".repeat(20)}\n${action}` } }
    const { reason } = await stop([claudeBlock(blockBy(HOOK))], { hooks })
    expect(reason).toContain(`${action} Cannot resolve it?`)
    expect(fitsStopMessage(reason)).toBe(true)
  })
})

describe("escaping a Stop block", () => {
  test("a block says how to report the hook that raised it, and still blocks", async () => {
    const response = await stop([PROMPT])
    expect(response.decision).toBe("block")
    expect(response.reason).toStartWith(BLOCK.reason)
    expect(response.reason).toContain(OFFER)
    expect(response.reason).toContain("public mherod/swiz")
    expect(fitsStopMessage(response.reason)).toBe(true)
  })

  test("a recorded filing lets the agent stop and shows the issue", async () => {
    const response = await stop([PROMPT, ...bash(FILE_ISSUE)])
    expect(response.decision).toBeUndefined()
    expect(response.reason).toBe(`Stop allowed. Reported to swiz: \`${HOOK}\` (${URL})`)
    expect(response.systemMessage).toBe(response.reason)
    const [execution] = response.hookExecutions
    expect(execution.status).toBe("allow-with-reason")
    expect(execution.stdoutSnippet).toContain("3 files are uncommitted.")
  })

  test.each([
    `swiz gh issue create --repo mherod/swiz --title "${HOOK}: wrong"`,
    `swiz gh --account someone issue create --title "${HOOK}: wrong"`,
    `SWIZ_DIRECT=1 bun run index.ts gh issue create --title "${HOOK}: wrong"`,
    `sh "$HOME/skills/scripts/github-delivery.sh" gh issue create --title "${HOOK}: wrong"`,
    `swiz cross-repo-issue --file hooks/x.ts --repo mherod/swiz --title "${HOOK}: wrong"`,
    `swiz gh api repos/mherod/swiz/issues -f title="${HOOK}: wrong"`,
  ])("accepts %s", async (command) => {
    const output = `  Issue filed: ${URL}\n  Repo: mherod/swiz`
    expect((await stop(bash(command, output))).decision).toBeUndefined()
  })

  test("accepts the GitHub connector", async () => {
    const input = { method: "create", owner: "mherod", repo: "swiz", title: `${HOOK}: wrong` }
    const output = [{ type: "text", text: `{"id":"1","url":"${URL}"}` }]
    const tool = "mcp__github__issue_write"
    expect((await stop(call(tool, input, output))).decision).toBeUndefined()
    expect((await stop(call(tool, { ...input, method: "update" }, output))).decision).toBe("block")
  })

  test("accepts both Codex shell shapes, and Codex shows the result", async () => {
    const shell = { name: "exec_command", arguments: JSON.stringify({ cmd: FILE_ISSUE }) }
    const script = {
      name: "exec",
      input: `await tools.exec_command({ cmd: ${JSON.stringify(FILE_ISSUE)} })`,
    }
    const transcripts = [
      codexCall("function_call", shell, URL),
      codexCall("custom_tool_call", script, URL),
    ]
    for (const transcript of transcripts) {
      const response = await stop(transcript, { agentId: "codex" })
      const wire = parseValidatedAgentDispatchWireJson(response, "stop", "Stop", "codex")
      expect(wire.decision).toBeUndefined()
      expect(JSON.stringify(wire)).toContain(URL)
    }
    const blocked = await stop([PROMPT], { agentId: "codex" })
    const wire = parseValidatedAgentDispatchWireJson(blocked, "stop", "Stop", "codex")
    expect(wire.reason).toStartWith(BLOCK.reason)
    expect(wire.reason).toContain(OFFER)
  })

  test("a report outlasts later work and a compaction", async () => {
    const response = await stop([
      ...bash(FILE_ISSUE),
      line({ type: "system", subtype: "compact_boundary" }),
      PROMPT,
      ...bash("git status", "clean", false, "call-2"),
    ])
    expect(response.decision).toBeUndefined()
  })

  test("a subagent's own transcript counts", async () => {
    const own = join(await create(), "agent.jsonl")
    await Bun.write(own, bash(FILE_ISSUE).join("\n"))
    const response = await stop([PROMPT], { payload: { agent_transcript_path: own } })
    expect(response.decision).toBeUndefined()
  })
})

describe("report scope for a push (#1062)", () => {
  const key = "bbbbbbbbbbbb..aaaaaaaaaaaa/42"
  const push = {
    id: "push-main",
    kind: "push",
    title: "Publish main",
    reason: "5 commits ahead.",
    instruction: `Run /push. If prohibited, report \`Push blocked ${key} because …\`.`,
    doneWhen: "Published",
    pushRange: key,
  }

  test("a report for another failure cannot waive a structured push", async () => {
    const hooks = { [HOOK]: { ...BLOCK, _stopActions: [push] } }
    const response = await stop([claudeBlock(`${BLOCK.reason} ${OFFER}`), ...bash(FILE_ISSUE)], {
      hooks,
    })
    expect(response.decision).toBe("block")
    expect(response.reason).toContain(key)
  })

  test.each([claudeBlock, codexBlock])(
    "a push report cannot waive a later failure",
    async (block) => {
      const hooks = { [HOOK]: { ...BLOCK, _stopActions: [push] } }
      const prompt = (await stop([PROMPT], { hooks })).reason as string
      expect(prompt).toContain(key)
      const response = await stop([block(prompt), ...bash(FILE_ISSUE)])
      expect(response.decision).toBe("block")
      expect(response.reason).toStartWith(BLOCK.reason)
    }
  )
})

describe("Codex GitHub issue creation (#1074)", () => {
  // Public fields read back from #1073, in the connector's normalized result shape.
  const hook = "stop-ship-checklist"
  const title =
    "stop-ship-checklist: respect an explicit no-push instruction for a commit and its descendants"
  const url = "https://github.com/mherod/swiz/issues/1073"
  const input = { repository_full_name: "mherod/swiz", title, body: "Reproduction details" }
  const issue = { url, title, issue_number: 1073, state: "open" }
  const output = { issue, url, display_url: url, title, display_title: title }
  const options = { agentId: "codex", hooks: { [hook]: BLOCK } }
  const createIssue = (args = {}, result: object = output) =>
    connector("create_issue", { ...input, ...args }, result, "creation")
  const [request, response] = createIssue()
  const tool = "mcp__codex_apps__github_create_issue"

  test("names a supported route before filing", async () => {
    const first = await stop([PROMPT], options)
    expect(first.decision).toBe("block")
    expect(first.reason).toContain("gh issue create")
    expect(first.reason).toContain(`"${hook}: …"`)
    expect(fitsStopMessage(first.reason)).toBe(true)
  })

  test("reports one filing after a nested creation and a read-only confirmation", async () => {
    const read = connector(
      "fetch_issue",
      { repository_full_name: "mherod/swiz", issue_number: 1073 },
      output,
      "lookup"
    )
    const first = await stop([PROMPT], options)
    const next = await stop([codexBlock(first.reason), request, response, ...read], options)
    expect(next.decision).toBeUndefined()
    expect(next.reason).toBe(`Stop allowed. Reported to swiz: \`${hook}\` (${url})`)
    expect(next.hookExecutions[0].stdoutSnippet).toContain("3 files are uncommitted.")
  })

  test("recognizes a direct normalized create and a rendered literal call", async () => {
    const code = `text(await tools.${tool}({
      repository_full_name: 'mherod/swiz',
      title: ${JSON.stringify(title)},
      body: \`First line
Second line\`
    }))`
    const direct = call(tool, input, { structuredContent: output })
    const nested = codexCall(
      "custom_tool_call",
      { name: "functions.exec", input: code },
      line({ structuredContent: output })
    )
    const fallback = [
      request.replace("result.structuredContent", "result.structuredContent ?? result.content"),
      response,
    ]
    for (const transcript of [direct, nested, fallback]) {
      const result = await stop(transcript, options)
      expect(result.decision).toBeUndefined()
      expect(result.reason).toContain(url)
    }
  })

  const otherTitle = "stop-git-status: another finding"
  const longer = `${hook}-extra: wrong`
  const elsewhere = "https://github.com/other/swiz/issues/1073"
  const cases: Array<[string, string[]]> = [
    ["a pasted URL", [line({ type: "user", message: { content: url } })]],
    ["a missing result", [request]],
    ["a different call ID", [request, response.replace('"creation"', '"lookup"')]],
    ["a stale result", [response, request]],
    ["a lookup", [request.replace("create_issue", "fetch_issue"), response]],
    ["a conditional call", [request.replace("= await", "= false && await"), response]],
    [
      "a quoted call",
      codexCall(
        "custom_tool_call",
        { name: "exec", input: `text('tools.${tool}({})')` },
        line(output)
      ),
    ],
    [
      "an interpolated repository",
      [request.replace('\\"mherod/swiz\\"', "`mherod/${repo}`"), response],
    ],
    [
      "unrelated output",
      [request.replace("result.structuredContent", "other.structuredContent"), response],
    ],
    [
      "an ambiguous second call",
      [request.replace("const result", "await tools.other({}); const result"), response],
    ],
    ["a failed create", createIssue({}, { isError: true, structuredContent: output })],
    ["a URL without the created issue", createIssue({}, { url })],
    ["another repository", createIssue({ repository_full_name: "other/swiz" })],
    ["conflicting repositories", createIssue({ owner: "other", repo: "swiz" })],
    [
      "a conflicting repository URL",
      createIssue({ repository_url: "https://api.github.com/repos/other/swiz" }),
    ],
    ["no created issue", createIssue({}, { ...output, issue: null })],
    [
      "a contradictory URL beside the HTML link",
      createIssue({}, { ...output, issue: { ...issue, html_url: url, url: elsewhere } }),
    ],
    [
      "a returned foreign issue",
      createIssue({}, { ...output, issue: { ...issue, url: elsewhere } }),
    ],
    ["another display URL", createIssue({}, { ...output, display_url: elsewhere })],
    ["another issue number", createIssue({}, { ...output, issue: { ...issue, issue_number: 99 } })],
    ["a comment URL", createIssue({}, { title, url: `${url}#issuecomment-1` })],
    [
      "another hook in the result",
      createIssue({}, { ...output, issue: { ...issue, title: otherTitle } }),
    ],
    ["another hook in the request", createIssue({ title: otherTitle })],
    ["a closed issue", createIssue({}, { ...output, issue: { ...issue, state: "closed" } })],
    [
      "a hook mentioned only in the body",
      createIssue({ title: otherTitle, body: title }, { title: otherTitle, url }),
    ],
    ["a longer hook", createIssue({ title: longer }, { title: longer, url })],
    [
      "an unrelated connector",
      call("mcp__other__create_issue", { owner: "mherod", repo: "swiz", title }, output),
    ],
    [
      "a legacy result naming another hook",
      call(
        "mcp__github__issue_write",
        { method: "create", owner: "mherod", repo: "swiz", title },
        { url, title: otherTitle }
      ),
    ],
  ]
  test.each(cases)("requires matching proof for %s", async (_case, transcript) => {
    const result = await stop(transcript, options)
    expect(result.decision).toBe("block")
    expect(result.reason).toStartWith(BLOCK.reason)
  })
})

describe("verified reproduction on an existing issue (#1072)", () => {
  const hook = "stop-ship-checklist"
  const url = "https://github.com/mherod/swiz/issues/1069"
  const id = 8199910702
  const link = `${url}#issuecomment-${id}`
  const body = "Reproduced on this run. The job never started."
  const issue = {
    url,
    issue_number: 1069,
    state: "open",
    title: `${hook}: repeated --log-failed instruction when a job never started`,
  }
  const options = {
    hooks: { [hook]: { decision: "block", reason: "CI failed.\nInspect the job." } },
    agentId: "codex",
    payload: { session_id: "this-session" },
  }
  const target = { repository_full_name: "mherod/swiz", issue_number: 1069 }
  const lookup = (overrides = {}, key = "view") =>
    connector("fetch_issue", target, { issue: { ...issue, ...overrides }, url }, key)
  const post = (overrides = {}, result = { id }) =>
    connector(
      "add_comment_to_issue",
      {
        repo_full_name: "mherod/swiz",
        pr_number: 1069,
        comment: body,
        ...overrides,
      },
      result,
      "write"
    )
  const readback = (overrides = {}) =>
    connector(
      "fetch_issue_comments",
      { repo_full_name: "mherod/swiz", issue_number: 1069 },
      { comments: [{ id, url: link, body, ...overrides }], url },
      "read"
    )
  const verified = [...lookup(), ...post(), ...readback()]

  test("links the verified comment and keeps the underlying failure visible", async () => {
    const response = await stop(verified, options)
    expect(response.decision).toBeUndefined()
    expect(response.reason).toContain(link)
    expect(response.reason).toContain("CI failed.")
    expect(response.reason).not.toContain("issue titled")
    expect(response.hookExecutions[0].stdoutSnippet).toContain("Inspect the job.")
    expect(fitsStopMessage(response.reason)).toBe(true)
  })

  test("accepts a completed CLI post or a direct connector receipt for the same issue", async () => {
    const read = bash(
      "gh issue view 1069 -R mherod/swiz --json title,state,url,number",
      line({ title: issue.title, state: "OPEN", url, number: 1069 }),
      false,
      "view"
    )
    const direct = call(
      "mcp__github__add_issue_comment",
      { owner: "mherod", repo: "swiz", issue_number: 1069, body },
      [{ type: "text", text: line({ id, html_url: link }) }]
    )
    const cli = bash(`gh issue comment 1069 --repo mherod/swiz --body "${body}"`, link)
    for (const entries of [
      [...read, ...cli],
      [...direct, ...read],
    ]) {
      const response = await stop(entries, { ...options, agentId: "claude" })
      expect(response.decision).toBeUndefined()
      expect(response.reason).toContain(link)
    }
  })

  test("only the matching hook can use the comment", async () => {
    const response = await stop(verified, {
      ...options,
      hooks: { ...options.hooks, [HOOK]: BLOCK },
    })
    expect(response.decision).toBe("block")
    expect(response.reason).toStartWith(BLOCK.reason)
    expect(response.hookExecutions.map((e: { status: string }) => e.status).sort()).toEqual([
      "allow-with-reason",
      "block",
    ])
  })

  const failed = call("mcp__github__add_issue_comment", { ...target, body }, link, true)
  const cases: Array<[string, string[]]> = [
    ["lookup alone", [...lookup(), ...readback()]],
    ["pasted link", [...lookup(), line({ type: "assistant", message: { content: link } })]],
    ["failed post", [...lookup(), ...failed, ...readback()]],
    ["older readback", [...lookup(), ...readback(), ...post()]],
    ["write without readback", [...lookup(), ...post()]],
    ["different issue", [...lookup(), ...post({ pr_number: 1070 }), ...readback()]],
    [
      "conflicting issue numbers",
      [...lookup(), ...post({ issue_number: 1069, pr_number: 1070 }), ...readback()],
    ],
    [
      "conflicting repositories",
      [
        ...lookup(),
        ...post({ repository_full_name: "mherod/swiz", repo_full_name: "other/repo" }),
        ...readback(),
      ],
    ],
    [
      "different repository",
      [...lookup(), ...post({ repo_full_name: "other/swiz" }), ...readback()],
    ],
    ["different comment", [...lookup(), ...post({}, { id: id + 1 }), ...readback()]],
    ["different body", [...lookup(), ...post(), ...readback({ body: "Older comment" })]],
    [
      "conflicting posted body",
      [
        ...lookup(),
        ...call(
          "mcp__github__add_issue_comment",
          { ...target, body },
          { id, url: link, body: "Old" }
        ),
      ],
    ],
    ["different URL", [...lookup(), ...post(), ...readback({ url: `${url}#issuecomment-3` })]],
    ["missing issue", [...post(), ...readback()]],
    ["closed issue", [...lookup({ state: "closed" }), ...post(), ...readback()]],
    ["closed after posting", [...verified, ...lookup({ state: "closed" }, "after")]],
    ["changed title", [...verified, ...lookup({ title: "Different report" }, "after")]],
    ["different snapshot", [...lookup({ issue_number: 900 }), ...post(), ...readback()]],
    ["readback before write result", [...lookup(), post()[0]!, ...readback(), post()[1]!]],
    [
      "foreign tool entry",
      [
        ...lookup(),
        ...post().map((s) => line({ ...JSON.parse(s), session_id: "elsewhere" })),
        ...readback(),
      ],
    ],
    [
      "another response ID",
      [...lookup(), post()[0]!, post()[1]!.replace('"write"', '"unrelated"'), ...readback()],
    ],
    [
      "a failed nested response",
      [
        ...lookup(),
        ...connector(
          "add_comment_to_issue",
          { ...target, comment: body },
          { isError: true, id, url: link },
          "write"
        ),
        ...readback(),
      ],
    ],
    ["another hook", [...lookup({ title: `${HOOK}: failure` }), ...post(), ...readback()]],
    ["longer hook", [...lookup({ title: `${hook}-extra: failure` }), ...post(), ...readback()]],
    ["another session", [line({ type: "session_meta", payload: { id: "foreign" } }), ...verified]],
    ["a result before the call", [...lookup(), ...post().reverse(), ...readback()]],
  ]
  test.each(cases)("rejects %s", async (_name, lines) => {
    const response = await stop(lines, options)
    expect(response.decision).toBe("block")
    expect(response.reason).toContain("CI failed.")
  })
})

describe("what does not lift a Stop block", () => {
  const elsewhere = "https://github.com/someone/else/issues/9"
  const cases: Array<[string, string[]]> = [
    ["a failed filing", bash(FILE_ISSUE, `error, see ${URL}`, true)],
    ["a filing with no result yet", bash(FILE_ISSUE).slice(0, 1)],
    ["a filing that printed no issue", bash(FILE_ISSUE, "Opening the browser")],
    ["another repository", bash(FILE_ISSUE.replace("mherod/swiz", "someone/else"), elsewhere)],
    [
      "another repository beside a swiz lookup",
      bash(`gh issue view 1234; ${FILE_ISSUE.replace("mherod/swiz", "someone/else")}`),
    ],
    ["an inferred repository that was not swiz", bash("gh issue create --title x", elsewhere)],
    ["an issue that names no hook", bash(FILE_ISSUE.replace(HOOK, "Stop is wrong"))],
    ["an issue about another hook", bash(FILE_ISSUE.replace(HOOK, "stop-quality-checks"))],
    ["a longer hook name", bash(FILE_ISSUE.replace(HOOK, `${HOOK}-extra`))],
    ["a search for the hook", bash(`gh issue list --repo mherod/swiz --search "${HOOK}"`)],
    ["a comment", bash(`gh issue comment 1234 --repo mherod/swiz --body "${HOOK}"`)],
    ["a printed example", bash(`echo '${FILE_ISSUE}'; echo ${URL}`)],
    ["a pasted message", [line({ type: "user", message: { content: `${FILE_ISSUE} ${URL}` } })]],
  ]
  test.each(cases)("%s", async (_name, transcript) => {
    const response = await stop(transcript)
    expect(response.decision).toBe("block")
    expect(response.reason).toStartWith(BLOCK.reason)
  })

  test("findings from other hooks still block, and only the reported hook is waived", async () => {
    const other = { decision: "block", reason: "Quality checks failed.\nFix the failing check." }
    const response = await stop(bash(FILE_ISSUE), {
      hooks: { [HOOK]: BLOCK, "stop-quality-checks": other },
    })
    expect(response.decision).toBe("block")
    expect(response.reason).toStartWith(other.reason)
    expect(response.reason).toContain('"stop-quality-checks: …"')
    const statuses = response.hookExecutions.map(
      ({ file, status }: { file: string; status: string }) => [file.replace(/\.ts$/, ""), status]
    )
    expect(Object.fromEntries(statuses)).toEqual({
      [HOOK]: "allow-with-reason",
      "stop-quality-checks": "block",
    })
  })

  test.each(["stop-secret-scanner", "stop-workflow-permissions", "my-plugin-hook"])(
    "%s cannot be reported away and does not offer it",
    async (hook) => {
      const response = await stop(bash(FILE_ISSUE.replace(HOOK, hook)), {
        hooks: { [hook]: BLOCK },
      })
      expect(response.decision).toBe("block")
      expect(response.reason).not.toContain("mherod/swiz")
    }
  )

  test("nothing is offered where a filing could never be seen", async () => {
    const responses = [
      await stop(null),
      await stop([PROMPT], { payload: { transcript_path: undefined } }),
    ]
    for (const response of responses) {
      expect(response.decision).toBe("block")
      expect(response.reason).toBe(BLOCK.reason)
    }

    const path = join(await create(), "transcript.jsonl")
    await Bun.write(path, bash(FILE_ISSUE).join("\n"))
    const read = (agent: string | null) => readStopReports({ transcript_path: path }, agent, [HOOK])
    expect(await read("gemini")).toBeUndefined()
    expect(await read(null)).toEqual(new Map([[HOOK, URL]]))
  })
})

describe("a block that needs a person", () => {
  const instruction = `A human must ${"review ".repeat(16)}it.`
  const hooks = {
    "stop-pr-changes-requested": {
      decision: "block",
      resolution: "human-required",
      reason: `PR #9 needs review.\n${instruction}`,
    },
  }

  test("keeps its instruction beside the offer, and can be reported", async () => {
    const blocked = await stop([PROMPT], { hooks })
    expect(blocked.resolution).toBe("human-required")
    expect(blocked.reason).toStartWith(`PR #9 needs review.\n${instruction} Cannot resolve it?`)
    const report = bash(FILE_ISSUE.replace(HOOK, "stop-pr-changes-requested"))
    const allowed = await stop(report, { hooks })
    expect(allowed.decision).toBeUndefined()
    expect(allowed.resolution).toBeUndefined()
  })
})

describe("the task check outside a repository", () => {
  async function stopOutsideRepository(transcript: string[]) {
    const [home, cwd] = await Promise.all([create(), create()])
    const session = "stop-report-session"
    await writeTask(home, session, { id: "1", subject: "Ship the fix", status: "in_progress" })
    // The check is off when auto-continue is, so do not inherit the developer's own setting.
    await Bun.write(join(cwd, ".swiz/config.json"), JSON.stringify({ autoContinue: true }))
    const path = join(home, "transcript.jsonl")
    await Bun.write(path, transcript.join("\n"))
    const { response } = await executeDispatch({
      canonicalEvent: "stop",
      hookEventName: "Stop",
      settingsHomeOverride: home,
      payloadStr: JSON.stringify({
        cwd,
        session_id: session,
        transcript_path: path,
        _agent: "claude",
      }),
    })
    return response
  }

  test("offers and accepts a report in the same way", async () => {
    const hook = "stop-incomplete-tasks"
    const blocked = await stopOutsideRepository([PROMPT])
    expect(blocked.decision).toBe("block")
    expect(blocked.reason).toContain("Ship the fix")
    expect(blocked.reason).toContain(`"${hook}: …"`)
    expect(blocked.reason).not.toContain("Blocked again.")
    const again = await stopOutsideRepository([PROMPT, claudeBlock(blocked.reason)])
    expect(again.reason).toContain("Blocked again. If you cannot resolve this, you must file")
    const allowed = await stopOutsideRepository(bash(FILE_ISSUE.replace(HOOK, hook)))
    expect(allowed.decision).toBeUndefined()
    expect(allowed.reason).toContain(URL)
  })
})

describe("fitting the offer into a Stop message", () => {
  const offered = async (reason: string) =>
    (await stop([PROMPT], { hooks: { [HOOK]: { decision: "block", reason } } })).reason as string

  test("shortens a long cause but never the instruction", async () => {
    const action = "Commit only the changes confirmed as yours."
    const reason = await offered(`${"cause ".repeat(45)}\n${action}`)
    expect(reason).toContain(`…\n${action} Cannot resolve it?`)
    expect(fitsStopMessage(reason)).toBe(true)
  })

  test("gives way when the finding needs the room", async () => {
    const action = `Run ${"a-long-command ".repeat(10)}now.`
    const report = `${"cause ".repeat(20)}\n${action}`
    expect(await offered(report)).toBe(renderStopFinding(HOOK, report))
    const single = "word ".repeat(55).trim()
    expect(await offered(single)).toBe(single)
  })
})
