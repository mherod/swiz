import { describe, expect, test } from "bun:test"
import {
  bunTestArgSegments,
  findNonCanonicalGitInvocation,
  isSingleFileBunTestArgs,
  withDefaultBunTestWorkers,
} from "./command-utils.ts"

describe("bunTestArgSegments", () => {
  test("extracts real bun test invocations from shell segments", () => {
    expect(bunTestArgSegments("rg foo hooks | bun test && bun test src/foo.test.ts")).toEqual([
      "",
      " src/foo.test.ts",
    ])
  })

  test("ignores quoted bun test text", () => {
    expect(bunTestArgSegments('rg -v "bun test" file.ts; grep "|bun test" hooks/*.ts')).toEqual([])
  })

  test("normalizes backslash-newline continuations", () => {
    expect(bunTestArgSegments("bun \\\n  test --concurrent")).toEqual([" --concurrent"])
  })
})

describe("withDefaultBunTestWorkers", () => {
  test("keeps help requests intact in retry suggestions", () => {
    const command = "bun test --help"
    expect(withDefaultBunTestWorkers(command)).toBe(command)
  })

  test.each(["-t --help", "-- --help", "# --help", "--helper"])(
    "still suggests bounded workers for %s",
    (args) => {
      expect(withDefaultBunTestWorkers(`bun test ${args}`)).toBe(`bun test --parallel=4 ${args}`)
    }
  )
})

describe("isSingleFileBunTestArgs", () => {
  test("accepts exactly one test file", () => {
    expect(isSingleFileBunTestArgs(" src/foo.test.ts --reporter=dots")).toBe(true)
  })

  test("rejects multiple test files and directory runs", () => {
    expect(isSingleFileBunTestArgs(" src/foo.test.ts src/bar.test.ts")).toBe(false)
    expect(isSingleFileBunTestArgs(" src/")).toBe(false)
  })

  test("treats substitutions and globs as an unknown file count (#1000)", () => {
    expect(
      isSingleFileBunTestArgs(
        ` --parallel=2 src/a.test.ts $(rg -l "zod" src --glob '*.test.ts' | head -6 | tr '\\n' ' ')`
      )
    ).toBe(false)
    expect(isSingleFileBunTestArgs(" --parallel=2 `ls src/*.test.ts`")).toBe(false)
    expect(isSingleFileBunTestArgs(" --parallel=2 hooks/*.test.ts")).toBe(false)
  })

  test("still counts a genuine single file with a trailing pipe", () => {
    expect(isSingleFileBunTestArgs(" --parallel=2 src/foo.test.ts 2>&1 | tail -20")).toBe(true)
  })

  test.each([
    " src/dispatch src/foo.test.ts",
    " src/foo.test.ts src/dispatch",
    " --parallel=3 src/dispatch src/foo.test.ts",
    " settings src/foo.test.ts",
    " --timeout 5000 src/dispatch src/foo.test.ts",
    " src/{a,b}/foo.test.ts",
  ])("rejects a file beside other paths or filters: %s (#1060)", (args) => {
    expect(isSingleFileBunTestArgs(args)).toBe(false)
  })

  test.each([
    " src/foo.test.ts --timeout 5000",
    " --parallel 4 src/foo.test.ts",
    " --reporter dots src/foo.test.ts",
    " --preload ./setup.ts src/foo.test.ts",
    ' -t "some name" src/foo.test.ts',
    ' -t "a|b" src/foo.test.ts',
    ' -t "lists [all] items" src/foo.test.ts',
    " src/foo.test.ts > /tmp/out.log 2> /tmp/err.log",
  ])("does not count a flag's value or a redirect as a path: %s", (args) => {
    expect(isSingleFileBunTestArgs(args)).toBe(true)
  })
})

describe("findNonCanonicalGitInvocation", () => {
  test("allows account inspection in substitutions while keeping wrapped writes blocked", () => {
    const query = "git config --get-urlmatch credential.username https://github.com/team/notes.git"
    expect(findNonCanonicalGitInvocation(`LOGIN=$(${query})`)).toBeNull()
    expect(findNonCanonicalGitInvocation("IDENT=$(git var GIT_COMMITTER_IDENT)")).toBeNull()
    for (const body of [
      "git config credential.username changed",
      "git config --get-urlmatch --unset credential.username",
      "git var GIT_COMMITTER_IDENT && git push origin main",
      `env ${query}`,
      `GIT_CONFIG_COUNT=1 ${query}`,
    ]) {
      expect(findNonCanonicalGitInvocation(`LOGIN=$(${body})`), body).not.toBeNull()
    }
  })

  test("accepts canonical Git commands at shell segment boundaries", () => {
    expect(
      findNonCanonicalGitInvocation(
        "git status && git -C /tmp/repo -c color.ui=false log --oneline"
      )
    ).toBeNull()
  })

  test("classifies direct Git binary paths", () => {
    expect(findNonCanonicalGitInvocation("/usr/bin/git status")?.kind).toBe("binary-path")
    expect(findNonCanonicalGitInvocation("./git status")?.kind).toBe("binary-path")
  })

  test("classifies command and environment wrappers", () => {
    expect(findNonCanonicalGitInvocation("env git status")?.kind).toBe("command-wrapper")
    expect(findNonCanonicalGitInvocation("GIT_OPTIONAL_LOCKS=0 git status")?.kind).toBe(
      "command-wrapper"
    )
    expect(findNonCanonicalGitInvocation("printf x | xargs git status")?.kind).toBe(
      "command-wrapper"
    )
    expect(findNonCanonicalGitInvocation("if git status; then echo ready; fi")?.kind).toBe(
      "command-wrapper"
    )
    expect(findNonCanonicalGitInvocation("(git status)")?.kind).toBe("command-wrapper")
  })

  test("classifies nested shell invocations recursively", () => {
    expect(findNonCanonicalGitInvocation("/bin/zsh -lc 'git status'")?.kind).toBe("nested-shell")
    expect(findNonCanonicalGitInvocation("zsh -lc 'bash -c \"git status\"'")?.kind).toBe(
      "nested-shell"
    )
    expect(findNonCanonicalGitInvocation("/usr/bin/env zsh -lc 'git status'")?.kind).toBe(
      "nested-shell"
    )
    expect(findNonCanonicalGitInvocation("sudo sh -c 'git status'")?.kind).toBe("nested-shell")
  })

  test("classifies command and process substitutions with mutating Git", () => {
    expect(findNonCanonicalGitInvocation('echo "$(git push origin main)"')?.kind).toBe(
      "shell-substitution"
    )
    expect(findNonCanonicalGitInvocation("diff <(git reset --hard HEAD) expected")?.kind).toBe(
      "shell-substitution"
    )
    expect(findNonCanonicalGitInvocation("echo `git commit -m x`")?.kind).toBe("shell-substitution")
  })

  test("classifies substitutions whose bodies use wrappers or config writes", () => {
    expect(findNonCanonicalGitInvocation("V=$(env git status)")?.kind).toBe("shell-substitution")
    expect(findNonCanonicalGitInvocation("V=$(/usr/bin/git status)")?.kind).toBe(
      "shell-substitution"
    )
    expect(findNonCanonicalGitInvocation('V=$(git config user.name "X Y")')?.kind).toBe(
      "shell-substitution"
    )
    expect(
      findNonCanonicalGitInvocation("V=$(git config --global --unset core.hooksPath)")?.kind
    ).toBe("shell-substitution")
  })

  test("allows read-only Git inside command substitution", () => {
    expect(findNonCanonicalGitInvocation('echo "$(git status)"')).toBeNull()
    expect(
      findNonCanonicalGitInvocation("STATUS=$(git status --short --branch | head -1)")
    ).toBeNull()
    expect(
      findNonCanonicalGitInvocation(
        'HOOKS_PATH=$(git config --path --get core.hooksPath 2>/dev/null || git rev-parse --git-path hooks 2>/dev/null || echo "")'
      )
    ).toBeNull()
    expect(findNonCanonicalGitInvocation("GIT_NAME=$(git config user.name)")).toBeNull()
    expect(
      findNonCanonicalGitInvocation(
        'echo "SHA: $(git rev-parse HEAD) | Branch: $(git branch --show-current)"'
      )
    ).toBeNull()
  })

  test("ignores Git text that is not executed", () => {
    expect(findNonCanonicalGitInvocation("echo '/usr/bin/git status'")).toBeNull()
    expect(findNonCanonicalGitInvocation("rg 'git status' docs/")).toBeNull()
    expect(findNonCanonicalGitInvocation(`/bin/zsh -lc 'echo "git status"'`)).toBeNull()
    expect(findNonCanonicalGitInvocation("echo '`git status`'")).toBeNull()
  })

  test("environment policy ignores quoted examples and ordinary inspection variables", () => {
    expect(findNonCanonicalGitInvocation("git status; export PATH=/new/path")).toBeNull()
    expect(
      findNonCanonicalGitInvocation("echo 'export GIT_EXEC_PATH=example'; git status")
    ).toBeNull()
    expect(findNonCanonicalGitInvocation("export GIT_OPTIONAL_LOCKS=0; git status")).toBeNull()
    expect(
      findNonCanonicalGitInvocation("export GNUPGHOME=/tmp/keyring; git verify-commit --raw abc123")
    ).toBeNull()
    expect(
      findNonCanonicalGitInvocation("export GIT_CONFIG_COUNT=1; git verify-commit --raw abc123")
        ?.kind
    ).toBe("unsafe-environment")
  })

  // An unexported shell variable never reaches Git, and this value is the repository Git already uses.
  test.each([
    "GIT_DIR=$(git rev-parse --git-dir); git status",
    'GIT_DIR=$(git rev-parse --path-format=absolute --git-dir); echo "$GIT_DIR"',
    'GIT_DIR=$(git rev-parse --path-format=absolute --git-dir 2>/dev/null || echo ""); GIT_COMMON_DIR=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo ""); if [ "$GIT_DIR" != "$GIT_COMMON_DIR" ]; then echo linked; fi',
    'GIT_DIR="$(git rev-parse --absolute-git-dir)" && git log -1',
    'GIT_DIR=$(git rev-parse --path-format=absolute --git-dir 2>/dev/null || echo ""); git status -sb',
    'pwd; GIT_DIR="$(git rev-parse --path-format=absolute --git-dir 2>/dev/null || echo "")"\ngit status',
  ])("allows a shell variable that holds the current Git directory: %s", (command) => {
    expect(findNonCanonicalGitInvocation(command)).toBeNull()
  })

  test.each([
    "GIT_DIR=/tmp/other; git status",
    "GIT_DIR=/tmp/other git status",
    "GIT_DIR=$(git rev-parse --git-dir) git status",
    "GIT_DIR=$(git rev-parse --git-dir)/other; git status",
    "GIT_DIR=$(git -C /tmp/other rev-parse --git-dir); git status",
    "GIT_DIR=$(git rev-parse --git-dir || echo /tmp/other); git status",
    "GIT_WORK_TREE=$(git rev-parse --git-dir); git status",
    "export GIT_DIR=$(git rev-parse --git-dir); git status",
    "GIT_DIR=$(git rev-parse --git-dir); export GIT_DIR; git status",
    "GIT_DIR=$(git rev-parse --git-dir); declare -x GIT_DIR; git status",
    "set -a; GIT_DIR=$(git rev-parse --git-dir); git status",
    "set -o allexport; GIT_DIR=$(git rev-parse --git-dir); git status",
    "GIT_DIR=$(git rev-parse --git-dir); GIT_DIR=/tmp/other; git status",
  ])("still blocks a Git directory that can redirect Git: %s", (command) => {
    expect(findNonCanonicalGitInvocation(command)?.kind).toBe("unsafe-environment")
  })

  test("unsafe exported environment also applies inside read-only Git substitutions", () => {
    expect(
      findNonCanonicalGitInvocation("export GIT_EXTERNAL_DIFF=/tmp/injected; result=$(git diff)")
        ?.kind
    ).toBe("unsafe-environment")
    expect(
      findNonCanonicalGitInvocation("result=$(export GIT_EXEC_PATH=/tmp/injected; git status)")
        ?.kind
    ).toBe("unsafe-environment")
  })
})
