import { describe, expect, test } from "bun:test"
import {
  extractCodexExecCommands,
  extractCodexExecInvocations,
  extractShellReadTargetPaths,
  hasGitNoVerifyFlag,
  hasGitPushForceFlag,
  hasGitStashMutation,
  hasUnsafeGitPushForceFlag,
  isReadOnlyInspectionCommand,
  isShellFileReadSegment,
  quotePosixShellArg,
  splitShellSegments,
  stripQuotedShellStrings,
  tokenizeShellSegment,
  tokenizeShellSegmentWithSpans,
} from "./shell-patterns.ts"
import { useTempDir } from "./test-utils.ts"

const temporary = useTempDir("swiz-shell-argv-")

describe("isReadOnlyInspectionCommand", () => {
  const readOnly = [
    "ls -la",
    "rg 'some pattern' src/",
    'grep -n "a > b" file.ts',
    "cat some-file.txt",
    "head -20 file.ts",
    "sed -n 1,5p file.ts",
    "git status",
    "git branch --show-current",
    "git branch -vv",
    "git -C 'checkout with spaces' branch -a --contains HEAD",
    "git branch --contains=abc1234",
    "git tag --list",
    "git tag --points-at HEAD",
    "git tag --contains abc1234",
    "git symbolic-ref -q --short HEAD",
    "git reflog show HEAD",
    "git branch -a --contains HEAD && git tag --points-at HEAD",
    "git worktree list",
    "git -C /repo worktree list --porcelain -z",
    "swiz worktree",
    "swiz worktree list",
    'swiz worktree mainline "../linked checkout"',
    'swiz worktree remove "../linked checkout"',
    "git -C /repo log --oneline -3",
    "git diff HEAD~1 -- src/",
    "rg foo | head -5",
    "ls 2>&1 >/dev/null",
  ]
  const notReadOnly = [
    "",
    "bun run dev",
    "git push origin main",
    "git worktree add ../linked",
    "git worktree remove ../linked",
    "git worktree list && git worktree prune",
    "git worktree list > trees",
    "swiz worktree mainline ../linked --apply",
    "swiz worktree mainline --apply",
    "swiz worktree remove ../linked --apply",
    "swiz worktree remove --apply",
    "swiz worktree remove ../linked --force",
    "swiz worktree list && git push",
    'git commit -m "wip"',
    "bun test",
    "bun run lint",
    "gh issue edit 1 --add-label ready",
    "curl -X POST http://127.0.0.1:7943/mcp/tool",
    "cat template > src/out.ts",
    "ls | tee listing.txt",
    "rg foo && git push",
    "cat file; bun install",
    'cat "$(rm -rf /)"',
    "cat `whoami`",
    "sed -i s/a/b/ file.ts",
    "sed s/a/b/ file.ts",
    "rg --pre=./script foo",
    "git diff --output=patch.diff",
    "git branch -D feature",
    "git branch topic",
    "git branch -vf topic HEAD",
    "git branch --contains HEAD --delete topic",
    "git branch --list -m trunk",
    "git branch --show-current > current",
    "git branch '>' HEAD",
    "git branch -a --contains HEAD && git tag rescue HEAD",
    "git symbolic-ref HEAD refs/heads/main",
    "git symbolic-ref --delete HEAD",
    "git reflog expire --all",
    "git reflog show HEAD --output=history",
    "git tag -a rescue -m message",
    "git tag --points-at HEAD --force rescue",
    "git tag --list -d rescue",
    "git tag --contains HEAD | tee heads",
    "git tag v1.0.0",
  ]

  for (const command of readOnly) {
    test(`admits ${command}`, () => expect(isReadOnlyInspectionCommand(command)).toBe(true))
  }
  for (const command of notReadOnly) {
    test(`refuses ${command || "an empty command"}`, () =>
      expect(isReadOnlyInspectionCommand(command)).toBe(false))
  }
})

/** Fixed test inputs only: the shell's git function prints argv and never invokes Git. */
async function shellArgv(command: string): Promise<string[]> {
  const cwd = await temporary.create()
  const proc = Bun.spawn(["sh", "-c", `git() { printf '%s\\0' git "$@"; }\n${command}`], {
    cwd,
    env: { ...process.env, HOME: cwd, AI_TEST_NO_BACKEND: "1" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  expect(await proc.exited).toBe(0)
  expect(stderr).toBe("")
  return stdout.split("\0").slice(0, -1)
}

describe("quoted Git arguments (#952)", () => {
  test.each([
    ["push --force", ["push", "--force"], true, false],
    ["commit --no-verify -m message", ["commit", "--no-verify", "-m", "message"], false, true],
  ] as const)("matches shell argv for %s", async (tail, args, force, noVerify) => {
    const command = String.raw`git -C "some\"directory" ${tail}`
    const expected = ["git", "-C", 'some"directory', ...args]
    expect(await shellArgv(command)).toEqual(expected)
    expect(tokenizeShellSegment(command)).toEqual(expected)
    expect(hasGitPushForceFlag(command)).toBe(force)
    expect(hasUnsafeGitPushForceFlag(command)).toBe(force)
    expect(hasGitNoVerifyFlag(command)).toBe(noVerify)
  })

  test.each([
    { source: String.raw`"some\\directory"`, value: String.raw`some\directory` },
    { source: String.raw`"some\\"`, value: "some\\" },
    { source: String.raw`"some\\\"directory"`, value: String.raw`some\"directory` },
    { source: String.raw`"some\q\'directory"`, value: String.raw`some\q\'directory` },
    { source: String.raw`'some\"$directory'`, value: String.raw`some\"$directory` },
    { source: '"🐛 café \\"目录\\"\\\\tail"', value: '🐛 café "目录"\\tail' },
    { source: '"left\\\nright"', value: "leftright" },
    { source: "left\\\nright", value: "leftright" },
    { source: '"left\nright"', value: "left\nright" },
    { source: '""', value: "" },
    { source: "''", value: "" },
    { source: String.raw`pre"some\""post' tail'`, value: 'presome"post tail' },
    { source: '"literal \\$HOME \\`uname\\`"', value: "literal $HOME `uname`" },
    { source: String.raw`some\ directory`, value: "some directory" },
  ])("preserves shell argv and UTF-16 source spans: $source", async ({ source, value }) => {
    const words = ["git", "-C", source, "status"]
    const command = ` \t${words.join(" \t")} \t`
    const expected = ["git", "-C", value, "status"]
    expect(await shellArgv(command)).toEqual(expected)
    expect(tokenizeShellSegment(command)).toEqual(expected)
    let offset = 2
    const spans = words.map((word, index) => {
      const span = { value: expected[index]!, start: offset, end: offset + word.length }
      offset += word.length + 2
      return span
    })
    expect(tokenizeShellSegmentWithSpans(command)).toEqual(spans)
    expect(spans.map(({ start, end }) => command.slice(start, end))).toEqual(words)
  })

  test("preserves substitution text without evaluating it", () => {
    const source = '"$HOME $(printf unsafe) `uname`"'
    expect(tokenizeShellSegment(`git -C ${source} status`)).toEqual([
      "git",
      "-C",
      "$HOME $(printf unsafe) `uname`",
      "status",
    ])
  })

  test("keeps escaped quoted separators inside their segment", () => {
    const command = String.raw`git -C "some\";&&|directory" push --force`
    expect(splitShellSegments(`${command} && git status`)).toEqual([command, "git status"])
    expect(hasUnsafeGitPushForceFlag(`${command} && git status`)).toBe(true)
  })

  test.each([
    String.raw`git -C "some\"directory" push -- --force`,
    String.raw`git -C "some\"directory" commit -- --no-verify`,
    String.raw`echo "example \"git push --force\" and git commit --no-verify"`,
  ])("keeps inert flags inactive: %s", (command) => {
    expect(hasGitPushForceFlag(command)).toBe(false)
    expect(hasUnsafeGitPushForceFlag(command)).toBe(false)
    expect(hasGitNoVerifyFlag(command)).toBe(false)
  })
})

describe("quotePosixShellArg", () => {
  test("safe words pass through bare", () => {
    expect(quotePosixShellArg("src/mine.ts")).toBe("src/mine.ts")
  })

  test("metacharacters force single quoting even without whitespace", () => {
    expect(quotePosixShellArg("a$(cmd).ts")).toBe("'a$(cmd).ts'")
    expect(quotePosixShellArg("b`tick`.ts")).toBe("'b`tick`.ts'")
  })

  test("option-like and zsh-expansion-prone leading characters are quoted", () => {
    expect(quotePosixShellArg("-rf.ts")).toBe("'-rf.ts'")
    expect(quotePosixShellArg("=cmd.ts")).toBe("'=cmd.ts'")
    // Control: the same characters mid-word stay bare.
    expect(quotePosixShellArg("a-b=c.ts")).toBe("a-b=c.ts")
  })

  test("embedded single quotes use the POSIX splice and empty strings quote", () => {
    expect(quotePosixShellArg("it's.ts")).toBe("'it'\\''s.ts'")
    expect(quotePosixShellArg("")).toBe("''")
  })
})

describe("stripQuotedShellStrings", () => {
  test("preserves empty quote pairs when requested", () => {
    const command = `cmd --message "hello world" --note 'done'`
    expect(stripQuotedShellStrings(command, { preserveQuotePairs: true })).toBe(
      `cmd --message "" --note ''`
    )
  })

  test("respects escaped double quotes inside double-quoted strings", () => {
    const command = String.raw`cmd "a \"quoted\" value" tail`
    expect(stripQuotedShellStrings(command, { preserveQuotePairs: true })).toBe(`cmd "" tail`)
  })

  test("can also strip backtick strings for diagnostic command matching", () => {
    const command = "cmd \"value\" `inner` 'tail'"
    expect(stripQuotedShellStrings(command, { stripBackticks: true })).toBe("cmd   ")
  })
})

describe("splitShellSegments", () => {
  test("splits executable segments on unquoted shell operators", () => {
    expect(splitShellSegments("rg foo hooks | bun test && git status; swiz settings")).toEqual([
      "rg foo hooks",
      "bun test",
      "git status",
      "swiz settings",
    ])
  })

  test("preserves quoted operators as argument text", () => {
    expect(splitShellSegments('rg "|bun test" file.ts; grep "& done" hooks/*.ts')).toEqual([
      'rg "|bun test" file.ts',
      'grep "& done" hooks/*.ts',
    ])
  })

  test("does not split file descriptor redirects on ampersand", () => {
    expect(splitShellSegments("bun test src/foo.test.ts 2>&1 > out.log")).toEqual([
      "bun test src/foo.test.ts 2>&1 > out.log",
    ])
  })
})

describe("hasGitStashMutation", () => {
  test("detects a mutating stash before a read-only stash in a multiline command", () => {
    const command = [
      "git stash push -u -m 'preserve concurrent work'",
      "STASH_OID=$(git rev-parse --verify refs/stash)",
      'git stash show -u --stat "$STASH_OID"',
    ].join("\n")

    expect(hasGitStashMutation(command)).toBe(true)
  })

  test("allows commands containing only read-only stash invocations", () => {
    expect(hasGitStashMutation("git stash list\ngit -C /repo stash show stash@{0}")).toBe(false)
  })

  test("detects bare and global-option stash mutations", () => {
    expect(hasGitStashMutation("git stash")).toBe(true)
    expect(hasGitStashMutation("command git -C /repo stash pop")).toBe(true)
  })

  test("ignores stash examples inside another command's quoted argument", () => {
    expect(hasGitStashMutation('echo "do not run git stash push"')).toBe(false)
  })
})

describe("extractShellReadTargetPaths", () => {
  test("reads every file-viewing command's operands", () => {
    expect(extractShellReadTargetPaths("cat a.ts b.ts")).toEqual(["a.ts", "b.ts"])
    expect(extractShellReadTargetPaths("sed -n 10,40p src/x.ts")).toEqual(["src/x.ts"])
    expect(extractShellReadTargetPaths("head -n 20 a.ts; tail -5 b.ts")).toEqual(["a.ts", "b.ts"])
    expect(extractShellReadTargetPaths("bat -l ts a.ts && nl b.md | less")).toEqual([
      "a.ts",
      "b.md",
    ])
    expect(extractShellReadTargetPaths("/bin/cat 'with space.md'")).toEqual(["with space.md"])
  })

  test("skips the pattern and directories for grep and rg", () => {
    expect(extractShellReadTargetPaths("rg -n 'foo' src/a.ts src/")).toEqual(["src/a.ts"])
    expect(extractShellReadTargetPaths("grep -e foo -A 3 x.ts")).toEqual(["x.ts"])
    expect(extractShellReadTargetPaths("rg foo")).toEqual([])
  })

  test("ignores writes, in-place sed, stdin and non-read commands", () => {
    expect(extractShellReadTargetPaths("cat a.ts > b.ts")).toEqual([])
    expect(extractShellReadTargetPaths("sed -i 's/a/b/' a.ts")).toEqual([])
    expect(extractShellReadTargetPaths("sed 's/a/b/' a.ts")).toEqual([])
    expect(extractShellReadTargetPaths("echo x | cat -")).toEqual([])
    expect(extractShellReadTargetPaths("ls src && git status")).toEqual([])
  })

  test("drops unexpanded glob operands", () => {
    expect(extractShellReadTargetPaths("rg -n x src/a*.ts src/b/*.ts src/c.ts")).toEqual([
      "src/c.ts",
    ])
    expect(extractShellReadTargetPaths("cat src/?.md")).toEqual([])
  })

  test("dedupes repeated paths", () => {
    expect(extractShellReadTargetPaths("cat a.ts; head a.ts")).toEqual(["a.ts"])
  })
})

describe("isShellFileReadSegment", () => {
  test("matches the shared vocabulary and rejects sed without -n", () => {
    expect(isShellFileReadSegment("less SKILL.md")).toBe(true)
    expect(isShellFileReadSegment("sed -n 1p a")).toBe(true)
    expect(isShellFileReadSegment("sed s/a/b/ a")).toBe(false)
    expect(isShellFileReadSegment("echo cat")).toBe(false)
  })
})

describe("extractCodexExecCommands", () => {
  test("associates each literal command with its own workdir", () => {
    const code = `tools.exec_command({cmd:"git status",workdir:"../other"});
      tools.exec_command({workdir: baseDir, cmd:"git branch"});
      tools.exec_command({cmd:"git diff", env:{workdir:"unused"}})`
    expect(extractCodexExecInvocations(code)).toEqual([
      { command: "git status", workdir: "../other" },
      { command: "git branch", workdir: null },
      { command: "git diff" },
    ])
  })

  test("decodes the cmd of each exec_command call", () => {
    const code = `await tools.exec_command({ cmd: "sed -n 1,5p \\"a.ts\\"" }); tools.exec_command({cmd: 'cat b.ts'})`
    expect(extractCodexExecCommands(code)).toEqual(['sed -n 1,5p "a.ts"', "cat b.ts"])
  })

  test.each(['"', "'", "`"])("preserves quoted call delimiters inside %s strings", (quote) => {
    const command = "playwriter -s 2 -e console.log(await state.page.evaluate(()=>({ready:true})))"
    const code = `text(await tools.exec_command({cmd:${quote}${command}${quote},max_output_tokens:1200}));`
    expect(extractCodexExecCommands(code)).toEqual([command])
  })

  test("reads direct command fields after nested options and comments", () => {
    const code = `tools["exec_command"]({
      env: Object.assign({}, {cmd: "not a shell command"}),
      /* cmd: "also not a command" }) */
      "cmd": "cat guide.md",
    }); tools.exec_command({command: 'git status'})`
    expect(extractCodexExecCommands(code)).toEqual(["cat guide.md", "git status"])
  })

  test("ignores calls in comments and strings without hiding later calls", () => {
    const code = `// tools.exec_command({cmd: "playwriter skill"})
      /* tools.exec_command({cmd: "playwriter skill"}) */
      text('tools.exec_command({cmd: "playwriter skill"})');
      tools.exec_command({cmd: "git status"})`
    expect(extractCodexExecCommands(code)).toEqual(["git status"])
  })

  test.each([
    "tools.exec_command({cmd: command})",
    'tools.exec_command({env: {cmd: "not a shell command"}})',
  ])("does not invent a static command for %s", (code) => {
    expect(extractCodexExecCommands(code)).toEqual([])
  })
})
