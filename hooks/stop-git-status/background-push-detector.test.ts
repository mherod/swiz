import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectBackgroundPush } from "./background-push-detector.ts"

const canInspect = Boolean(Bun.which("pgrep") && Bun.which("lsof"))
const processes: Bun.Subprocess[] = []
let root = ""

/** Hold a process open in a directory; `label` is visible in its command line. */
function hold(cwd: string, label: string): void {
  processes.push(
    Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60_000)", label], {
      cwd,
      stdout: "ignore",
      stderr: "ignore",
    })
  )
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
  hold(join(root, "app-other", "nested"), "git push")
})

afterAll(async () => {
  for (const proc of processes) proc.kill()
  await Promise.all(processes.map((proc) => proc.exited))
  await rm(root, { recursive: true, force: true })
})

test.skipIf(!canInspect)("finds a push running inside this repository", async () => {
  expect(await detectBackgroundPush(join(root, "app-other"))).toBe(true)
})

test.skipIf(!canInspect)("ignores a push in another repository", async () => {
  expect(await detectBackgroundPush(join(root, "app"))).toBe(false)
})
