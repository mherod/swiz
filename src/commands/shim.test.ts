import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { evaluatePretooluseBannedCommands } from "../../hooks/pretooluse-banned-commands.ts"
import noNpmHook from "../../hooks/pretooluse-no-npm.ts"
import { gitAt } from "../utils/git-worktree-state.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"
import { useTempDir } from "../utils/test-utils.ts"
import {
  ensureShimInstallation,
  inspectShimInstallation,
  uninstallShimInstallation,
} from "./shim.ts"

const SHIM_PATH = resolve(import.meta.dir, "../../hooks/shim.sh")
const tmp = useTempDir("swiz-shim-")
const ZSH_PATH = Bun.which("zsh")
const testWithZsh = ZSH_PATH ? test : test.skip

async function runShell(
  shell: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([shell, ...args], {
    cwd: options.cwd,
    env: { ...process.env, SWIZ_NO_DAEMON: "1", ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

async function writeExecutable(path: string, contents: string): Promise<void> {
  await Bun.write(path, contents)
  const chmod = Bun.spawn(["chmod", "+x", path], { stdout: "pipe", stderr: "pipe" })
  const [, stderr, exitCode] = await Promise.all([
    new Response(chmod.stdout).text(),
    new Response(chmod.stderr).text(),
    chmod.exited,
  ])
  expect(exitCode, stderr).toBe(0)
}

async function createTrunkShimProject(
  options: { enabled?: boolean; state?: string } = {}
): Promise<string> {
  const project = await tmp.create("swiz-shim-trunk-")
  const swizDir = join(project, ".swiz")
  await mkdir(swizDir, { recursive: true })
  await Bun.write(
    join(swizDir, "config.json"),
    JSON.stringify({ defaultBranch: "main", trunkMode: options.enabled ?? true })
  )
  if (options.state) {
    await Bun.write(join(swizDir, "state.json"), JSON.stringify({ state: options.state }))
  }
  return project
}

async function createShimCommandStub(
  project: string,
  name: string,
  contents: string
): Promise<string> {
  const binDir = join(project, "bin")
  await mkdir(binDir, { recursive: true })
  await writeExecutable(join(binDir, name), contents)
  return binDir
}

async function runSourcedShim(
  cwd: string,
  command: string,
  env: Record<string, string> = {},
  shell = ZSH_PATH ?? "zsh"
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await runShell(shell, ["-f", "-c", 'source "$1"; eval "$2"', "swiz", SHIM_PATH, command], {
    cwd,
    env: { HOME: cwd, SWIZ_SHIM: "strict", ...env },
  })
}

async function createMockGitProject(suffix: string) {
  const repo = await tmp.create(`swiz-shim-${suffix}-`)
  const binDir = await createShimCommandStub(repo, "git", "#!/bin/sh\nexit 0\n")
  await Bun.write(join(repo, "Library/LaunchAgents/com.swiz.daemon.plist"), "fixture")
  return { repo, env: { HOME: repo, PATH: `${binDir}:${process.env.PATH}`, SWIZ_SHIM: "strict" } }
}

async function worktreeFixture(shell: string) {
  const root = await tmp.create("swiz-shim-worktree-")
  const primary = join(root, "worktree", "primary checkout")
  const linked = join(root, "linked checkout")
  const config = join(primary, ".swiz/config.json")
  await gitAt(root, "init", "-q", "-b", "trunk", primary)
  await gitAt(primary, "config", "user.name", "Test")
  await gitAt(primary, "config", "user.email", "test@example.com")
  await gitAt(primary, "config", "--local", "commit.gpgsign", "false")
  await Bun.write(join(primary, ".gitignore"), ".swiz/\n.env\n")
  await gitAt(primary, "add", ".gitignore")
  await gitAt(primary, "commit", "-qm", "base")
  await gitAt(primary, "branch", "review")
  const target = ["-C", "worktree", "-C", "primary checkout", "-C", ""]
  // Only the final delegation reaches this function. Policy probes use the real Git binary.
  const script = ['git() { printf "%s\\n" "$@"; return 37; }', 'source "$1"; shift; git "$@"'].join(
    "\n"
  )
  const run = (args: string[], cwd = root, env: Record<string, string> = {}, interactive = false) =>
    runShell(shell, [interactive ? "-fi" : "-f", "-c", script, "swiz", SHIM_PATH, ...args], {
      cwd,
      env: { HOME: root, SWIZ_BYPASS: "", BASH_ENV: "", ZDOTDIR: root, ...env },
    })
  return { root, primary, linked, config, target, run }
}

describe("shell shim runtime", () => {
  for (const shellPath of ["/bin/bash", ...(ZSH_PATH ? [ZSH_PATH] : [])]) {
    test(`${shellPath} checks worktree opt-in and refs in the actual target repository`, async () => {
      const { root, primary, config, target, run } = await worktreeFixture(shellPath)
      await Bun.write(join(root, ".swiz/config.json"), JSON.stringify({ allowWorktrees: true }))
      const add = [...target, "worktree", "add"]
      const redirected = await run([
        "--git-dir",
        join(primary, ".git"),
        "worktree",
        "add",
        "../new",
      ])
      expect(redirected.exitCode).toBe(1)
      expect(redirected.stdout).toBe("")
      const review = [
        ...add,
        "--lock",
        "--reason",
        "--trailer=PR; review",
        "--",
        "../PR review",
        "review",
      ]
      for (const settings of [null, "{", '{"allowWorktrees":"true"}', '{"allowWorktrees":false}']) {
        if (settings) await Bun.write(config, settings)
        const denied = await run(review)
        expect(denied.exitCode, denied.stderr).toBe(1)
        expect(denied.stderr).toContain("allow-worktrees")
        expect(denied.stdout).toBe("")
      }

      await Bun.write(join(root, ".swiz/config.json"), JSON.stringify({ trunkMode: true }))
      await Bun.write(
        config,
        JSON.stringify({ allowWorktrees: true, trunkMode: true, defaultBranch: "trunk" })
      )
      for (const tail of [
        ["../implicit"],
        ["../review", "missing"],
        ["-b", "new", "../new", "HEAD"],
        ["-Breview", "../reset", "HEAD"],
        ["--guess-remote", "../guess", "HEAD"],
        ["-df", "../forced", "HEAD"],
      ]) {
        const denied = await run([...add, ...tail])
        expect(denied.exitCode, tail.join(" ")).toBe(1)
        expect(denied.stderr).toContain("verified existing ref")
        expect(denied.stderr).toContain("git switch trunk")
        expect(denied.stdout).toBe("")
      }
      for (const args of [review, [...add, "--detach", "../review", "HEAD"]]) {
        const result = await run(args)
        expect(result.exitCode, result.stderr).toBe(37)
        expect(result.stdout).toBe(`${args.join("\n")}\n`)
        expect(result.stderr).toBe("")
      }
      await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
      expect((await run([...add, "-b", "new", "../new"])).exitCode).toBe(37)
      const explicit = ["--git-dir", join(primary, ".git"), "--work-tree", primary]
      expect((await run([...explicit, "worktree", "add", "../new"])).exitCode).toBe(37)
      const redirectedEnv = await run(review, root, { GIT_DIR: join(root, ".git") })
      expect(redirectedEnv.exitCode).toBe(1)
      expect(redirectedEnv.stdout).toBe("")
      const credentials = {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.useHttpPath",
        GIT_CONFIG_VALUE_0: "true",
      }
      expect((await run(review, root, credentials)).exitCode).toBe(37)
      const configEnv = {
        ...credentials,
        GIT_CONFIG_KEY_0: "core.worktree",
        GIT_CONFIG_VALUE_0: root,
      }
      expect((await run(review, root, configEnv)).exitCode).toBe(1)
    }, 30_000)

    test(`${shellPath} protects ignored files before native Git removes a detached checkout`, async () => {
      const { root, primary, linked, config, target } = await worktreeFixture(shellPath)
      const native = (...args: string[]) =>
        runShell(
          shellPath,
          [
            "-f",
            "-c",
            'source "$1"; shift; git "$@"',
            "swiz",
            SHIM_PATH,
            ...target,
            "worktree",
            ...args,
          ],
          {
            cwd: root,
            env: { HOME: root, ZDOTDIR: root, BASH_ENV: "", SWIZ_BYPASS: "", SWIZ_SHIM: "strict" },
          }
        )
      await Bun.write(
        config,
        JSON.stringify({ defaultBranch: "trunk", trunkMode: true, allowWorktrees: true })
      )
      const created = await native("add", "-qd", linked, "HEAD")
      expect(created.exitCode, created.stderr).toBe(0)
      expect(await Bun.file(join(linked, ".git")).exists()).toBe(true)
      await Bun.write(config, JSON.stringify({ defaultBranch: "trunk" }))
      const ignored = join(linked, ".env")
      await Bun.write(ignored, "MODE=local")
      const blocked = await native("remove", linked)
      expect(blocked.exitCode).toBe(1)
      expect(blocked.stderr).toContain("Preserve ignored file")
      expect(blocked.stderr).not.toContain("MODE=local")
      expect(await Bun.file(ignored).text()).toBe("MODE=local")
      await Bun.write(join(primary, ".env"), "MODE=local")
      const removed = await native("remove", linked)
      expect(removed.exitCode, removed.stderr).toBe(0)
      expect(await Bun.file(join(linked, ".git")).exists()).toBe(false)
      expect(await Bun.file(join(primary, ".env")).text()).toBe("MODE=local")
      expect((await native("list", "--porcelain")).stdout).not.toContain("linked checkout")
    }, 20_000)

    test(`${shellPath} keeps worktree warnings advisory in ordinary interactive shells`, async () => {
      const { root, target, run } = await worktreeFixture(shellPath)
      const args = [...target, "worktree", "add", "../new"]
      const warned = await run(args, root, { CLAUDE_CODE: "1", SWIZ_SHIM: "" }, true)
      expect(warned.exitCode, warned.stderr).toBe(37)
      expect(warned.stderr).toContain("git worktree list")
      const strict = await run(args, root, { SWIZ_SHIM: "strict" }, true)
      expect(strict.exitCode, strict.stderr).toBe(1)
      expect(strict.stdout).toBe("")
    })

    test(`${shellPath} verifies worktree removals independently of creation policy`, async () => {
      const { primary, linked, config, target, run } = await worktreeFixture(shellPath)
      await Bun.write(config, JSON.stringify({ allowWorktrees: true, defaultBranch: "trunk" }))
      await gitAt(primary, "worktree", "add", "-q", linked, "review")
      const remove = [...target, "worktree", "remove"]
      const safe = [...remove, "--no-force", "--", "../../linked checkout"]
      for (const tail of [["-f", linked], [linked, "--force"], [linked, "other"], [primary]]) {
        const denied = await run([...remove, ...tail])
        expect(denied.exitCode).toBe(1)
        expect(denied.stderr).toContain("swiz worktree remove")
        expect(denied.stdout).toBe("")
      }
      const inside = await run(["-C", primary, "worktree", "remove", linked], linked)
      expect(inside.stderr).toContain("outside the linked checkout")
      await Bun.write(config, JSON.stringify({ defaultBranch: "trunk", trunkMode: true }))
      const allowed = await run(safe)
      expect(allowed.exitCode, allowed.stderr).toBe(37)
      expect(allowed.stdout).toBe(`${safe.join("\n")}\n`)

      await Bun.write(join(linked, "draft"), "keep")
      const dirty = await run(safe)
      expect(dirty.exitCode).toBe(1)
      expect(dirty.stderr).toContain("uncommitted changes")
      await gitAt(linked, "add", "draft")
      await gitAt(linked, "commit", "-qm", "local work")
      const unmerged = await run(safe)
      expect(unmerged.exitCode).toBe(1)
      expect(unmerged.stderr).toContain("unmerged commits")
      expect(await Bun.file(join(linked, "draft")).text()).toBe("keep")
    }, 30_000)

    test(`${shellPath} requires a positive worktree decision only for mutations`, async () => {
      const { root, run } = await worktreeFixture(shellPath)
      const bin = await createShimCommandStub(root, "bun", "#!/bin/sh\nexit 0\n")
      const env = { PATH: `${bin}:${process.env.PATH}` }
      for (const args of [
        ["add", "../new"],
        ["remove", "../old"],
      ]) {
        const result = await run(["worktree", ...args], root, env)
        expect(result.exitCode).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain("verify")
      }
      for (const args of [
        ["list", "--porcelain"],
        ["remove", "--help"],
        ["prune", "-n"],
      ]) {
        const result = await run(["worktree", ...args], root, env)
        expect(result.exitCode, result.stderr).toBe(37)
      }
    })

    test(`${shellPath} runs installed Codex plugin hooks in a Bun workspace`, async () => {
      const project = await tmp.create("swiz-shim-codex-project-")
      const codexHome = await tmp.create("swiz-shim-codex-home-")
      const cache = join(codexHome, "plugins/cache/openai-codex/codex")
      const pluginRoot = join(cache, "1.0.6")
      const stopHook = join(pluginRoot, "scripts/stop-review-gate-hook.mjs")
      const lifecycleHook = join(pluginRoot, "scripts/session-lifecycle-hook.mjs")
      await Bun.write(
        join(project, "package.json"),
        JSON.stringify({ packageManager: "bun@1.3.14" })
      )
      await mkdir(join(pluginRoot, "scripts"), { recursive: true })
      await Bun.write(stopHook, "")
      await Bun.write(lifecycleHook, "")
      const binDir = await createShimCommandStub(
        project,
        "node",
        '#!/bin/sh\nprintf "%s\\n" "$@"\n'
      )
      const env = {
        CODEX_HOME: codexHome,
        PLUGIN_ROOT: pluginRoot,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        PATH: `${binDir}:${process.env.PATH}`,
        SWIZ_BYPASS: "",
      }

      for (const args of [
        [stopHook],
        [lifecycleHook, "SessionStart"],
        [lifecycleHook, "SessionEnd"],
      ]) {
        const command = `node ${args.map(quotePosixShellArg).join(" ")}`
        const result = await runSourcedShim(project, command, env, shellPath)
        expect(result.exitCode, result.stderr).toBe(0)
        expect(result.stdout).toBe(`${args.join("\n")}\n`)
      }

      const canonical = await runShell("/usr/bin/env", ["realpath", pluginRoot])
      expect(canonical.exitCode, canonical.stderr).toBe(0)
      const canonicalRoot = canonical.stdout.trim()
      const canonicalHook = join(canonicalRoot, "scripts/stop-review-gate-hook.mjs")
      const aliased = await runSourcedShim(
        project,
        `node ${quotePosixShellArg(canonicalHook)}`,
        {
          ...env,
          CODEX_HOME: `${codexHome}/.`,
          PLUGIN_ROOT: canonicalRoot,
          CLAUDE_PLUGIN_ROOT: canonicalRoot,
        },
        shellPath
      )
      expect(aliased.exitCode, aliased.stderr).toBe(0)
      expect(aliased.stdout).toBe(`${canonicalHook}\n`)

      const linkedRoot = join(cache, "2.0.0")
      await mkdir(join(linkedRoot, "scripts"), { recursive: true })
      const externalHook = join(project, "stop-review-gate-hook.mjs")
      const linkedHook = join(linkedRoot, "scripts/stop-review-gate-hook.mjs")
      await Bun.write(externalHook, "")
      const link = await runShell("/bin/ln", ["-s", externalHook, linkedHook])
      expect(link.exitCode, link.stderr).toBe(0)

      for (const [command, overrides] of [
        [`node ${quotePosixShellArg(externalHook)}`, {}],
        [`node ${quotePosixShellArg(stopHook)}`, { PLUGIN_ROOT: "" }],
        [`node ${quotePosixShellArg(stopHook)} extra`, {}],
        [`node ${quotePosixShellArg(lifecycleHook)} OtherEvent`, {}],
        [
          `node ${quotePosixShellArg(linkedHook)}`,
          { PLUGIN_ROOT: linkedRoot, CLAUDE_PLUGIN_ROOT: linkedRoot },
        ],
      ] as const) {
        const result = await runSourcedShim(project, command, { ...env, ...overrides }, shellPath)
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain("This project uses `bun`")
        expect(result.stdout).toBe("")
      }
    })

    test(`${shellPath} honors the daemon opt-out without disabling shell guards`, async () => {
      const home = await tmp.create("swiz-shim-daemon-opt-out-")
      const binDir = await createShimCommandStub(
        home,
        "swiz",
        '#!/bin/sh\nprintf "swiz:%s\\n" "$*" >&3\n'
      )
      const env = {
        HOME: home,
        ZDOTDIR: home,
        BASH_ENV: "",
        SWIZ_BYPASS: "",
        PATH: `${binDir}:${process.env.PATH}`,
      }
      // FD 3 keeps the captured pipe open until the background stub exits.
      const enabled = await runShell(
        shellPath,
        ["-f", "-c", 'exec 3>&1; source "$1"', "swiz", SHIM_PATH],
        { cwd: home, env: { ...env, SWIZ_NO_DAEMON: "0" } }
      )
      expect(enabled.exitCode).toBe(0)
      expect(enabled.stdout).toBe("swiz:daemon --install\n")
      const disabled = await runShell(
        shellPath,
        ["-f", "-c", 'exec 3>&1; source "$1"; grep --version', "swiz", SHIM_PATH],
        { cwd: home, env: { ...env, SWIZ_SHIM: "strict", SWIZ_NO_DAEMON: "1" } }
      )
      expect(disabled.exitCode).toBe(1)
      expect(disabled.stderr).toContain("Do not use `grep`")
      expect(disabled.stdout).toBe("")
      expect(
        await Bun.file(join(home, "Library/LaunchAgents/com.swiz.daemon.plist")).exists()
      ).toBe(false)
    })

    test(`${shellPath} preserves Bun policy through an exported shell snapshot`, async () => {
      const project = await tmp.create("swiz-shim-snapshot-")
      await Bun.write(
        join(project, "package.json"),
        JSON.stringify({ packageManager: "npm@11.0.0" })
      )
      await Bun.write(join(project, "helper.ts"), "console.log('runtime')\n")
      const env = {
        HOME: project,
        ZDOTDIR: project,
        BASH_ENV: "",
        SWIZ_BYPASS: "",
        SWIZ_SHIM: "strict",
      }
      const captured = await runShell(
        shellPath,
        [
          "-f",
          "-c",
          [
            'unset _SWIZ_BUN_POLICY _SWIZ_SHIM_SOURCE; source "$1"; declare -f;',
            'export -p | command grep -E "_SWIZ_(BUN_POLICY|SHIM_SOURCE)=" || true',
          ].join(" "),
          "swiz",
          SHIM_PATH,
        ],
        { cwd: project, env }
      )
      expect(captured.exitCode, captured.stderr).toBe(0)
      const snapshot = join(project, "snapshot.sh")
      await Bun.write(snapshot, captured.stdout)
      const restored = await runShell(
        shellPath,
        [
          "-f",
          "-c",
          'unset _SWIZ_BUN_POLICY _SWIZ_SHIM_SOURCE; source "$1"; bun ./helper.ts',
          "swiz",
          snapshot,
        ],
        { cwd: project, env }
      )
      expect(restored.exitCode, restored.stderr).toBe(0)
      expect(restored.stdout).toBe("runtime\n")
      const guarded = await runShell(
        shellPath,
        [
          "-f",
          "-c",
          [
            'unset _SWIZ_BUN_POLICY _SWIZ_SHIM_SOURCE; source "$1";',
            'if _swiz_pm_guard bun install; then printf "guarded\\n"; else printf "unguarded\\n"; fi',
          ].join(" "),
          "swiz",
          snapshot,
        ],
        { cwd: project, env }
      )
      expect(guarded.exitCode).toBe(0)
      expect(guarded.stdout).toBe("guarded\n")
      expect(guarded.stderr).toContain("packageManager")
    })

    test(`${shellPath} permits read-only awk with the command-pattern policy`, async () => {
      const project = await tmp.create("swiz-shim-awk-")
      await Bun.write(join(project, "input data.txt"), "first 1\nsecond 2\n")
      await Bun.write(join(project, "Library/LaunchAgents/com.swiz.daemon.plist"), "fixture")
      const env = { HOME: project, ZDOTDIR: project, BASH_ENV: "", SWIZ_BYPASS: "" }
      const cases = [
        ["awk '{print $1}' 'input data.txt'", "first\nsecond\n"],
        ["awk -v minimum=1 '$2 > minimum {print $1}' 'input data.txt'", "second\n"],
        ["printf 'left:right\\n' | awk -F: '{print $2}' | cat", "right\n"],
      ] as const
      for (const [command, expected] of cases) {
        const result = await runSourcedShim(project, command, env, shellPath)
        expect(result.exitCode, result.stderr).toBe(0)
        expect(result.stdout).toBe(expected)
        expect(result.stderr).toBe("")
        expect(
          await evaluatePretooluseBannedCommands({
            cwd: project,
            tool_name: "Bash",
            tool_input: { command },
          })
        ).toEqual({})
      }
      const failure = await runSourcedShim(project, "awk 'BEGIN {exit 7}'", env, shellPath)
      expect(failure.exitCode).toBe(7)

      // Redirects and pipelines belong to the full-command hook, not argv in the shim.
      for (const command of [
        "awk '{print $1}' 'input data.txt' > output.txt",
        "awk '{print $1}' 'input data.txt' | tee -i output.txt",
      ]) {
        expect(
          await evaluatePretooluseBannedCommands({
            cwd: project,
            tool_name: "Bash",
            tool_input: { command },
          })
        ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      }
      expect(await Bun.file(join(project, "input data.txt")).text()).toBe("first 1\nsecond 2\n")
    })
  }

  for (const pm of ["npm", "pnpm"] as const) {
    for (const shellPath of ["/bin/bash", ...(ZSH_PATH ? [ZSH_PATH] : [])]) {
      test(`${pm}/${shellPath} ownership permits Bun runtime commands in both guard layers`, async () => {
        const project = await tmp.create(`swiz-bun-runtime-${pm}-`)
        const bunProject = await tmp.create("swiz-bun-owner-")
        await Bun.write(
          join(bunProject, "package.json"),
          JSON.stringify({ packageManager: "bun@1.3.14" })
        )
        await Bun.write(
          join(project, "package.json"),
          JSON.stringify({
            packageManager: `${pm}@11.0.0`,
            scripts: { build: "echo build", lint: "echo lint", "helper.ts": "echo package-script" },
          })
        )
        await Bun.write(join(project, pm === "npm" ? "package-lock.json" : "pnpm-lock.yaml"), "")
        await Bun.write(join(project, "helper.ts"), "console.log('runtime')\n")
        await Bun.write(join(project, "helper with spaces.ts"), "console.log('runtime')\n")
        await Bun.write(join(project, "Library/LaunchAgents/com.swiz.daemon.plist"), "fixture")
        const binDir = await createShimCommandStub(
          project,
          "bun",
          [
            "#!/bin/sh",
            'case "$1" in',
            '  */bun-command-policy.ts) exec "$SWIZ_TEST_BUN" "$@" ;;',
            '  -e) case "$2" in *"const supported = new Set"*) exec "$SWIZ_TEST_BUN" "$@" ;; esac ;;',
            "esac",
            'printf "%s\\n" "$@"',
            "",
          ].join("\n")
        )
        const env = {
          HOME: project,
          ZDOTDIR: project,
          BASH_ENV: "",
          SWIZ_BYPASS: "",
          SWIZ_TEST_BUN: process.execPath,
          PATH: `${binDir}:${process.env.PATH}`,
        }
        const runtimeCases = [
          ["helper.ts"],
          ["./helper with spaces.ts", "install", "--cwd", "not a directory"],
          [join(project, "helper with spaces.ts"), "two words"],
          ["run", "./helper with spaces.ts"],
          ["--hot", "./helper.ts"],
          ["--cwd", project, "./helper.ts"],
          ["run", "--cwd", project, "./helper with spaces.ts"],
          ["-e", "console.log('install --global')"],
          ["--eval=console.log('ok')"],
          ["--print", "1 + 1"],
          ["--version"],
          ["--revision"],
          ["test", "--reporter=dots"],
        ]
        for (const args of runtimeCases) {
          const command = ["bun", ...args].map(quotePosixShellArg).join(" ")
          const shell = await runSourcedShim(project, command, env, shellPath)
          expect(shell.exitCode, `${pm}: ${command}: ${shell.stderr}`).toBe(0)
          expect(shell.stdout).toBe(`${args.join("\n")}\n`)
          const payload = { cwd: project, tool_name: "Bash", tool_input: { command } }
          const packageResult = await noNpmHook.run(payload)
          const packageJson = JSON.stringify(packageResult)
          expect(packageResult).toMatchObject({
            hookSpecificOutput: {
              permissionDecision: "allow",
              permissionDecisionReason: expect.stringContaining("Bun runtime"),
            },
          })
          expect(packageJson).toContain(`Target cwd: ${project}`)
          expect(packageJson).toContain(`${pm} from packageManager`)
          expect(await evaluatePretooluseBannedCommands(payload)).toEqual({})
        }
        for (const args of [
          ["install"],
          ["add", "lodash"],
          ["remove", "lodash"],
          ["run", "build"],
          ["run", "helper.ts"],
          ["run", "build", "--cwd", bunProject],
          ["run", "add", "--global"],
          ["lint", "--cwd", bunProject],
          ["install", "--", "--global"],
          ["--cwd", project, "install"],
          ["install", "--cwd", project],
          ["build"],
        ]) {
          const command = ["bun", ...args].map(quotePosixShellArg).join(" ")
          const shell = await runSourcedShim(project, command, env, shellPath)
          expect(shell.exitCode, command).toBe(1)
          expect(shell.stdout).toBe("")
          expect(shell.stderr).toContain("packageManager")
          expect(shell.stderr).toContain(project)
          const result = await noNpmHook.run({
            cwd: project,
            tool_name: "Bash",
            tool_input: { command },
          })
          expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
        }
        // A daemon handling multiple projects must not inherit this test process's Bun policy.
        expect(
          await evaluatePretooluseBannedCommands({
            cwd: project,
            tool_name: "Bash",
            tool_input: { command: "node helper.js" },
          })
        ).toEqual({})
        const nodeInBun = await evaluatePretooluseBannedCommands({
          cwd: bunProject,
          tool_name: "Bash",
          tool_input: { command: "node helper.js" },
        })
        expect(nodeInBun).toMatchObject({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining(bunProject),
          },
        })
        expect(
          await evaluatePretooluseBannedCommands({
            cwd: project,
            tool_name: "Bash",
            tool_input: { command: "node helper.js" },
          })
        ).toEqual({})
        const targetCommand = ["bun", "--cwd", project, "install"].map(quotePosixShellArg).join(" ")
        const targeted = await runSourcedShim(bunProject, targetCommand, env, shellPath)
        expect(targeted.exitCode).toBe(1)
        expect(targeted.stderr).toContain(`Target cwd: ${project}`)
        expect(
          await noNpmHook.run({
            cwd: bunProject,
            tool_name: "Bash",
            tool_input: { command: targetCommand },
          })
        ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
        for (const cwdField of ["cwd", "workdir"]) {
          const toolInput = { [cwdField]: project, command: "bun install" }
          const packageResult = await noNpmHook.run({
            cwd: bunProject,
            tool_name: "Bash",
            tool_input: toolInput,
          })
          expect(JSON.stringify(packageResult)).toContain(`Target cwd: ${project}`)
          expect(packageResult).toMatchObject({
            hookSpecificOutput: { permissionDecision: "deny" },
          })
          expect(
            await evaluatePretooluseBannedCommands({
              cwd: bunProject,
              tool_name: "Bash",
              tool_input: { ...toolInput, command: "node helper.js" },
            })
          ).toEqual({})
        }
        // Spawns many real shells across two projects, so it exceeds the 5s
        // default timeout whenever the suite runs under load.
      }, 30_000)
    }
  }

  testWithZsh(
    "keeps walk-up detector output clean across multiple parent directories",
    async () => {
      const project = await tmp.create("swiz-shim-pm-walkup-")
      const child = join(project, "nested", "child")
      await mkdir(child, { recursive: true })
      await Bun.write(join(project, "bun.lock"), "")
      const binDir = await createShimCommandStub(
        project,
        "bun",
        '#!/bin/sh\nprintf "mock-bun:%s\\n" "$*"\n'
      )
      const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: project }
      await Bun.write(join(project, "Library/LaunchAgents/com.swiz.daemon.plist"), "fixture")

      const detected = await runSourcedShim(child, '_swiz_detect_pm "$PWD"', env)
      expect(detected.exitCode).toBe(0)
      expect(detected.stdout).toBe("bun\n")
      const version = await runSourcedShim(child, "bun --version", env)
      expect(version.exitCode).toBe(0)
      expect(version.stdout).toBe("mock-bun:--version\n")
      expect(version.stderr).toBe("")
    }
  )

  testWithZsh(
    "keeps project lookup and repeated Git options free of local declarations",
    async () => {
      const project = await createTrunkShimProject({ enabled: false })
      const child = join(project, "nested", "child")
      await mkdir(child, { recursive: true })
      const binDir = await createShimCommandStub(
        project,
        "git",
        '#!/bin/sh\nprintf "git:%s\\n" "$*"\n'
      )
      await Bun.write(join(project, "Library/LaunchAgents/com.swiz.daemon.plist"), "fixture")
      const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: project }
      const detected = await runSourcedShim(child, `_swiz_project_dir '${child}'`, env)
      expect(detected.stdout).toBe(`${project}\n`)
      const git = await runSourcedShim(project, "git -C. -C. status", env)
      expect(git.exitCode).toBe(0)
      expect(git.stdout).toBe("git:-C. -C. status\n")

      await createShimCommandStub(project, "find", "#!/bin/sh\nexit 0\n")
      await Bun.write(join(project, "first.txt"), "first")
      await Bun.write(join(project, "second.txt"), "second")
      const added = await runSourcedShim(
        project,
        [
          '_swiz_get_setting() { [[ "$1" == "largeFileSizeBlockKb" ]] && printf "1024\\n"; };',
          "git add first.txt second.txt",
        ].join(" "),
        env
      )
      expect(added.exitCode).toBe(0)
      expect(added.stdout).toBe("git:add first.txt second.txt\n")
    }
  )

  async function runPackageManagerGuard(cwd: string, invoked: string, args: string[] = []) {
    return await runShell(
      ZSH_PATH ?? "zsh",
      [
        "-f",
        "-c",
        [
          'source "$1"; invoked="$2"; shift 2; _swiz_pm_guard "$invoked" "$@";',
          'guard_exit=$?; [[ "$guard_exit" -eq 1 ]]',
        ].join(" "),
        "swiz",
        SHIM_PATH,
        invoked,
        ...args,
      ],
      { cwd, env: { SWIZ_SHIM: "strict" } }
    )
  }

  testWithZsh("respects an explicit npm package manager below a pnpm project", async () => {
    const parent = await tmp.create("swiz-shim-pm-parent-")
    const project = join(parent, "project")
    await mkdir(project)
    await Bun.write(join(parent, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    await Bun.write(
      join(project, "package.json"),
      JSON.stringify({ name: "npm-project", packageManager: "npm@11.5.1" })
    )

    const result = await runPackageManagerGuard(project, "npm")

    expect(result.exitCode).toBe(0)
    expect(result.stderr).not.toContain("Do not use `npm`")
  })

  testWithZsh("allows npm when npm and pnpm lockfiles are both present", async () => {
    const project = await tmp.create("swiz-shim-pm-mixed-")
    await Bun.write(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    await Bun.write(join(project, "package-lock.json"), "{}\n")

    const result = await runPackageManagerGuard(project, "npm")

    expect(result.exitCode).toBe(0)
    expect(result.stderr).not.toContain("Do not use `npm`")
  })

  testWithZsh("classifies npm --prefix commands from their target project", async () => {
    const parent = await tmp.create("swiz-shim-pm-prefix-")
    const project = join(parent, "project")
    await mkdir(project)
    await Bun.write(join(parent, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    await Bun.write(join(project, "package-lock.json"), "{}\n")

    const result = await runPackageManagerGuard(parent, "npm", ["--prefix", project, "test"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).not.toContain("Do not use `npm`")
  })

  testWithZsh("still blocks npm in an unambiguous pnpm project", async () => {
    const project = await tmp.create("swiz-shim-pm-pnpm-")
    await Bun.write(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")

    const result = await runPackageManagerGuard(project, "npm")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      "swiz: Do not use `npm`. Project signals indicate `pnpm` is the expected package manager."
    )
  })

  testWithZsh("allows explicit global administration for each package manager", async () => {
    const bunProject = await tmp.create("swiz-shim-pm-global-bun-")
    const pnpmProject = await tmp.create("swiz-shim-pm-global-pnpm-")
    await Bun.write(join(bunProject, "bun.lock"), "")
    await Bun.write(join(pnpmProject, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")

    const cases = [
      { cwd: bunProject, invoked: "pnpm", args: ["list", "-g"] },
      { cwd: bunProject, invoked: "pnpm", args: ["list", "--global"] },
      { cwd: bunProject, invoked: "pnpm", args: ["config", "get", "globalconfig"] },
      { cwd: bunProject, invoked: "npm", args: ["config", "get", "prefix", "--location=global"] },
      { cwd: bunProject, invoked: "yarn", args: ["global", "list"] },
      { cwd: pnpmProject, invoked: "bun", args: ["pm", "bin", "-g"] },
    ]

    for (const entry of cases) {
      const result = await runPackageManagerGuard(entry.cwd, entry.invoked, entry.args)
      expect(result.exitCode, `${entry.invoked} ${entry.args.join(" ")}`).toBe(0)
      expect(result.stderr).not.toContain(`Do not use \`${entry.invoked}\``)
    }
  })

  testWithZsh("passes global administration arguments through unchanged", async () => {
    const bunProject = await tmp.create("swiz-shim-pm-passthrough-bun-")
    const pnpmProject = await tmp.create("swiz-shim-pm-passthrough-pnpm-")
    const binDir = await tmp.create("swiz-shim-pm-passthrough-bin-")
    await Bun.write(join(bunProject, "bun.lock"), "")
    await Bun.write(join(pnpmProject, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")

    const executablePaths = ["pnpm", "npm", "yarn", "bun"].map((name) => join(binDir, name))
    for (const executablePath of executablePaths) {
      await Bun.write(executablePath, '#!/bin/sh\nprintf "%s\\n" "$@"\n')
    }
    const chmod = Bun.spawn(["chmod", "+x", ...executablePaths], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [, chmodStderr, chmodExitCode] = await Promise.all([
      new Response(chmod.stdout).text(),
      new Response(chmod.stderr).text(),
      chmod.exited,
    ])
    expect(chmodExitCode, chmodStderr).toBe(0)

    const cases = [
      { cwd: bunProject, invoked: "pnpm", args: ["list", "--global"] },
      { cwd: bunProject, invoked: "npm", args: ["config", "get", "prefix", "--location=global"] },
      { cwd: bunProject, invoked: "yarn", args: ["global", "list"] },
      { cwd: pnpmProject, invoked: "bun", args: ["pm", "bin", "-g"] },
    ]

    for (const entry of cases) {
      const result = await runShell(
        ZSH_PATH ?? "zsh",
        [
          "-f",
          "-c",
          'source "$1"; invoked="$2"; shift 2; "$invoked" "$@"',
          "swiz",
          SHIM_PATH,
          entry.invoked,
          ...entry.args,
        ],
        {
          cwd: entry.cwd,
          env: { PATH: `${binDir}:${process.env.PATH}`, SWIZ_SHIM: "strict" },
        }
      )
      expect(result.exitCode, `${entry.invoked} ${entry.args.join(" ")}`).toBe(0)
      expect(result.stdout).toBe(`${entry.args.join("\n")}\n`)
      expect(result.stderr).not.toContain(`Do not use \`${entry.invoked}\``)
    }
  })

  testWithZsh("keeps project-scoped commands and inert global text guarded", async () => {
    const project = await tmp.create("swiz-shim-pm-global-negative-")
    await Bun.write(join(project, "bun.lock"), "")

    const cases = [
      ["pnpm", ["install"]],
      ["pnpm", ["run", "build", "-g"]],
      ["pnpm", ["run", "global"]],
      ["pnpm", ["add", "global-tool"]],
      ["pnpm", ["list", "--", "--global"]],
      ["pnpm", ["config", "get", "nodeVersion", "--location=project"]],
      ["npm", ["config", "get", "prefix"]],
      ["yarn", ["run", "global"]],
    ] as const

    for (const [invoked, args] of cases) {
      const result = await runPackageManagerGuard(project, invoked, [...args])
      expect(result.exitCode, `${invoked} ${args.join(" ")}`).toBe(1)
      expect(result.stderr).toContain(`Do not use \`${invoked}\``)
    }
  })

  testWithZsh("blocks branch creation in trunk mode", async () => {
    const project = await createTrunkShimProject()
    const commands = [
      "git checkout -b feat/new",
      "git checkout --orphan feat/orphan",
      "git switch --create=feat/new",
      "git switch -C feat/reset",
      "git branch feat/direct",
      "git -C . branch --track feat/tracked origin/main",
      "git branch --copy main feat/copied",
    ]

    for (const command of commands) {
      const result = await runSourcedShim(project, command)
      expect(result.exitCode, command).toBe(1)
      expect(result.stderr, command).toContain("Trunk mode")
    }
  })

  testWithZsh("resolves trunk mode from child cwd and git -C targets", async () => {
    const project = await createTrunkShimProject()
    const child = join(project, "src")
    const outside = await tmp.create("swiz-shim-trunk-outside-")
    await mkdir(child, { recursive: true })
    const binDir = await createShimCommandStub(
      project,
      "git",
      "#!/usr/bin/env sh\nprintf 'git:%s\\n' \"$*\"\n"
    )
    const env = { PATH: [binDir, process.env.PATH ?? ""].join(":") }

    const fromChild = await runSourcedShim(child, "git checkout -b feat/child")
    expect(fromChild.exitCode).toBe(1)
    expect(fromChild.stderr).toContain("Trunk mode")

    const fromTarget = await runSourcedShim(
      outside,
      ["git -C", project, "worktree add ../feature"].join(" ")
    )
    expect(fromTarget.exitCode).toBe(1)
    expect(fromTarget.stderr).toContain("allow-worktrees")

    const unrelatedTarget = await runSourcedShim(
      project,
      ["git -C", outside, "checkout -b feat/outside"].join(" "),
      env
    )
    expect(unrelatedTarget.exitCode).toBe(0)
    expect(unrelatedTarget.stdout).toContain("git:-C")
    expect(unrelatedTarget.stderr).not.toContain("Trunk mode")
  })

  testWithZsh("keeps trunk recovery and cleanup commands available", async () => {
    const project = await createTrunkShimProject()
    const binDir = await createShimCommandStub(
      project,
      "git",
      "#!/usr/bin/env sh\nprintf 'git:%s\\n' \"$*\"\n"
    )
    const env = { PATH: [binDir, process.env.PATH ?? ""].join(":") }
    const cases = [
      ["git switch main", "switch main"],
      ["git checkout feat/existing", "checkout feat/existing"],
      ["git branch --list", "branch --list"],
      ["git branch -d feat/merged", "branch -d feat/merged"],
      ["git worktree list", "worktree list"],
    ] as const

    for (const [command, delegated] of cases) {
      const result = await runSourcedShim(project, command, env)
      expect(result.exitCode, command).toBe(0)
      expect(result.stdout, command).toContain(["git:", delegated, "\n"].join(""))
      expect(result.stderr, command).not.toContain("Trunk mode")
    }
  })

  testWithZsh("blocks new pull-request workflow in trunk mode", async () => {
    const project = await createTrunkShimProject()
    const binDir = await createShimCommandStub(
      project,
      "gh",
      "#!/usr/bin/env sh\nprintf 'gh:%s\\n' \"$*\"\n"
    )
    const env = { PATH: [binDir, process.env.PATH ?? ""].join(":") }

    for (const command of ["gh pr create --fill", "gh pr checkout 42"]) {
      const result = await runSourcedShim(project, command, env)
      expect(result.exitCode, command).toBe(1)
      expect(result.stderr, command).toContain("Trunk mode")
      expect(result.stdout, command).toBe("")
    }
  })

  testWithZsh("blocks pull-request creation behind repository selectors", async () => {
    // #816: the wrapper read $1/$2 as command/subcommand, so any inherited global option
    // shifted the real command out of view and `gh --repo x pr create --fill` ran for real.
    const project = await createTrunkShimProject()
    const binDir = await createShimCommandStub(
      project,
      "gh",
      "#!/usr/bin/env sh\nprintf 'gh:%s\\n' \"$*\"\n"
    )
    const env = { PATH: [binDir, process.env.PATH ?? ""].join(":") }

    for (const command of [
      "gh --repo mherod/swiz pr create --fill",
      "gh --repo=mherod/swiz pr create --fill",
      "gh -R mherod/swiz pr create --fill",
      "gh -R=mherod/swiz pr create --fill",
      "gh -Rmherod/swiz pr create --fill",
      // An option value that looks like a command must not be mistaken for one.
      "gh --repo pr pr create --fill",
    ]) {
      const result = await runSourcedShim(project, command, env)
      expect(result.exitCode, command).toBe(1)
      expect(result.stderr, command).toContain("Trunk mode")
      expect(result.stdout, command).toBe("")
    }
  })

  testWithZsh("leaves unrelated gh commands alone behind repository selectors", async () => {
    // Control for the block above: the parser must not turn into a blanket `pr` matcher.
    const project = await createTrunkShimProject()
    const binDir = await createShimCommandStub(
      project,
      "gh",
      "#!/usr/bin/env sh\nprintf 'gh:%s\\n' \"$*\"\n"
    )
    const env = { PATH: [binDir, process.env.PATH ?? ""].join(":") }

    for (const command of [
      "gh --repo mherod/swiz issue list",
      "gh -R mherod/swiz pr view 42",
      "gh pr merge 42",
    ]) {
      const result = await runSourcedShim(project, command, env)
      expect(result.exitCode, command).toBe(0)
      expect(result.stderr, command).not.toContain("Trunk mode")
    }
  })

  testWithZsh("allows PR checkout only for an active trunk review", async () => {
    const project = await createTrunkShimProject({ state: "reviewing" })
    const child = join(project, "src")
    await mkdir(child, { recursive: true })
    const binDir = await createShimCommandStub(
      project,
      "gh",
      [
        "#!/usr/bin/env sh",
        'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
        "  printf 'true\\n'",
        "  exit 0",
        "fi",
        "printf 'gh:%s\\n' \"$*\"",
        "",
      ].join("\n")
    )
    const result = await runSourcedShim(child, "gh pr checkout 42", {
      PATH: [binDir, process.env.PATH ?? ""].join(":"),
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("gh:pr checkout 42\n")
    expect(result.stderr).not.toContain("Trunk mode")
  })

  testWithZsh("blocks PR checkout when a trunk review has no open PR", async () => {
    const project = await createTrunkShimProject({ state: "reviewing" })
    const binDir = await createShimCommandStub(
      project,
      "gh",
      [
        "#!/usr/bin/env sh",
        'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
        "  printf 'false\\n'",
        "  exit 0",
        "fi",
        "printf 'gh:%s\\n' \"$*\"",
        "",
      ].join("\n")
    )
    const result = await runSourcedShim(project, "gh pr checkout 42", {
      PATH: [binDir, process.env.PATH ?? ""].join(":"),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("Trunk mode")
    expect(result.stdout).toBe("")
  })

  testWithZsh("leaves branch creation available when trunk mode is disabled", async () => {
    const project = await createTrunkShimProject({ enabled: false })
    const binDir = await createShimCommandStub(
      project,
      "git",
      "#!/usr/bin/env sh\nprintf 'git:%s\\n' \"$*\"\n"
    )
    const result = await runSourcedShim(project, "git checkout -b feat/allowed", {
      PATH: [binDir, process.env.PATH ?? ""].join(":"),
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("git:checkout -b feat/allowed\n")
    expect(result.stderr).not.toContain("Trunk mode")
  })

  testWithZsh("finds Bun before login PATH setup runs", async () => {
    const home = await tmp.create("swiz-shim-home-bun-path-")
    const bunInstall = join(home, ".bun")
    const bunBinDir = join(bunInstall, "bin")
    const bunPath = join(bunBinDir, "bun")
    await mkdir(bunBinDir, { recursive: true })
    await Bun.write(bunPath, "#!/usr/bin/env sh\nprintf 'fake-bun\\n'\n")
    const chmod = Bun.spawn(["chmod", "+x", bunPath], { stdout: "pipe", stderr: "pipe" })
    const [, , chmodExitCode] = await Promise.all([
      new Response(chmod.stdout).text(),
      new Response(chmod.stderr).text(),
      chmod.exited,
    ])
    expect(chmodExitCode).toBe(0)

    const result = await runShell(
      ZSH_PATH ?? "zsh",
      ["-f", "-c", 'source "$1"; command bun', "swiz", SHIM_PATH],
      {
        cwd: home,
        env: {
          BUN_INSTALL: bunInstall,
          HOME: home,
          PATH: "/usr/bin:/bin",
        },
      }
    )

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("fake-bun\n")
    expect(result.stderr).not.toContain("bun is not installed or not on PATH")
  })

  testWithZsh("git wrapper runs under zsh and still blocks an unsafe force push", async () => {
    const { repo, env } = await createMockGitProject("zsh")
    const status = await runShell(
      ZSH_PATH ?? "zsh",
      ["-f", "-c", 'source "$1"; git -C "$2" status --short', "swiz", SHIM_PATH, repo],
      { cwd: repo, env }
    )
    expect(status.exitCode).toBe(0)
    expect(status.stderr).not.toContain("bad substitution")

    const forcePush = await runShell(
      ZSH_PATH ?? "zsh",
      ["-f", "-c", 'source "$1"; git push --force origin main', "swiz", SHIM_PATH],
      { cwd: repo, env }
    )
    expect(forcePush.exitCode).toBe(1)
    expect(forcePush.stderr).toContain("git push --force is blocked")
  })

  testWithZsh("allows read-only sed while blocking in-place edits", async () => {
    const dir = await tmp.create("swiz-shim-sed-")
    const input = join(dir, "input.txt")
    await Bun.write(input, "first\nsecond\n")

    const readOnly = await runShell(
      ZSH_PATH ?? "zsh",
      ["-f", "-c", 'source "$1"; sed -n "1p" "$2"', "swiz", SHIM_PATH, input],
      { cwd: dir, env: { SWIZ_SHIM: "strict" } }
    )
    expect(readOnly.exitCode).toBe(0)
    expect(readOnly.stdout).toBe("first\n")

    const inPlace = await runShell(
      ZSH_PATH ?? "zsh",
      ["-f", "-c", 'source "$1"; sed -i "" "s/first/changed/" "$2"', "swiz", SHIM_PATH, input],
      { cwd: dir, env: { SWIZ_SHIM: "strict" } }
    )
    expect(inPlace.exitCode).toBe(1)
    expect(inPlace.stderr).toContain("In-place sed edits are blocked")
    expect(await Bun.file(input).text()).toBe("first\nsecond\n")
  })

  testWithZsh(
    "allows git restore on empty or missing files while blocking populated files",
    async () => {
      const { repo, env } = await createMockGitProject("restore")
      const emptyFile = join(repo, "empty.txt")
      const populatedFile = join(repo, "populated.txt")
      await Bun.write(emptyFile, "")
      await Bun.write(populatedFile, "cannot delete\n")

      const emptyResult = await runShell(
        ZSH_PATH ?? "zsh",
        ["-f", "-c", 'source "$1"; git restore empty.txt', "swiz", SHIM_PATH],
        { cwd: repo, env }
      )
      expect(emptyResult.stderr).not.toContain("Do not use `git restore`")

      const missingResult = await runShell(
        ZSH_PATH ?? "zsh",
        ["-f", "-c", 'source "$1"; git restore non-existent.txt', "swiz", SHIM_PATH],
        { cwd: repo, env }
      )
      expect(missingResult.stderr).not.toContain("Do not use `git restore`")

      const populatedResult = await runShell(
        ZSH_PATH ?? "zsh",
        ["-f", "-c", 'source "$1"; git restore populated.txt', "swiz", SHIM_PATH],
        { cwd: repo, env }
      )
      expect(populatedResult.exitCode).toBe(1)
      expect(populatedResult.stderr).toContain("swiz: Do not use `git restore`")
    }
  )

  testWithZsh(
    "resolves git restore targets against the -C directory, not the shell cwd",
    async () => {
      const { repo, env } = await createMockGitProject("restore-context")
      const other = join(repo, "other")
      // The same relative path is populated in the shell cwd but already trashed in the -C repo.
      await Bun.write(join(repo, "skill", "notes.md"), "live content in the cwd\n")
      await mkdir(join(other, "skill"), { recursive: true })

      const trashed = await runShell(
        ZSH_PATH ?? "zsh",
        [
          "-f",
          "-c",
          'source "$1"; git -C "$2" restore -- skill/notes.md',
          "swiz",
          SHIM_PATH,
          other,
        ],
        { cwd: repo, env }
      )
      expect(trashed.stderr).not.toContain("Do not use `git restore`")

      // Control: populated inside the -C repo is still blocked, whatever the cwd holds.
      await Bun.write(join(other, "skill", "notes.md"), "uncommitted edit\n")
      const populated = await runShell(
        ZSH_PATH ?? "zsh",
        [
          "-f",
          "-c",
          'source "$1"; git -C "$2" restore -- skill/notes.md',
          "swiz",
          SHIM_PATH,
          other,
        ],
        { cwd: join(repo, "skill"), env }
      )
      expect(populated.exitCode).toBe(1)
      expect(populated.stderr).toContain("separate commands")
    }
  )

  test("does not remove an existing Git index lock", async () => {
    const { repo, env } = await createMockGitProject("lock")
    const lockPath = join(repo, ".git", "index.lock")
    await Bun.write(lockPath, "owned elsewhere\n")

    const result = await runShell(
      "/bin/bash",
      ["-c", 'source "$1"; git status --short', "swiz", SHIM_PATH],
      { cwd: repo, env }
    )
    expect(result.exitCode).toBe(0)
    expect(await Bun.file(lockPath).exists()).toBe(true)
    expect(await Bun.file(lockPath).text()).toBe("owned elsewhere\n")
  })

  testWithZsh(
    "sources cleanly even when pre-existing aliases exist for shimmed commands",
    async () => {
      const result = await runShell(
        ZSH_PATH ?? "zsh",
        [
          "-f",
          "-c",
          [
            'alias unalias="echo fake"; alias grep="grep --color=auto"; alias cd="cd -P"; alias git="hub";',
            'source "$1"; grep --version >/dev/null 2>&1 || true',
          ].join(" "),
          "swiz",
          SHIM_PATH,
        ],
        { env: { SWIZ_SHIM: "strict" } }
      )
      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain("defining function based on alias")
      expect(result.stderr).not.toContain("parse error near")
    }
  )
})

describe("shell shim installation", () => {
  test("installs idempotently and backs up an existing zsh profile", async () => {
    const home = await tmp.create("swiz-shim-home-zsh-")
    const profile = join(home, ".zshenv")
    await Bun.write(profile, "export KEEP_ME=1\n")

    const first = await ensureShimInstallation({ home, shell: "/bin/zsh", shimPath: SHIM_PATH })
    expect(first.changedProfiles).toEqual([profile])
    expect(await Bun.file(`${profile}.bak`).text()).toBe("export KEEP_ME=1\n")

    const second = await ensureShimInstallation({ home, shell: "/bin/zsh", shimPath: SHIM_PATH })
    expect(second.changedProfiles).toEqual([])
    const status = await inspectShimInstallation({ home, shell: "/bin/zsh", shimPath: SHIM_PATH })
    expect(status.healthy).toBe(true)
    expect(await Bun.file(profile).text()).toContain("export KEEP_ME=1")
  })

  test("covers interactive and non-interactive bash end to end", async () => {
    const home = await tmp.create("swiz-shim-home-bash-")
    const input = join(home, "input.txt")
    await Bun.write(input, "needle\n")
    await ensureShimInstallation({ home, shell: "/bin/bash", shimPath: SHIM_PATH })

    const result = await runShell(
      "/bin/bash",
      ["-l", "-c", 'bash -c \'grep needle "$1"\' swiz "$1"', "swiz", input],
      { env: { HOME: home, SHELL: "/bin/bash", SWIZ_SHIM: "strict" } }
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("Do not use `grep`")
    expect(await Bun.file(join(home, ".bashrc")).text()).toContain("swiz shim")
    expect(await Bun.file(join(home, ".bash_profile")).text()).toContain("BASH_ENV")
  })

  test("uninstalls from every supported profile regardless of current shell", async () => {
    const home = await tmp.create("swiz-shim-home-uninstall-")
    await ensureShimInstallation({ home, shell: "/bin/zsh", shimPath: SHIM_PATH })
    await ensureShimInstallation({ home, shell: "/bin/bash", shimPath: SHIM_PATH })

    const result = await uninstallShimInstallation({ home })
    expect(result.changedProfiles.map((path) => path.slice(home.length + 1)).sort()).toEqual([
      ".bash_profile",
      ".bashrc",
      ".zshenv",
    ])
    for (const name of [".zshenv", ".bashrc", ".bash_profile"]) {
      expect(await Bun.file(join(home, name)).text()).not.toContain("swiz shim")
    }
  })
})
