import { describe, expect, test } from "bun:test"
import { chmod, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { $ } from "bun"
import { spawnWithTimeout } from "./utils/process-utils.ts"
import { neutralAgentEnv, useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-git-hooks-")
const runner = join(import.meta.dir, "../scripts/git-hooks.sh")

// Record external tools at the process boundary. Git uses a real index, and no
// repository hook test needs to run a formatter, restart the daemon or push.
async function fixture(staged: string[] = [], { withResect = true } = {}) {
  const cwd = await tmp.create()
  const env = {
    HOME: cwd,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: join(cwd, "global.gitconfig"),
    GIT_CONFIG_SYSTEM: join(cwd, "system.gitconfig"),
    GIT_CONFIG_COUNT: "0",
    PATH: `${cwd}:${process.env.PATH}`,
  }
  const trace = join(cwd, "calls")
  await Bun.write(trace, "")
  if (!withResect) {
    // A developer's global installation must not leak into the missing-tool case.
    env.PATH = cwd
    for (const name of ["sh", "git", "cat"]) await $`ln -s ${Bun.which(name)!} ${join(cwd, name)}`
  }
  for (const name of ["bun", "bunx", "resect", "timeout"]) {
    if (!withResect && name === "resect") continue
    const file = join(cwd, name)
    await Bun.write(
      file,
      `#!/bin/sh
set -eu
if [ "$1" = -e ]; then echo '{}'; exit 0; fi
printf '%s' '${name}' >> calls
printf ' <%s>' "$@" >> calls
printf '\\n' >> calls
if [ "$*" = "$FAIL" ]; then exit 23; fi
case "$*" in
  "run index.ts dispatch "*) cat >/dev/null ;;
  "run scripts/get-test-scope.ts --pre-push") cat > refs; printf '%s' "$SCOPE" ;;
esac
`
    )
    await chmod(file, 0o755)
  }
  const git = async (...args: string[]) => {
    const result = await spawnWithTimeout(["git", ...args], { cwd, env })
    expect(result.exitCode, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  await git("init", "--quiet")
  for (const file of staged) await Bun.write(join(cwd, file), "sample\n")
  if (staged.length) await git("add", "--", ...staged)
  return {
    cwd,
    git,
    select(stdin: string) {
      const script = join(import.meta.dir, "../scripts/get-test-scope.ts")
      return spawnWithTimeout([process.execPath, script, "--pre-push"], { cwd, env, stdin })
    },
    async hook(event: string, fail = "", scope = "", stdin = "") {
      const result = await spawnWithTimeout(["sh", runner, event], {
        cwd,
        env: { ...env, FAIL: fail, SCOPE: scope },
        stdin,
      })
      return { ...result, calls: (await Bun.file(trace).text()).trim().split("\n").filter(Boolean) }
    },
  }
}

const resources = "bun <scripts/check-disk-space.ts>"
const fix = "bunx <--bun> <--no-install> <lint-staged> <--no-stash> <--no-hide-partially-staged>"
const lint = "bun <run> <lint>"
const check = "bun <run> <typecheck>"
const restart = "bun <run> <index.ts> <daemon> <--restart>"

describe("Git pre-commit", () => {
  test("checks resources before each stage, validates the index and restarts last", async () => {
    const repo = await fixture(["src/a file.ts"])
    const result = await repo.hook("pre-commit")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.calls).toEqual([
      resources,
      fix,
      resources,
      lint,
      resources,
      check,
      "resect <similar> <.> <--threshold=0.94> <--strict> <--skip-same-file> <--same-name-only> <--min-lines=8>",
      "bun <run> <index.ts> <memory> <--strict> <--warn-external>",
      "bun <run> <index.ts> <dispatch> <preCommit>",
      restart,
    ])
  })

  test("skips an absent resect and continues the remaining checks", async () => {
    const repo = await fixture([], { withResect: false })
    const result = await repo.hook("pre-commit")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.calls).toEqual([
      "bun <run> <index.ts> <memory> <--strict> <--warn-external>",
      "bun <run> <index.ts> <dispatch> <preCommit>",
      restart,
    ])
  })

  test("a broken resect launcher blocks the commit with repair advice", async () => {
    const repo = await fixture()
    await Bun.write(
      join(repo.cwd, "resect"),
      `#!/bin/sh\nexec "${process.execPath}" ./missing/resect.js\n`
    )
    const result = await repo.hook("pre-commit")
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("missing/resect.js")
    expect(result.stderr).toContain("resect could not start")
    expect(result.stderr).toContain(join(repo.cwd, "resect"))
    expect(result.stderr).toContain("pnpm add -g @mherod/resect")
    expect(result.calls).toEqual([])
  })

  test("strict similarity findings block the commit without launcher advice", async () => {
    const repo = await fixture()
    await Bun.write(
      join(repo.cwd, "resect"),
      `#!/bin/sh
if [ "$1" = --version ]; then echo "resect v1"; exit 0; fi
echo "Similar declarations found" >&2
exit 1
`
    )
    const result = await repo.hook("pre-commit")
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe("Similar declarations found\n")
    expect(result.calls).toEqual([])
  })

  test.each(["tsx", "js", "jsx", "cjs", "mjs", "json"])(
    "lints .%s without typecheck",
    async (ext) => {
      const result = await (await fixture([`sample.${ext}`])).hook("pre-commit")
      expect(result.exitCode, result.stderr).toBe(0)
      expect(result.calls).toContain(fix)
      expect(result.calls).toContain(lint)
      expect(result.calls).not.toContain(check)
    }
  )

  test("an unstaged source file cannot trigger staged fixes", async () => {
    const repo = await fixture(["docs.md"])
    await Bun.write(join(repo.cwd, "other.ts"), "unstaged")
    const result = await repo.hook("pre-commit")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.calls).not.toContain(fix)
    expect(result.calls).not.toContain(check)
    expect(result.calls).toContain("bun <run> <index.ts> <dispatch> <preCommit>")
  })

  test.each([
    ["scripts/check-disk-space.ts", resources],
    ["--bun --no-install lint-staged --no-stash --no-hide-partially-staged", fix],
    ["run lint", lint],
    ["run typecheck", check],
    ["run index.ts dispatch preCommit", "bun <run> <index.ts> <dispatch> <preCommit>"],
  ])("stops immediately on failure of %s", async (fail, last) => {
    const result = await (await fixture(["file.ts"])).hook("pre-commit", fail)
    expect(result.exitCode, result.stderr).toBe(23)
    expect(result.calls.at(-1)).toBe(last)
  })

  test.each(["MERGE_HEAD", "rebase-merge", "rebase-apply"])("honours %s", async (state) => {
    const repo = await fixture(["file.ts"])
    const path = join(repo.cwd, ".git", state)
    if (state === "MERGE_HEAD") await Bun.write(path, "merging")
    else await mkdir(path)
    const result = await repo.hook("pre-commit")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.calls).toEqual([])
  })
})

describe("Git pre-push", () => {
  test("selects the union of updated refs including a test with spaces", async () => {
    const repo = await fixture(["src/unrelated.test.ts"])
    // Git diff accepts tree IDs, so no commit or remote is needed.
    const base = await repo.git("write-tree")
    await Bun.write(join(repo.cwd, "src/one test.ts"), "export const one = 1")
    await Bun.write(join(repo.cwd, "src/one test.test.ts"), "")
    await repo.git("add", "--", "src/one test.ts")
    const first = await repo.git("write-tree")
    await Bun.write(join(repo.cwd, "src/two.test.ts"), "")
    await repo.git("add", "--", "src/two.test.ts")
    const second = await repo.git("write-tree")
    const result = await repo.select(
      `refs/heads/a ${first} refs/heads/a ${base}\nrefs/heads/b ${second} refs/heads/b ${first}\n`
    )
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toBe("src/one test.test.ts\nsrc/two.test.ts")
  })

  test("distinguishes deleted refs, missing bases and malformed ref updates", async () => {
    const repo = await fixture(["src/ordinary.test.ts", "src/commands/daemon.test.ts"])
    const tree = await repo.git("write-tree")
    const zero = "0".repeat(tree.length)
    await Bun.write(join(repo.cwd, "src/unfinished.test.ts"), "")
    const deletion = await repo.select(`(delete) ${zero} refs/heads/old ${tree}\n`)
    expect(deletion.exitCode, deletion.stderr).toBe(0)
    expect(deletion.stdout).toBe("no-tests-affected")
    const fresh = await repo.select(`refs/heads/new ${tree} refs/heads/new ${zero}\n`)
    expect(fresh.exitCode, fresh.stderr).toBe(0)
    expect(fresh.stdout).toBe("src/ordinary.test.ts")
    const bad = await repo.select("refs/heads/a --invalid refs/heads/b x\n")
    expect(bad.exitCode).not.toBe(0)
    expect(bad.stderr).toContain("Invalid Git pre-push object ID")
  })

  test("forwards stdin to the selector and passes each test as a single argument", async () => {
    const repo = await fixture()
    const refs = "refs/heads/a 123 refs/heads/b 456\n"
    const result = await repo.hook("pre-push", "", "a b.test.ts\nsrc/two.test.ts", refs)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(await Bun.file(join(repo.cwd, "refs")).text()).toBe(refs)
    expect(result.calls).toEqual([
      restart,
      "bun <run> <index.ts> <dispatch> <prePush>",
      "bun <run> <scripts/get-test-scope.ts> <--pre-push>",
      resources,
      "timeout <600> <bun> <run> <scripts/run-test-batches.ts> <--timeout=60000> <./a b.test.ts> <./src/two.test.ts>",
    ])
  })

  test("only an explicit no-tests result skips the test batch", async () => {
    const skip = await (await fixture()).hook("pre-push", "", "no-tests-affected")
    expect(skip.exitCode, skip.stderr).toBe(0)
    expect(skip.calls).not.toContain(resources)
    const empty = await (await fixture()).hook("pre-push")
    expect(empty.exitCode).toBe(1)
    const repo = await fixture()
    const failure = await repo.hook("pre-push", "run scripts/get-test-scope.ts --pre-push")
    expect(failure.exitCode).toBe(23)
  })
})

// PROCESS_CONTRACT_TEST: exercise the actual script's exit status and stderr independently
// of the Git hook runner. A healthy third reading must never rescue a failed check.
test("Git hook resource script requires both minimums after at most one RAM retry", async () => {
  const cwd = await tmp.create()
  const script = join(import.meta.dir, "../scripts/check-disk-space.ts")
  const preload = join(cwd, "probes.ts")
  const disk = 5 * 1024 ** 3
  const ram = 2 * 1024 ** 3
  async function run(free: number, samples: (number | null)[]) {
    await Bun.write(
      preload,
      `import { spyOn } from "bun:test"
       import * as disk from ${JSON.stringify(join(import.meta.dir, "utils/disk-space.ts"))}
       import * as ram from ${JSON.stringify(join(import.meta.dir, "utils/available-memory.ts"))}
       const samples = ${JSON.stringify(samples)}
       spyOn(disk, "getFreeDiskBytes").mockResolvedValue(${free})
       spyOn(ram, "getAvailableMemoryBytes").mockImplementation(async () => samples.shift())`
    )
    return spawnWithTimeout([process.execPath, "--preload", preload, script], {
      cwd,
      timeoutMs: 5_000,
      env: neutralAgentEnv({ HOME: cwd, SWIZ_CAPTURE_INCOMING: "0", AI_TEST_NO_BACKEND: "1" }),
    })
  }
  const healthy = await run(disk, [null, ram])
  expect(healthy.exitCode, healthy.stderr).toBe(0)
  const failed = await run(disk, [null, null, ram])
  expect(failed.exitCode).toBe(1)
  expect(failed.stderr).toContain("could not verify")
  const low = await run(disk - 1, [ram - 1, ram])
  expect(low.exitCode).toBe(1)
  expect(low.stderr).toContain("5 GiB")
  expect(low.stderr).toContain("Low memory")
  expect(low.stderr).toContain("2 GiB")
}, 20_000)
