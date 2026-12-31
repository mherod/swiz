import { expect, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"
import { type DispatchRequest, executeDispatch } from "./execute.ts"

const tmp = useTempDir("swiz-issue-scope-")
const fetchIssue = "mcp__codex_apps__github__fetch_issue"
const bare = "&#x20;[$work-on-issue](/home/example/.agents/skills/work-on-issue/SKILL.md) 42\n"
const foreign = { issue_number: 42, repository_full_name: "elsewhere/widget" }

function user(text: string) {
  return {
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  }
}

async function fixture(messages: object[] = [user(bare)]) {
  const cwd = await tmp.create()
  const home = await tmp.create()
  const path = join(cwd, "session.jsonl")
  await Bun.write(path, messages.map((message) => JSON.stringify(message)).join("\n"))
  let loads = 0
  async function dispatch(
    tool = fetchIssue,
    input: Record<string, unknown> = foreign,
    options: Partial<DispatchRequest> = {}
  ) {
    const result = await executeDispatch({
      canonicalEvent: "preToolUse",
      hookEventName: "PreToolUse",
      settingsHomeOverride: home,
      payloadStr: JSON.stringify({
        cwd,
        session_id: "scope-test",
        transcript_path: path,
        _agent: "codex",
        tool_name: tool,
        tool_input: input,
        _repositoryCapability: { repoSlug: foreign.repository_full_name },
      }),
      repositoryCapabilityProvider: async () => ({
        canonicalRoot: cwd,
        repoKey: cwd,
        isRepo: true,
        repoSlug: "local/site",
        hasGhCli: false,
        resolvedAt: Date.now(),
      }),
      replayPendingMutations: async () => {},
      manifestProvider: async () => {
        loads++
        return []
      },
      ...options,
    })
    return result.response.hookSpecificOutput
  }
  return { dispatch, loads: () => loads, home }
}

test.each([true, false])(
  "checks the repo before MCP shortcuts or GitHub probes (daemon %s)",
  async (daemonContext) => {
    const { dispatch, loads } = await fixture([
      user("Earlier work in elsewhere/widget#42"),
      user(bare),
      {
        type: "response_item",
        payload: { type: "function_call_output", output: "404 elsewhere/widget#42" },
      },
      { type: "assistant", message: { content: "I'll try elsewhere/widget#42" } },
      {
        type: "user",
        message: { content: [{ type: "tool_result", content: "elsewhere/widget#42" }] },
      },
    ])
    const denial = await dispatch(fetchIssue, foreign, { daemonContext })
    expect(denial?.permissionDecision).toBe("deny")
    expect(denial.permissionDecisionReason).toContain("local/site#42")
    expect(denial.permissionDecisionReason).toContain("owner/repo#42")
    expect(loads()).toBe(0)
    for (const name of ["mcp__swiz__TaskCreate", "mcp__swiz__TaskUpdate"]) {
      expect((await dispatch(name, foreign))?.permissionDecision).toBeUndefined()
    }
  }
)

test("the same rule applies when other MCP hooks are enabled", async () => {
  const { dispatch, loads, home } = await fixture()
  await Bun.write(join(home, ".swiz", "settings.json"), JSON.stringify({ ignoreMcpTools: false }))
  expect((await dispatch())?.permissionDecision).toBe("deny")
  expect(loads()).toBe(0)
  await dispatch(fetchIssue, { ...foreign, repository_full_name: "LOCAL/SITE" })
  expect(loads()).toBe(1)
})

function reply(answer: string) {
  const response = [
    { question: "Did you mean https://github.com/elsewhere/widget/issues/42?", answer },
  ]
  return user(
    `<send_user_message_question_reply>\n${JSON.stringify(response)}\n</send_user_message_question_reply>`
  )
}

test("a proposed repository in the assistant's question cannot grant access", async () => {
  const { dispatch } = await fixture([user(bare), reply("Try again")])
  expect((await dispatch())?.permissionDecision).toBe("deny")
})

test.each([
  "Use elsewhere/widget",
  "elsewhere/widget#42",
  "https://github.com/elsewhere/widget/issues/42",
])("a later user answer can explicitly name %s", async (answer) => {
  const { dispatch } = await fixture([user(bare), reply(answer)])
  expect((await dispatch())?.permissionDecision).toBeUndefined()
  expect(
    (await dispatch(fetchIssue, { ...foreign, repository_full_name: "third/widget" }))
      ?.permissionDecision
  ).toBe("deny")
})

test("an explicit GitHub issue URL also authorizes the matching CLI target", async () => {
  const { dispatch, loads } = await fixture([
    user("Review https://github.com/elsewhere/widget/issues/42"),
  ])
  expect(
    (await dispatch("Bash", { command: "gh issue view 42 --repo elsewhere/widget" }))
      ?.permissionDecision
  ).toBeUndefined()
  expect(loads()).toBe(1)
  expect(
    (await dispatch("Bash", { command: "gh issue view 42 --repo third/widget" }))
      ?.permissionDecision
  ).toBe("deny")
})

test("a reference to a different issue in a reply cannot redirect the original lookup", async () => {
  const { dispatch } = await fixture([user(bare), reply("Also see elsewhere/widget#100")])
  expect((await dispatch())?.permissionDecision).toBe("deny")
})

test.each(["elsewhere/widget", "Use elsewhere/widget.", "https://github.com/elsewhere/widget"])(
  "a plain reply naming %s only authorizes that repository",
  async (answer) => {
    const { dispatch } = await fixture([user(bare), user(answer)])
    expect((await dispatch())?.permissionDecision).toBeUndefined()
    const other = { ...foreign, repository_full_name: "third/widget" }
    expect((await dispatch(fetchIssue, other))?.permissionDecision).toBe("deny")
  }
)

test("a follow-up keeps the active issue's scope, but a new task does not inherit it", async () => {
  const followup = await fixture([user(bare), user("Continue")])
  expect((await followup.dispatch())?.permissionDecision).toBe("deny")
  const next = await fixture([user(bare), user("Compare the release notes")])
  expect((await next.dispatch())?.permissionDecision).toBeUndefined()
})

test("unrelated MCP tools, the origin and different issue numbers stay available", async () => {
  const { dispatch } = await fixture()
  expect((await dispatch("mcp__example__fetch_issue"))?.permissionDecision).toBeUndefined()
  expect(
    (await dispatch(fetchIssue, { ...foreign, issue_number: 142 }))?.permissionDecision
  ).toBeUndefined()
  expect(
    (await dispatch(fetchIssue, { ...foreign, repository_full_name: "LOCAL/SITE" }))
      ?.permissionDecision
  ).toBeUndefined()
  expect(
    (
      await dispatch(fetchIssue, foreign, {
        canonicalEvent: "postToolUse",
        hookEventName: "PostToolUse",
      })
    )?.permissionDecision
  ).toBeUndefined()
})

test.each([
  ["42", undefined, true],
  ["is:issue #42", "elsewhere/widget", true],
  ["#42 repo:local/site", undefined, false],
  ["is:issue 42", ["local/site", "elsewhere/widget"], true],
  ["42", ["local/site"], false],
  ["performance regression", undefined, false],
] as const)("limits a numbered GitHub search for %s in %j", async (query, repository, blocked) => {
  const { dispatch } = await fixture()
  const output = await dispatch("mcp__codex_apps__github__search_issues", {
    query,
    repository_full_name: repository,
  })
  expect(output?.permissionDecision === "deny").toBe(blocked)
})

test.each([
  "/work-on-issue 42",
  "$work-on-issue 42",
  "Fix issue 42",
  "Look into #42",
  "#42",
  "42",
  "<command-name>/work-on-issue</command-name>\n<command-args>42</command-args>",
  "Check elsewhere/widget#142 and #42",
  "Work on #42 in elsewhere/widget-tools",
  "Fix #42. See https://github.com/elsewhere/widget/issues/142 as background.",
  "First check #42 here, then #43 in elsewhere/widget",
  "## Referenced chats with Codex:\nelsewhere/widget#42\n## My request:\nFix #42",
  "[$work-on-issue](/skills/work-on-issue/SKILL.md) 42 --no-push",
  "Work on #42 in other/project",
])("protects an unqualified number in %s", async (text) => {
  const { dispatch } = await fixture([{ type: "user", message: { content: text } }])
  expect((await dispatch())?.permissionDecision).toBe("deny")
})

test.each([
  "Work on elsewhere/widget#42",
  "/work-on-issue https://github.com/elsewhere/widget/issues/42",
  "Fix issue #42 in Elsewhere/Widget.",
  "In elsewhere/widget, please take #42",
  "/work-on-issue 42 --repo elsewhere/widget",
  "Compare issue #142",
  "Use port 42",
  "42 FPS is too slow",
  "Look up the release in another repository",
])("preserves named repositories and unrelated requests in %s", async (text) => {
  const { dispatch } = await fixture([user(text)])
  expect((await dispatch())?.permissionDecision).toBeUndefined()
})

test.each([
  ["mcp__github__issue_read", { owner: "elsewhere", repo: "widget", issue_number: 42 }],
  [
    "mcp__codex_apps__github_fetch_issue_comments",
    { repo_full_name: "elsewhere/widget", issue_number: 42 },
  ],
  ["mcp__codex_apps__github__update_issue", foreign],
  ["mcp__codex_apps__github__fetch_issue", { issue_number: 42, repository_id: 1234 }],
  ["mcp__codex_apps__github__fetch", { url: "https://github.com/elsewhere/widget/issues/42" }],
  [
    "mcp__codex_apps__github_fetch",
    { url: "https://api.github.com/repos/elsewhere/widget/issues/42/comments" },
  ],
  ["mcp__codex_apps__github__fetch", { url: "https://api.github.com/search/issues?q=42" }],
  [
    "functions.exec",
    { code: 'await tools.exec_command({cmd:"gh issue view 42 -R elsewhere/widget"})' },
  ],
  ["exec_command", { cmd: "gh api repos/elsewhere/widget/issues/42" }],
] as const)("protects %s", async (tool, input) => {
  const { dispatch } = await fixture()
  expect((await dispatch(tool, input))?.permissionDecision).toBe("deny")
})

test.each(["local/site", "elsewhere/widget"])(
  "resolves GitHub repository URLs for %s against the checkout and explicit requests",
  async (slug) => {
    const { dispatch } = await fixture()
    const explicit = await fixture([user("Check elsewhere/widget#42")])
    const url = `https://github.com/${slug}/issues/42`
    const api = `https://api.github.com/repos/${slug}`
    for (const [tool, input] of [
      [fetchIssue, { issue_number: 42, repository_url: url }],
      [fetchIssue, { issue_number: 42, repository_url: api }],
      ["mcp__codex_apps__github__search_issues", { query: "42", repository_url: [api] }],
      ["mcp__codex_apps__github__fetch", { url }],
    ] as const) {
      expect((await dispatch(tool, input))?.permissionDecision === "deny").toBe(
        slug !== "local/site"
      )
      expect((await explicit.dispatch(tool, input))?.permissionDecision).toBeUndefined()
    }
  }
)

test.each([
  "gh issue view 42 --repo elsewhere/widget",
  "gh -Relsewhere/widget issue view 42",
  "GH_REPO=elsewhere/widget swiz gh issue comment 42 --body text",
  "gh issue view https://github.com/elsewhere/widget/issues/42",
  "gh issue view 42; gh issue view 42 -R elsewhere/widget",
  "sh /skills/github-delivery.sh gh --account example api --hostname github.com repos/elsewhere/widget/issues/42/comments",
  "gh api /repos/elsewhere/widget/issues/42?per_page=10",
  "gh api graphql -F owner=elsewhere -F name=widget -F n=42 -f query='query { repository(owner:$owner,name:$name) { issue(number: $n) { title } } }'",
  'gh api graphql -f query=\'query {repository(owner:"elsewhere", name:"widget"){issue(number:42){id}}}\'',
  "gh search issues 42",
  "gh issue list --search '#42' -R elsewhere/widget",
  "gh issue list --search=42 --repo=elsewhere/widget",
  "gh api 'search/issues?q=repo%3Aelsewhere%2Fwidget+42'",
  'REPO=elsewhere/widget; gh issue view 42 --repo="$REPO"',
])("stops %s before the GitHub identity check", async (command) => {
  const { dispatch, loads } = await fixture()
  expect((await dispatch("Bash", { command }))?.permissionDecision).toBe("deny")
  expect(loads()).toBe(0)
})

test.each([
  "gh issue view 42",
  "gh issue view 42 -R LOCAL/SITE",
  "gh issue view 142 -R elsewhere/widget",
  "gh api repos/{owner}/{repo}/issues/42",
  "gh api repos/local/site/issues/42/comments",
  "gh issue list -R elsewhere/widget --limit 42",
  "gh pr view 42 -R elsewhere/widget",
  'echo "gh issue view 42 -R elsewhere/widget"',
  'gh issue comment 12 --body "elsewhere/widget#42"',
  "gh issue comment 12 --repo elsewhere/widget --body 42",
  "gh search issues 42 --repo local/site",
  "gh api graphql -F owner=local -F name=site -F n=42 -f query='query { repository(owner:$owner,name:$name) { issue(number:$n) { title } } }'",
  "gh api graphql -F owner=elsewhere -F name=widget -F n=42 -f query='query { repository(owner:$owner,name:$name) { pullRequest(number:$n) { id } } }'",
])("keeps normal dispatch for %s", async (command) => {
  const { dispatch, loads } = await fixture()
  expect((await dispatch("Bash", { command }))?.permissionDecision).toBeUndefined()
  expect(loads()).toBe(1)
})
