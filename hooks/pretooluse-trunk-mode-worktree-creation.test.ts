import { describe, expect, test } from "bun:test"
import { groupMatches } from "../src/dispatch/engine.ts"
import { withGitClient } from "../src/git/client.ts"
import { MockGitClient } from "../src/git/mock-client.ts"
import { buildManifestForAgent, hookIdentifier } from "../src/manifest.ts"
import type { ProjectSwizSettings } from "../src/settings.ts"
import { evaluatePretooluseTrunkModeWorktreeCreation } from "./pretooluse-trunk-mode-worktree-creation.ts"

interface HookResult {
  systemMessage?: string
  hookSpecificOutput?: {
    permissionDecision?: string
    permissionDecisionReason?: string
  }
}

const CWD = "/test/trunk-mode-worktree-creation"
const REFS = [
  "main",
  "codex/existing-pr",
  "HEAD",
  "origin/existing-pr",
  "refs/remotes/origin/existing-pr",
]

function mockGit(refs = REFS, repo = CWD): MockGitClient {
  return new MockGitClient((args, options) => {
    expect(options.cwd).toBe(CWD)
    const index = args.indexOf("rev-parse")
    expect(index).toBeGreaterThanOrEqual(0)
    const query = args.slice(index + 1)
    if (query[0] === "--show-toplevel") return repo
    expect(query.slice(0, 2)).toEqual(["--verify", "--end-of-options"])
    return refs.some((ref) => query[2] === `${ref}^{commit}`) ? "abc123" : { exitCode: 1 }
  })
}

async function runHook(
  command: string,
  options: {
    project?: ProjectSwizSettings | null
    toolName?: string
    trunkMode?: boolean
    client?: MockGitClient
    settingsCwds?: string[]
    trunkRepos?: string[]
    defaultBranch?: string
  } = {}
): Promise<HookResult> {
  const cwd = CWD
  return await withGitClient(options.client ?? mockGit(), () =>
    evaluatePretooluseTrunkModeWorktreeCreation(
      {
        cwd,
        tool_name: options.toolName ?? "Bash",
        tool_input: { command },
      },
      {
        runtime: {
          readProjectSettings: (target) => {
            options.settingsCwds?.push(target)
            if (options.project !== undefined) return Promise.resolve(options.project)
            // The trunk-specific cases exercise the additional checks after explicit opt-in.
            return Promise.resolve({
              allowWorktrees: true,
              defaultBranch: options.defaultBranch ?? "main",
              trunkMode: options.trunkRepos
                ? options.trunkRepos.includes(target)
                : (options.trunkMode ?? true),
            })
          },
        },
      }
    )
  )
}

describe("pretooluse-trunk-mode-worktree-creation", () => {
  test("dispatches each shell and native creation tool to the correct pre-tool hook", () => {
    for (const tasksEnabled of [false, true]) {
      const groups = buildManifestForAgent({ tasksEnabled })
      const hooksFor = (tool: string) =>
        groups
          .filter((group) => group.event === "preToolUse" && groupMatches(group, tool, undefined))
          .flatMap((group) => group.hooks.map(hookIdentifier))
      for (const tool of [
        "Bash",
        "Shell",
        "run_shell_command",
        "exec_command",
        "functions.exec_command",
        "exec",
        "functions.exec",
      ]) {
        expect(hooksFor(tool)).toContain("pretooluse-trunk-mode-worktree-creation.ts")
      }
      for (const tool of ["EnterWorktree", "Agent", ...(tasksEnabled ? ["Task"] : [])]) {
        expect(hooksFor(tool)).toContain("pretooluse-trunk-mode-worktree.ts")
      }
    }
  })

  for (const project of [null, {}, { trunkMode: true }, { allowWorktrees: false }]) {
    test(`denies all new worktrees without opt-in (${JSON.stringify(project)})`, async () => {
      const client = mockGit()
      for (const command of [
        "git worktree add ../feature",
        "git worktree ad\\\nd ../feature",
        "git worktree add -b new ../feature",
        "git worktree add ../review codex/existing-pr",
        "git worktree add --detach ../review HEAD",
        "git worktree list && git -C ../other worktree add ../review main 2>&1",
      ]) {
        const result = await runHook(command, { client, project })
        expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
        const reason = result.hookSpecificOutput?.permissionDecisionReason
        expect(reason).toContain("git worktree list")
        expect(reason).toContain("swiz worktree mainline")
        expect(reason).not.toContain("git worktree add")
      }
      expect(client.calls.every(({ args }) => args.includes("--show-toplevel"))).toBe(true)
    })
  }

  test("checks the actual tool working directory and every target before granting opt-in", async () => {
    const targets: string[] = []
    const result = await evaluatePretooluseTrunkModeWorktreeCreation(
      {
        cwd: CWD,
        tool_name: "functions.exec_command",
        tool_input: {
          workdir: "../elsewhere",
          cmd: "git worktree add ../one && git -C /test/other worktree add ../two HEAD",
        },
      },
      {
        runtime: {
          resolveRepository: ({ globalArgs }, cwd) => Promise.resolve(globalArgs[1] ?? cwd),
          readProjectSettings: (target) => {
            targets.push(target)
            return Promise.resolve({ allowWorktrees: target === "/test/elsewhere" })
          },
        },
      }
    )
    expect(targets).toEqual(["/test/elsewhere", "/test/other"])
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })

  test("checks literal Codex exec commands without treating prose as shell", async () => {
    const run = (code: string) =>
      withGitClient(mockGit(), () =>
        evaluatePretooluseTrunkModeWorktreeCreation(
          { cwd: CWD, tool_name: "functions.exec", tool_input: { code } },
          { runtime: { readProjectSettings: () => Promise.resolve(null) } }
        )
      )
    expect(await run('text("git worktree add ../new")')).toEqual({})
    const result = await run('await tools.exec_command({cmd:"git worktree add ../new"})')
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })

  test("does not carry opt-in across nested Codex workdirs", async () => {
    const run = (code: string) =>
      evaluatePretooluseTrunkModeWorktreeCreation(
        { cwd: CWD, tool_name: "exec", tool_input: { input: code } },
        {
          runtime: {
            resolveRepository: (_, cwd) => Promise.resolve(cwd),
            readProjectSettings: (cwd) => Promise.resolve({ allowWorktrees: cwd === CWD }),
          },
        }
      )
    const allowed = 'tools.exec_command({cmd:"git worktree add ../one"})'
    expect(await run(allowed)).toEqual({})
    for (const workdir of ['"../other"', "someDirectory"]) {
      const code = `${allowed}; tools.exec_command({workdir:${workdir},cmd:"git worktree add ../two"})`
      expect(await run(code)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    }
  })

  test("allows a verified existing PR branch without changing the primary checkout", async () => {
    const client = mockGit()
    const result = await runHook("git worktree add ../pr-review codex/existing-pr", { client })
    expect(result).toEqual({})
    // No checkout, stash, reset or index writes; other hooks and Git retain their safety checks.
    expect(client.calls.map(({ args }) => args[0])).toEqual(["rev-parse", "rev-parse"])
  })
  for (const command of [
    "git worktree add ../feature",
    "git worktree add -b feat/worktree ../feature",
    "git worktree add ../feature missing",
    "git worktree add --detach ../review refs/remotes/origin/missing",
    "git worktree add -B codex/existing-pr ../review main",
    "git worktree add -Bcodex/existing-pr ../review main",
    "git worktree add -qbfeat/new ../review main",
    "git worktree add --orphan ../review",
    "git worktree add --track ../review origin/existing-pr",
    "git worktree add --guess-remote ../review",
    "git worktree add --force ../review codex/existing-pr",
    "git worktree add -df ../review HEAD",
    "git worktree add ../review codex/existing-pr; git worktree add -b new ../new main",
    'git worktree add --reason="main" ../missing',
    // #973 controls: a redirection never rescues a new-branch, orphan or forced form.
    "git worktree add -b feat/new ../review main 2>&1 | tail -2",
    "git worktree add --orphan ../review 2>/dev/null",
    "git worktree add --force ../review codex/existing-pr > out.log",
  ]) {
    test(`blocks worktree creation with ${command}`, async () => {
      const result = await runHook(command)

      expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
      const reason = result.hookSpecificOutput?.permissionDecisionReason ?? ""
      expect(reason).toContain("Trunk mode")
      expect(reason).toContain("no git worktree was created")
      expect(reason).toContain("git switch <existing-branch>")
      expect(reason).toContain("git worktree add <path> <existing-branch>")
      expect(reason).toContain("git fetch origin <existing-PR-branch>:<existing-PR-branch>")
      expect(reason).not.toContain("worktree add --detach")
      expect(reason).toContain("commit on `main`")
      expect(reason).toContain("git push origin main")
      expect(reason).toContain("Do not create a feature branch or a new PR")
      expect(reason).toContain("Preserve unrelated or peer work before switching")
      expect(reason).toContain("For an existing PR, update its branch and PR")
      expect(reason).toContain("Worktrees must stay on a branch")
      expect(result.systemMessage).toContain(
        "implement, verify, commit and push new work directly on main"
      )
      expect(result.systemMessage).toContain(
        "Existing branches/worktrees are for recovery or existing PR work"
      )
    })
  }

  for (const command of [
    'git --no-pager worktree add "../PR review" codex/existing-pr',
    "git worktree add --detach ../review refs/remotes/origin/existing-pr",
    "git worktree add ../review origin/existing-pr",
    "git worktree add -d ../review HEAD",
    "git worktree add --lock --reason 'PR; review && verification' ../review codex/existing-pr",
    "git worktree add --no-checkout -- ../review codex/existing-pr",
    "git status && git worktree add ../review codex/existing-pr",
    "command git worktree add ../review codex/existing-pr",
    // #973: redirections are not positionals.
    "git worktree add --detach ../review refs/remotes/origin/existing-pr 2>&1 | tail -2",
    "git worktree add ../review codex/existing-pr 2>/dev/null",
    "git worktree add ../review codex/existing-pr > /tmp/out.log 2>&1",
    "git worktree add ../review codex/existing-pr &>> log",
  ]) {
    test(`allows verified existing refs: ${command}`, async () => {
      expect(await runHook(command)).toEqual({})
    })
  }

  test("uses Git's target repository for policy and ref verification", async () => {
    const settingsCwds: string[] = []
    const target = "/test/repo with spaces"
    const client = mockGit(REFS, target)
    const command =
      'git -C "/test" -C "repo with spaces" -C "" -c advice.detachedHead=false worktree add "../PR review" codex/existing-pr'
    expect(await runHook(command, { client, settingsCwds, trunkRepos: [target] })).toEqual({})
    expect(settingsCwds).toEqual([target])
    const globals = [
      "-C",
      "/test",
      "-C",
      "repo with spaces",
      "-C",
      "",
      "-c",
      "advice.detachedHead=false",
    ]
    expect(client.calls.map(({ args }) => args)).toEqual([
      [...globals, "rev-parse", "--show-toplevel"],
      [...globals, "rev-parse", "--verify", "--end-of-options", "codex/existing-pr^{commit}"],
    ])
  })

  test("checks every repository in a chain independently", async () => {
    const settingsCwds: string[] = []
    const client = new MockGitClient((args) =>
      args.includes("--show-toplevel") ? args[1]! : { exitCode: 1 }
    )
    const result = await runHook(
      'git -C /test/free worktree add ../new; git -C "/test/trunk" worktree add ../new',
      {
        client,
        settingsCwds,
        trunkRepos: ["/test/trunk"],
      }
    )
    expect([...new Set(settingsCwds)]).toEqual(["/test/free", "/test/trunk"])
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
  })

  test("uses target repo policy even when source repo enables trunk mode", async () => {
    expect(
      await runHook("git -C /test/free worktree add -b new ../new", {
        client: mockGit([], "/test/free"),
        trunkRepos: [CWD],
      })
    ).toEqual({})
  })

  test("names the target repository's configured default branch in both output channels", async () => {
    const result = await runHook("git -C ../other worktree add -b feature ../review", {
      client: mockGit([], "/test/other"),
      defaultBranch: "trunk",
    })
    expect(result.systemMessage).toContain("directly on trunk")
    const reason = result.hookSpecificOutput?.permissionDecisionReason ?? ""
    expect(reason).toContain("git push origin trunk")
    expect(reason).not.toContain("git push origin main")
    expect(reason).toContain("preserve any git -C options")
  })

  test("denies refs missing from the target repo without attempting mutations", async () => {
    const client = mockGit([], "/test/other")
    const result = await runHook("git -C ../other worktree add ../review codex/existing-pr", {
      client,
    })
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(client.calls).toHaveLength(2)
  })

  for (const command of [
    "git worktree list",
    "env LC_ALL=C git worktree list",
    "env git log -- worktree remove",
    "git -C ../other worktree list --porcelain -z",
    "git -C ../other status && git log --oneline main..HEAD",
    "git -C ../primary merge --ff-only topic",
    "git -C ../primary cherry-pick abc123",
    "git worktree move ../old ../new",
    "git worktree repair",
    "echo 'git worktree add ../example'",
    "cat <<'EXAMPLE'\ngit worktree add ../example\nEXAMPLE",
    "git worktree remove --help",
    "git worktree remove -h",
    "echo 'git worktree remove ../old-feature'",
    "echo '/usr/bin/git worktree remove -f ../old-feature'",
    "cat <<'EXAMPLE'\ngit worktree remove -f ../old-feature\nEXAMPLE",
    'swiz worktree remove "../linked checkout" --apply',
    "git worktree prune",
    "git worktree lock ../review",
    "git worktree unlock ../review",
    "git status",
  ]) {
    test(`allows non-creation command ${command}`, async () => {
      const client = mockGit()
      expect(await runHook(command, { project: null, client })).toEqual({})
      expect(client.calls).toHaveLength(0)
    })
  }

  test("allows opted-in worktree creation when trunk mode is disabled", async () => {
    expect(await runHook("git worktree add ../feature", { trunkMode: false })).toEqual({})
  })

  test.each([
    "git worktree remove -f ../old",
    "git worktree remove --force -- ../old",
    "command git worktree remove ../old -ff",
    "git worktree list && git -C ../other worktree remove --for ../old",
    "git worktree remove ../one ../two",
    'git worktree remove "$checkout"',
    "git worktree remove ../*",
    "git worktree remove",
  ])("denies unverifiable or forced removal without executing Git: %s", async (command) => {
    const client = mockGit()
    const result = await runHook(command, { client, trunkMode: false })
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain("swiz worktree remove")
    expect(client.calls).toHaveLength(0)
  })

  test.each([
    '/usr/bin/git -C "../repo" worktree remove ../old',
    "GIT_DIR=other/.git git worktree remove -f ../old",
    "env LC_ALL=C git worktree remove ../old",
    'sh -c "git worktree remove ../old"',
    "env git worktree add ../new",
  ])("rejects wrapped worktree changes inside Codex commands: %s", async (cmd) => {
    const client = mockGit()
    const result = await withGitClient(client, () =>
      evaluatePretooluseTrunkModeWorktreeCreation({
        cwd: CWD,
        tool_name: "functions.exec",
        tool_input: { code: `tools.exec_command(${JSON.stringify({ cmd })})` },
      })
    )
    expect(result).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("Invoke git directly"),
      },
    })
    expect(client.calls).toHaveLength(0)
  })

  test("fails closed on unknown directories or a failed Git probe", async () => {
    const client = new MockGitClient(() => ({ exitCode: 128 }))
    const result = await withGitClient(client, () =>
      evaluatePretooluseTrunkModeWorktreeCreation({
        cwd: process.cwd(),
        tool_name: "Shell",
        tool_input: { command: "git worktree remove ../unknown" },
      })
    )
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    expect(client.calls.map(({ args }) => args.slice(2))).toEqual([
      ["worktree", "list", "--porcelain", "-z"],
    ])
    const dynamic = await evaluatePretooluseTrunkModeWorktreeCreation({
      cwd: CWD,
      tool_name: "functions.exec",
      tool_input: {
        code: 'tools.exec_command({cmd:"git worktree remove ../other",workdir:where})',
      },
    })
    expect(dynamic).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })

  test("denies a stalled inspection before dispatch can drop the result", async () => {
    const client = new MockGitClient()
    client.run = () => new Promise(() => {})
    const result = await withGitClient(client, () =>
      evaluatePretooluseTrunkModeWorktreeCreation({
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "git worktree remove ../other" },
      })
    )
    expect(result).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("timed out"),
      },
    })
  }, 10_000)

  test("ignores non-shell tools", async () => {
    expect(await runHook("git worktree add ../feature", { toolName: "Read" })).toEqual({})
  })

  test("cannot infer opt-in when Git cannot resolve the target", async () => {
    const client = new MockGitClient(() => ({ exitCode: 128 }))
    const result = await runHook("git -C ../unknown worktree add ../feature", { client })
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
  })
})
