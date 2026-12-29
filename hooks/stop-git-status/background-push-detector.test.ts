import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "../../src/git-helpers.ts"
import * as execution from "../../src/utils/process-utils.ts"
import { detectBackgroundPush } from "./background-push-detector.ts"

const canInspect = Boolean(Bun.which("pgrep") && Bun.which("lsof"))
const processes: Bun.Subprocess<"pipe", "ignore", "ignore">[] = []
let root = ""
let pushPid: number

/** Hold a process open in a directory; `label` is visible in its command line. */
function hold(cwd: string, label: string): number {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()", label], {
    cwd,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  })
  processes.push(child)
  return child.pid
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "swiz-push-detector-"))
  for (const name of ["app", "app-other"]) {
    const cwd = join(root, name)
    await mkdir(join(cwd, "nested"), { recursive: true })
    const init = Bun.spawn(["git", "init", "-q", cwd], { stdout: "ignore", stderr: "ignore" })
    expect(await init.exited).toBe(0)
  }
  hold(join(root, "app"), "idle")
  pushPid = hold(join(root, "app-other", "nested"), "git push")
})

afterAll(async () => {
  for (const proc of processes) await proc.stdin.end()
  await Promise.all(processes.splice(0).map((proc) => proc.exited))
  await rm(root, { recursive: true, force: true })
})

// The live check tests repository selection. On a busy Mac, even a single
// successful cwd lookup can take five seconds. Test the hook's shorter
// deadline separately so a timeout cannot make the negative case pass.
test.skipIf(!canInspect).each([
  { repo: "app-other", matches: true },
  { repo: "app", matches: false },
])(
  "matches the nested push against $repo",
  async ({ repo, matches }) => {
    const run = execution.spawnWithTimeout
    const inspect = spyOn(execution, "spawnWithTimeout").mockImplementation(async (cmd, opts) => {
      if (cmd[0] !== "lsof") return await run(cmd, opts)
      const result = await run(cmd, { ...opts, timeoutMs: 10_000 })
      expect(result.timedOut).toBe(false)
      expect(result.stdout.split("\n")).toContain(`p${pushPid}`)
      return result
    })
    try {
      expect(await detectBackgroundPush(join(root, repo))).toBe(matches)
      expect(inspect).toHaveBeenCalledTimes(3)
    } finally {
      inspect.mockRestore()
    }
  },
  20_000
)

test.each([false, true])(
  "only trusts complete cwd output within the process budget (timedOut=%s)",
  async (timedOut) => {
    const cwd = await git(["rev-parse", "--show-toplevel"], join(root, "app-other"))
    const ok = { exitCode: 0, stderr: "", timedOut: false }
    const inspect = spyOn(execution, "spawnWithTimeout")
      .mockResolvedValueOnce({ ...ok, stdout: "42\n" })
      .mockResolvedValueOnce({ ...ok, stdout: "PID PPID\n42 1\n" })
      .mockResolvedValueOnce({ ...ok, stdout: `p42\nn${cwd}/nested\n`, timedOut })
    try {
      expect(await detectBackgroundPush(cwd)).toBe(!timedOut)
      expect(inspect.mock.calls.map(([cmd, opts]) => [cmd[0], opts?.timeoutMs])).toEqual([
        ["pgrep", 2_500],
        ["ps", 2_500],
        ["lsof", 2_500],
      ])
    } finally {
      inspect.mockRestore()
    }
  }
)
