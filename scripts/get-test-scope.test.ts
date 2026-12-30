import { describe, expect, test } from "bun:test"
import { spawnSync as nodeSpawnSync, type SpawnSyncOptions } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useTempDir } from "../src/utils/test-utils.ts"

/**
 * Behavioral tests for scripts/get-test-scope.ts.
 *
 * The script is a small bash-compatible CLI (prints space-separated test
 * paths on stdout or nothing). We exercise it as a subprocess through
 * `bun run` so the tests cover the real compiled module as invoked by
 * both the Git hook and CI, including the CI_BASE env var path added for
 * issue #541.
 */

const PROJECT_ROOT = new URL("..", import.meta.url).pathname
const SCOPE_SCRIPT = join(PROJECT_ROOT, "scripts/get-test-scope.ts")

/**
 * Blocking spawns cannot be interrupted by a test timeout, so a stuck child would
 * stall the whole worker (#986). Bound every child so it fails the test instead.
 */
const CHILD_TIMEOUT_MS = 30_000
function spawnSync(command: string, args: string[], options: SpawnSyncOptions) {
  return nodeSpawnSync(command, args, { timeout: CHILD_TIMEOUT_MS, ...options, encoding: "utf8" })
}

function scope(cwd: string, ...files: string[]) {
  const proc = Bun.spawnSync([process.execPath, SCOPE_SCRIPT, ...files], {
    cwd,
    env: { ...process.env, HOME: cwd, CI_BASE: "" },
    timeout: CHILD_TIMEOUT_MS,
  })
  expect(proc.exitCode).toBe(0)
  return proc.stdout.toString().trim().split(/\s+/)
}

describe("get-test-scope import discovery", () => {
  const tmp = useTempDir("swiz-scope-imports-")

  async function fixture(files: Record<string, string>) {
    const dir = await tmp.create()
    for (const [path, content] of Object.entries(files)) await Bun.write(join(dir, path), content)
    return dir
  }

  test("governance aliases retain sibling, bundle and direct importer tests", async () => {
    const dir = await fixture({
      "hooks/pretooluse-task-governance.ts": "export const value = 1",
      "hooks/pretooluse-enforce-taskupdate.test.ts": "",
      "src/pretooluse-require-tasks.test.ts": "",
      "hooks/pretooluse-task-governance.test.ts": "",
      "hooks.test.ts": "",
      "hooks/pretooluse-task-store-failure.test.ts":
        'import { value } from "./pretooluse-task-governance.ts"',
      "hooks/pretooluse-task-governance-dispatch.test.ts":
        'await import("./pretooluse-task-governance.ts")',
    })
    expect(scope(dir, "hooks/pretooluse-task-governance.ts").sort()).toEqual([
      "hooks.test.ts",
      "hooks/pretooluse-enforce-taskupdate.test.ts",
      "hooks/pretooluse-task-governance-dispatch.test.ts",
      "hooks/pretooluse-task-governance.test.ts",
      "hooks/pretooluse-task-store-failure.test.ts",
      "src/pretooluse-require-tasks.test.ts",
    ])
  })

  test("compatibility module selects resolved importers including skip-listed suites", async () => {
    const dir = await fixture({
      "src/utils/hook-output-agent-compat.ts": "export const value = 1",
      "src/utils/hook-output-agent-compat.test.ts": "",
      "src/commands/dispatch.test.ts":
        'import { value } from "../utils/hook-output-agent-compat.ts"',
      "hooks/posttooluse-git-task-autocomplete.test.ts":
        'import type { Value } from "../src/utils/hook-output-agent-compat"',
      "src/unrelated.test.ts":
        '// import { value } from "./utils/hook-output-agent-compat.ts"\nconst text = "./utils/hook-output-agent-compat.ts"',
    })
    expect(scope(dir, "src/utils/hook-output-agent-compat.ts").sort()).toEqual([
      "hooks/posttooluse-git-task-autocomplete.test.ts",
      "src/commands/dispatch.test.ts",
      "src/utils/hook-output-agent-compat.test.ts",
    ])
  })

  test("excluded inventory includes suites without requiring an edit", async () => {
    const dir = await fixture({
      "src/always.test.ts": "// REPO_INVARIANT_TEST: cross-cutting rule",
      "hooks/positive-path-integration.test.ts": "",
      "src/commands/daemon.test.ts": "",
      "scripts/get-test-scope.test.ts": "",
      "src/ordinary.test.ts": "",
    })
    expect(scope(dir, "--excluded").sort()).toEqual([
      "hooks/positive-path-integration.test.ts",
      "scripts/get-test-scope.test.ts",
      "src/commands/daemon.test.ts",
    ])
  })

  test("resolves directory imports and deduplicates multiple import edges", async () => {
    const dir = await fixture({
      "src/library/index.ts": "export const value = 1",
      "src/consumer.spec.ts":
        'import { value } from "./library"; const again = require("./library/index.ts")',
      "src/dynamic.test.tsx": 'await import("./library/../library/index.ts")',
    })
    expect(scope(dir, "src/library/index.ts").sort()).toEqual([
      "src/consumer.spec.ts",
      "src/dynamic.test.tsx",
    ])
  })

  test("finds tests through re-exports and cycles without selecting unrelated tests", async () => {
    const dir = await fixture({
      "src/leaf.ts": "export const value = 1",
      "src/lib/index.ts": 'export { value } from "./bridge"',
      "src/lib/bridge.ts": 'import "./index.ts"; export { value } from "../leaf.ts"',
      "src/consumer.spec.tsx": 'import { value } from "./lib"',
      "hooks/other.test.ts": 'await import("../src/lib/bridge.ts")',
      "src/decoy.ts": '// import "./leaf.ts"\nconst text = "./lib/bridge.ts"',
      "src/unrelated.test.ts": 'import "./decoy.ts"',
    })
    expect(scope(dir, "src/leaf.ts").sort()).toEqual([
      "hooks/other.test.ts",
      "src/consumer.spec.tsx",
    ])
  })

  test("only ordinary tests count toward the 30-file limit, even when a rule imports the source", async () => {
    const files: Record<string, string> = {
      "src/shared.ts": "export const value = 1",
      "src/barrel.ts": 'export * from "./shared.ts"',
      "src/rule.test.ts": '// REPO_INVARIANT_TEST: check all modules\nimport "./shared.ts"',
    }
    const tests = Array.from({ length: 30 }, (_, i) => `src/consumer-${i}.test.ts`)
    for (const file of tests) files[file] = 'import "./shared.ts"; import "./barrel.ts"'
    const dir = await fixture(files)
    expect(scope(dir, "src/shared.ts", "src/rule.test.ts")).toEqual([
      ...tests.sort(),
      "src/rule.test.ts",
    ])
    await Bun.write(join(dir, "src/indirect.test.ts"), 'import "./barrel.ts"')
    expect(scope(dir, "src/shared.ts")).toEqual([""])
  })

  test("discovers marker comments across test suffixes without selecting marker examples", async () => {
    const dir = await fixture({
      "src/commands/skill.test.ts": "",
      "hooks/rule.spec.tsx": "// REPO_INVARIANT_TEST: hook consistency",
      "scripts/rule.test.ts": "import 'bun:test'\n// REPO_INVARIANT_TEST: script consistency",
      "src/example.test.ts": 'const fixture = "// REPO_INVARIANT_TEST: example"',
      "src/empty.test.ts": "// REPO_INVARIANT_TEST:  ",
      "src/not-a-test.ts": "// REPO_INVARIANT_TEST: not a test",
    })
    const rules = ["hooks/rule.spec.tsx", "scripts/rule.test.ts"]
    expect(scope(dir, "README.md")).toEqual(rules)
    expect(scope(dir, "src/commands/skill.test.ts")).toEqual([
      "src/commands/skill.test.ts",
      ...rules,
    ])
    expect(scope(dir, "hooks/rule.spec.tsx")).toEqual(rules)
  })

  test("a deleted module still selects its remaining indirect importers", async () => {
    const dir = await fixture({
      "src/consumer.ts": 'import "./removed"',
      "src/consumer.test.ts": 'import "./consumer.ts"',
    })
    expect(scope(dir, "src/removed.ts")).toEqual(["src/consumer.test.ts"])
  })

  test.each([
    "package.json",
    "bun.lock",
    "scripts/run-test-batches.ts",
    "bunfig.toml",
    "src/utils/test-preload.ts",
    ".github/workflows/ci.yml",
  ])("%s requires the full suite despite targeted test matches", async (infrastructure) => {
    const dir = await fixture({
      "scripts/run-test-batches.test.ts": "",
      "src/rule.test.ts": "// REPO_INVARIANT_TEST: infrastructure",
      "src/ordinary.test.ts": "",
    })
    expect(scope(dir, infrastructure, "src/ordinary.test.ts")).toEqual([""])
  })
})

function runScopeScript(env: Record<string, string> = {}): {
  stdout: string
  exitCode: number
} {
  const proc = spawnSync("bun", ["run", "scripts/get-test-scope.ts"], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return {
    stdout: (proc.stdout ?? "").trim(),
    exitCode: proc.status ?? -1,
  }
}

describe("get-test-scope CI_BASE handling", () => {
  test("exits cleanly with empty or populated output", () => {
    // Any invocation should exit 0; the output set depends on current
    // git diff and may legitimately be empty when the local checkout
    // is clean. We only assert the contract.
    const result = runScopeScript()
    expect(result.exitCode).toBe(0)
    expect(typeof result.stdout).toBe("string")
  })

  test("treats the all-zero sha as 'no base' and falls back", () => {
    // GitHub's `github.event.before` is 0000... for brand-new branches.
    // The script must not try to rev-parse that value and must fall
    // through to origin/main / HEAD~4 instead.
    const result = runScopeScript({
      CI_BASE: "0000000000000000000000000000000000000000",
    })
    expect(result.exitCode).toBe(0)
  })

  test("treats an empty CI_BASE the same as unset", () => {
    const result = runScopeScript({ CI_BASE: "" })
    expect(result.exitCode).toBe(0)
  })

  test("accepts a real commit sha as base and diffs from there", () => {
    // Use HEAD~1 as a pragmatic 'real commit' — the script should
    // accept it and compute a diff without throwing. Output may be
    // any value depending on the actual diff.
    const head1 = spawnSync("git", ["rev-parse", "HEAD~1"], {
      cwd: new URL("..", import.meta.url).pathname,
      encoding: "utf8",
    })
    if (head1.status !== 0 || !head1.stdout) {
      // Skip when there is no HEAD~1 (shallow clone).
      return
    }
    const result = runScopeScript({ CI_BASE: head1.stdout.trim() })
    expect(result.exitCode).toBe(0)
  })

  test("ignores a non-existent sha and falls through", () => {
    // rev-parse ^{commit} against a bogus sha fails; the script must
    // fall through to the local-fallback path instead of erroring.
    const result = runScopeScript({
      CI_BASE: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    })
    expect(result.exitCode).toBe(0)
  })
})

describe("get-test-scope parent-bundle lookup", () => {
  /**
   * Run the scope script from a controlled temp git repo so we can assert
   * exactly which test paths are emitted for a given set of changed files.
   * The temp repo mirrors the hooks/<bundle>/<file>.ts → hooks/<bundle>.test.ts
   * convention required by issue #547.
   *
   * The walk-up logic was added in commit 27a9d4e5 via findParentBundleTests().
   * These tests lock in that behavior so future refactors cannot regress it.
   */
  function runScopeScriptFromDir(dir: string, env: Record<string, string> = {}) {
    const proc = spawnSync("bun", ["run", SCOPE_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...env },
    })
    return { stdout: (proc.stdout ?? "").trim(), exitCode: proc.status ?? -1 }
  }

  function git(args: string[], cwd: string) {
    return spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@test.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@test.com",
      },
    })
  }

  function makeTempFixtureRepo(): { dir: string; baseCommit: string } {
    const dir = join(
      tmpdir(),
      `swiz-scope-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(join(dir, "hooks", "my-bundle"), { recursive: true })

    // Seed files that must be present for readdirSync to find them
    writeFileSync(join(dir, "hooks", "my-bundle.test.ts"), "// bundle test\n")
    writeFileSync(join(dir, "hooks", "my-bundle.ts"), "// bundle entry\n")
    writeFileSync(join(dir, "hooks", "my-bundle", "helper.ts"), "// helper\n")

    git(["init"], dir)
    git(["add", "."], dir)
    git(["commit", "--allow-empty-message", "-m", "init"], dir)

    const baseCommit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim()

    // Modify the nested file to create a diff against the base commit
    writeFileSync(join(dir, "hooks", "my-bundle", "helper.ts"), "// helper (modified)\n")
    git(["add", "."], dir)
    git(["commit", "-m", "edit nested"], dir)

    return { dir, baseCommit }
  }

  test("hooks/<bundle>/<file>.ts returns hooks/<bundle>.test.ts (issue #547)", () => {
    const { dir, baseCommit } = makeTempFixtureRepo()
    const result = runScopeScriptFromDir(dir, { CI_BASE: baseCommit })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("hooks/my-bundle.test.ts")
  })

  test("a directly-edited SKIP_PATTERNS test still runs targeted (not filtered out)", () => {
    // dispatch.test.ts matches a SKIP_PATTERNS entry ("commands/dispatch.test").
    // Editing it must still emit it as a targeted test — otherwise the scope is
    // empty and lefthook falls through to the flaky safe-subset broad run.
    const dir = join(
      tmpdir(),
      `swiz-scope-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(join(dir, "src", "commands"), { recursive: true })
    writeFileSync(join(dir, "src", "commands", "dispatch.test.ts"), "// dispatch test\n")
    git(["init"], dir)
    git(["add", "."], dir)
    git(["commit", "--allow-empty-message", "-m", "init"], dir)
    const baseCommit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim()
    writeFileSync(join(dir, "src", "commands", "dispatch.test.ts"), "// dispatch test (modified)\n")
    git(["add", "."], dir)
    git(["commit", "-m", "edit skip-listed test"], dir)

    const result = runScopeScriptFromDir(dir, { CI_BASE: baseCommit })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("src/commands/dispatch.test.ts")
  })

  test("direct entry hooks/<bundle>.ts still returns hooks/<bundle>.test.ts", () => {
    const dir = join(
      tmpdir(),
      `swiz-scope-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(join(dir, "hooks"), { recursive: true })
    writeFileSync(join(dir, "hooks", "my-bundle.test.ts"), "// bundle test\n")
    writeFileSync(join(dir, "hooks", "my-bundle.ts"), "// bundle entry\n")
    git(["init"], dir)
    git(["add", "."], dir)
    git(["commit", "--allow-empty-message", "-m", "init"], dir)
    const baseCommit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim()
    writeFileSync(join(dir, "hooks", "my-bundle.ts"), "// bundle entry (modified)\n")
    git(["add", "."], dir)
    git(["commit", "-m", "edit entry"], dir)

    const result = runScopeScriptFromDir(dir, { CI_BASE: baseCommit })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("hooks/my-bundle.test.ts")
  })
})

describe("get-test-scope argument passing", () => {
  const tmp = useTempDir("swiz-scope-arguments-")

  test("direct importers override skip policy when source file passed as argument", async () => {
    const cwd = await tmp.create()
    await Bun.write(join(cwd, "scripts/get-test-scope.ts"), "export const value = 1")
    await Bun.write(
      join(cwd, "scripts/get-test-scope-deletions.test.ts"),
      'await import("./get-test-scope.ts")'
    )
    await Bun.write(join(cwd, "scripts/get-test-scope.test.ts"), "// no direct import")
    const proc = spawnSync("bun", ["run", SCOPE_SCRIPT, "scripts/get-test-scope.ts"], {
      cwd,
      env: { ...process.env, HOME: cwd, CI_BASE: "", AI_TEST_NO_BACKEND: "1" },
      encoding: "utf8",
    })
    expect(proc.status).toBe(0)
    expect(proc.stdout.trim().split(/\s+/)).toContain("scripts/get-test-scope-deletions.test.ts")
    expect(proc.stdout.trim().split(/\s+/)).not.toContain("scripts/get-test-scope.test.ts")
  })

  test("the skill test and README both select repository invariants", () => {
    const rules = scope(PROJECT_ROOT, "README.md")
    expect(rules).toContain("src/cli-subprocess-boundaries.test.ts")
    expect(rules).toContain("src/readme-hook-counts.test.ts")
    expect(scope(PROJECT_ROOT, "src/commands/skill.test.ts")).toEqual([
      "src/commands/skill.test.ts",
      ...rules,
    ])
  })

  test("source tree scans must register a repository invariant", async () => {
    const rules = new Set(scope(PROJECT_ROOT, "README.md"))
    const scans: string[] = []
    // Look for source globs, direct reads of the project root and recursive source walks.
    // A directory listing in a temporary fixture is not itself a repository scan.
    const treeGlob = /^[^"'`\n]*new Bun\.Glob\(["']\{?(?:src|hooks|scripts)[/,]/m
    const rootScan =
      /\breaddir(?:Sync)?\(\s*(?:join\()?(?:process\.cwd\(\)|(?:REPO_ROOT|PROJECT_ROOT|SRC_ROOT|HOOKS_DIR|hooksDir)\b|["'](?:\.|src|hooks|scripts)["'])/
    const globRoot = /\.scan(?:Sync)?\(\{\s*cwd:\s*(?:process\.cwd\(\)|REPO_ROOT|PROJECT_ROOT)/
    const walker = /\breaddir(?:Sync)?\(.*\bdir\b/
    const treeRoot = /\b(?:SRC_ROOT|SCAN_DIRS)\s*=/
    const tests = new Bun.Glob("{src,hooks,scripts}/**/*.{spec,test}.{ts,tsx}")
    for await (const file of tests.scan({ cwd: PROJECT_ROOT })) {
      if (file === "scripts/get-test-scope.test.ts") continue // This test runs the marked suites.
      const source = await Bun.file(join(PROJECT_ROOT, file)).text()
      if (
        treeGlob.test(source) ||
        rootScan.test(source) ||
        globRoot.test(source) ||
        (walker.test(source) && treeRoot.test(source))
      ) {
        scans.push(file)
      }
    }
    expect(scans).toContain("src/cli-subprocess-boundaries.test.ts")
    expect(scans).toContain("src/subprocess-drain-pattern.test.ts")
    const missing = scans.filter((file) => !rules.has(file))
    expect(missing.sort(), "Mark fast, read-only scans with REPO_INVARIANT_TEST:").toEqual([])
  })

  test("the repository invariants run together in under two seconds", () => {
    const rules = scope(PROJECT_ROOT, "README.md")
    expect(rules).toContain("src/cli-subprocess-boundaries.test.ts")
    expect(rules).not.toContain("scripts/get-test-scope.test.ts")
    const start = performance.now()
    const result = spawnSync(
      process.execPath,
      ["test", "--reporter=dots", "--parallel=4", ...rules.map((path) => `./${path}`)],
      { cwd: PROJECT_ROOT }
    )
    const elapsed = performance.now() - start
    expect(result.status, result.stderr).toBe(0)
    expect(elapsed).toBeLessThan(2000)
  })
})

describe("get-test-scope diff mode", () => {
  const tmp = useTempDir("swiz-scope-diff-")

  function git(args: string[], cwd: string) {
    return spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@test.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@test.com",
      },
    })
  }

  test("CI and pre-push both find skill tests when only the sync resolver changes", async () => {
    const dir = await tmp.create()
    const resolver = "src/utils/skill-sync-resolution.ts"
    await Bun.write(join(dir, resolver), "export const version = 1\n")
    await Bun.write(
      join(dir, "src/commands/skill.ts"),
      'import "../utils/skill-sync-resolution.ts"'
    )
    const tests = ["src/commands/skill-files.test.ts", "src/commands/skill.test.ts"]
    for (const file of tests) await Bun.write(join(dir, file), 'import "./skill.ts"')
    await Bun.write(join(dir, "src/commands/unrelated.test.ts"), "")
    expect(git(["init", "-q"], dir).status).toBe(0)
    expect(git(["add", "."], dir).status).toBe(0)
    expect(git(["commit", "-m", "baseline"], dir).status).toBe(0)
    const base = git(["rev-parse", "HEAD"], dir).stdout.trim()
    await Bun.write(join(dir, resolver), "export const version = 2\n")
    expect(git(["commit", "-am", "edit only the resolver"], dir).status).toBe(0)
    expect(git(["diff", "--name-only", base, "HEAD"], dir).stdout.trim()).toBe(resolver)

    for (const args of [[], [resolver]]) {
      const result = spawnSync("bun", ["run", SCOPE_SCRIPT, ...args], {
        cwd: dir,
        env: { ...process.env, HOME: dir, CI_BASE: args.length ? "" : base },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split(/\s+/).sort()).toEqual(tests)
    }
  })

  async function compareScopes(files: string[], tests: string[], rules: string[] = []) {
    const dir = await tmp.create()
    for (const path of tests) await Bun.write(join(dir, path), "")
    for (const path of rules) await Bun.write(join(dir, path), "// REPO_INVARIANT_TEST: docs")
    for (const file of files) await Bun.write(join(dir, file), "{}\n")
    expect(git(["init", "-q"], dir).status).toBe(0)
    expect(git(["add", "."], dir).status).toBe(0)
    expect(git(["commit", "-m", "baseline"], dir).status).toBe(0)
    const base = git(["rev-parse", "HEAD"], dir).stdout.trim()
    for (const file of files) await Bun.write(join(dir, file), '{"name":"updated"}\n')
    expect(git(["commit", "-am", `edit ${files.join(", ")}`], dir).status).toBe(0)
    const head = git(["rev-parse", "HEAD"], dir).stdout.trim()
    // An unreadable diff also selects the full suite. Check the real range first.
    const diff = git(["diff", "--name-only", base, head], dir)
    expect(diff.status, diff.stderr).toBe(0)
    expect(diff.stdout.trim().split("\n")).toEqual([...files].sort())
    const env = { ...process.env, HOME: dir, CI_BASE: base }
    const ci = spawnSync(process.execPath, [SCOPE_SCRIPT], { cwd: dir, env })
    expect(ci.status, ci.stderr).toBe(0)
    const push = spawnSync(process.execPath, [SCOPE_SCRIPT, "--pre-push"], {
      cwd: dir,
      env,
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    })
    expect(push.status, push.stderr).toBe(0)
    return { ci: ci.stdout, push: push.stdout }
  }

  for (const files of [["bun.lock"], ["package.json"], ["bun.lock", "package.json"]]) {
    test(`changing only ${files.join(" and ")} selects full CI and broad pre-push`, async () => {
      const scanner = "src/utils/source-write-detection.test.ts"
      const hook = "hooks/pretooluse-scripted-source-edits.test.ts"
      const tests = [scanner, hook, "src/ordinary.test.ts", "src/commands/daemon.test.ts"]
      const rule = "src/rule.test.ts"
      const result = await compareScopes(files, tests, [rule])
      expect(result.ci).toBe("")
      expect(result.push.split("\n")).toEqual([hook, "src/ordinary.test.ts", rule, scanner])
    })
  }

  test("a docs-only diff runs only the invariant suites in CI and pre-push", async () => {
    const rules = ["hooks/rule.test.ts", "src/rule.test.ts"]
    const result = await compareScopes(["README.md"], ["src/ordinary.test.ts"], rules)
    expect(result).toEqual({ ci: rules.join(" "), push: rules.join("\n") })
  })

  test("a docs-only diff in a repo without invariants still emits no-tests-affected", async () => {
    expect(await compareScopes(["README.md"], ["src/ordinary.test.ts"])).toEqual({
      ci: "no-tests-affected",
      push: "no-tests-affected",
    })
  })

  test("an unresolvable base still falls through to the full run", () => {
    // The empty-output path must stay reachable: when we cannot compute a
    // changed-file list at all, "run everything" remains the safe answer.
    const dir = join(
      tmpdir(),
      `swiz-scope-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "rule.test.ts"), "// REPO_INVARIANT_TEST: unknown base")
    writeFileSync(join(dir, "README.md"), "# fixture\n")
    git(["init"], dir)
    git(["add", "."], dir)
    git(["commit", "--allow-empty-message", "-m", "init"], dir)

    // No CI_BASE, no origin/main, and no HEAD~4 in a single-commit repo, so
    // the diff yields nothing and changedFiles is empty.
    const proc = spawnSync("bun", ["run", SCOPE_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, CI_BASE: "" },
    })
    expect(proc.status).toBe(0)
    expect((proc.stdout ?? "").trim()).toBe("")
  })
})
