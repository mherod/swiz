import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { $ } from "bun"
import { useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-commitlint-runtime-")
const projectRoot = join(import.meta.dir, "..")

// PROCESS_CONTRACT_TEST: run the shell hook to check quoted argv, JSON on stdin,
// Bun runtime selection and commitlint's exit status across process boundaries.
async function runCommitHook(message: string) {
  const cwd = await tmp.create()
  await mkdir(join(cwd, ".git"))
  const filename = 'commit "message" with spaces'
  await Bun.write(join(cwd, filename), message)
  await Bun.write(
    join(cwd, "index.ts"),
    `const input = await Bun.stdin.json()
     if (process.argv.slice(2).join(" ") !== "dispatch commitMsg" ||
         process.env.SWIZ_DIRECT !== "1" || input.cwd !== process.cwd() ||
         input.commit_msg_file !== ${JSON.stringify(filename)}) process.exit(96)
     await Bun.write("dispatched", "yes")`
  )
  await Bun.write(
    join(cwd, "commitlint.config.cjs"),
    await Bun.file(join(projectRoot, "commitlint.config.cjs")).text()
  )
  await $`ln -s ${join(projectRoot, "node_modules")} ${join(cwd, "node_modules")}`
  await $`ln -s ${process.execPath} ${join(cwd, "bunx")}`
  await $`ln -s ${process.execPath} ${join(cwd, "bun")}`
  const mocks = {
    node: "#!/bin/sh\necho 'Unexpected external invocation: node' >&2\nexit 97\n",
    git: `#!/bin/sh
case "$*" in
  "rev-parse --absolute-git-dir") echo "$PWD/.git" ;;
  "interpret-trailers --parse") cat ;;
  *) exit 97 ;;
esac
`,
  }
  for (const [name, script] of Object.entries(mocks)) {
    await Bun.write(join(cwd, name), script)
    await $`chmod 755 ${join(cwd, name)}`
  }
  const script = join(projectRoot, "scripts/git-hooks.sh")
  const proc = Bun.spawn(["/bin/sh", script, "commit-msg", filename], {
    cwd,
    env: { ...process.env, HOME: cwd, PATH: `${cwd}:/usr/bin:/bin` },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  expect(await Bun.file(join(cwd, "dispatched")).text()).toBe("yes")
  return { exitCode: proc.exitCode, output: stdout + stderr }
}

describe("commit-msg runtime", () => {
  test("accepts a conventional commit with mocked Git and no usable Node executable", async () => {
    const result = await runCommitHook("fix(hooks): preserve Bun runtime\n")
    expect(result.output).not.toContain("Unexpected external invocation")
    expect(result.exitCode, result.output).toBe(0)
  })

  test("enforces the preset's breaking-change header rule through the CLI", async () => {
    const result = await runCommitHook("BREAKING CHANGE: remove the old hooks\n")
    expect(result.output).toContain("[header-breaking-change]")
    expect(result.exitCode).toBe(1)
  })

  test("rejects an invalid subject through the configured rules", async () => {
    const result = await runCommitHook("invalid commit subject\n")
    expect(result.output).not.toContain("Unexpected external invocation")
    expect(result.output).toContain("type-empty")
    expect(result.exitCode).toBe(1)
  })

  test("retains the forbidden attribution rule", async () => {
    const result = await runCommitHook("fix(hooks): preserve rules\n\nCo-authored-by: test\n")
    expect(result.output).not.toContain("Unexpected external invocation")
    expect(result.output).toContain("trailer-exists")
    expect(result.exitCode).toBe(1)
  })
})
