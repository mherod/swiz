import { describe, expect, test } from "bun:test"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { useTempDir } from "../src/utils/test-utils.ts"
import { runTypecheck } from "./typecheck.ts"

const tmp = useTempDir("swiz-typecheck-fast-")

async function createFixture(): Promise<string> {
  const root = await realpath(await tmp.create())
  await mkdir(join(root, "src"))
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      include: ["src/**/*.ts"],
    })
  )
  return root
}

describe("native incremental typecheck", () => {
  test("uses TypeScript 7 and forwards compiler options", async () => {
    const root = await createFixture()
    const version = await runTypecheck(root, ["--version"])
    expect(version.exitCode).toBe(0)
    expect(version.stdout).toBe("Version 7.0.2\n")
  })

  test("reports every failing file and accepts the old all-errors flag", async () => {
    const root = await createFixture()
    await Bun.write(join(root, "src", "a.ts"), 'export const a: number = "bad-a"\n')
    await Bun.write(join(root, "src", "b.ts"), "export const b: number = 2\n")
    await Bun.write(join(root, "src", "z.ts"), 'export const z: number = "bad-z"\n')

    const result = await runTypecheck(root, ["--", "--all", "--pretty", "false"])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain("src/a.ts(1,14): error TS2322")
    expect(result.stdout).toContain("src/z.ts(1,14): error TS2322")
    expect(result.stderr).toBe("")
  })

  test("writes incremental tsbuildinfo on clean pass and catches downstream breakage", async () => {
    const root = await createFixture()
    const buildInfo = join(root, ".cache", "tsconfig.native.tsbuildinfo")
    await Bun.write(
      join(root, "src", "provider.ts"),
      "export function value(): number { return 1 }\n"
    )
    await Bun.write(
      join(root, "src", "consumer.ts"),
      'import { value } from "./provider"\nexport const n: number = value()\n'
    )

    const clean = await runTypecheck(root)
    expect(clean).toEqual({ exitCode: 0, stdout: "", stderr: "" })
    expect(await Bun.file(buildInfo).exists()).toBe(true)
    expect(await Bun.file(join(root, "src", "provider.js")).exists()).toBe(false)

    // Break the exported return type; the unchanged consumer must still fail under incremental cache.
    await Bun.write(
      join(root, "src", "provider.ts"),
      'export function value(): string { return "nope" }\n'
    )
    const broken = await runTypecheck(root, ["--pretty", "false"])
    expect(broken.exitCode).not.toBe(0)
    expect(broken.stdout).toContain("src/consumer.ts(2,14): error TS2322")
  })

  test("checks without creating an incremental cache when requested", async () => {
    const root = await createFixture()
    await Bun.write(join(root, "src", "value.ts"), "export const value = 1\n")
    expect(await runTypecheck(root, ["--no-incremental", "--no-fail-fast"])).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
    })
    expect(await Bun.file(join(root, ".cache", "tsconfig.native.tsbuildinfo")).exists()).toBe(false)
  })
})
