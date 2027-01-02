import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import manifest from "../package.json" with { type: "json" }

describe("Bun runtime selection", () => {
  it("pins the same release for CI and the installed daemon", () => {
    expect(manifest.devDependencies.bun).toMatch(/^\d+\.\d+\.\d+$/)
    expect(manifest.packageManager).toBe(`bun@${manifest.devDependencies.bun}`)
    const bun = join(import.meta.dir, "../node_modules/.bin/bun")
    const installed = Bun.spawnSync([bun, "--version"], { timeout: 5000 })
    expect(installed.exitCode, installed.stderr.toString()).toBe(0)
    expect(installed.stdout.toString().trim()).toBe(manifest.devDependencies.bun)
  })

  it.each(["ci.yml", "excluded-tests.yml"])("reads the project pin in %s", async (file) => {
    const source = await Bun.file(join(import.meta.dir, "../.github/workflows", file)).text()
    const workflow = Bun.YAML.parse(source) as {
      jobs: Record<string, { steps: { uses?: string; with?: Record<string, string> }[] }>
    }
    const setups = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
    expect(setups.length).toBeGreaterThan(0)
    for (const step of setups) {
      expect(step.with?.["bun-version-file"]).toBe("package.json")
      expect(step.with?.["bun-version"]).toBeUndefined()
    }
  })
})

describe("CI workflow events", () => {
  it("runs PR validation only from the pull_request event", async () => {
    const workflow = await Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml")).text()

    expect(workflow).toMatch(/^ {2}pull_request:$/m)
    expect(workflow).not.toMatch(/^ {2}pull_request_target:$/m)
  })
})
