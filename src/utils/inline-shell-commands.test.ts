import { describe, expect, test } from "bun:test"
import { extractInlineShellCommands } from "./inline-shell-commands.ts"
import { tokenizeShellSegment } from "./shell-patterns.ts"

describe("extractInlineShellCommands", () => {
  test("reads Bun argv arrays and only the outer cmd option in source order", () => {
    const code = `
      const proc = Bun.spawn(["pnpm", "typecheck"], { cwd })
      Bun.spawnSync({ env: { cmd: ["ignore"] }, "cmd": ['bun', 'run', 'lint',], cwd })
      Bun.spawn({ cmd: ["cargo", "build"] })
    `
    const expected = ["pnpm typecheck", "bun run lint", "cargo build"]
    expect(extractInlineShellCommands(code)).toEqual(expected)
  })

  test("preserves literal argv boundaries and shell metacharacters", () => {
    const argv = ["echo", "pnpm build", "&&", "it's", "$(tsc)", "", "--version"]
    const [command] = extractInlineShellCommands(`Bun.spawnSync(${JSON.stringify(argv)})`)
    expect(tokenizeShellSegment(command!)).toEqual(argv)
  })

  test.each([
    ['require("node:child_process").execSync("pnpm build")', "pnpm build"],
    ['child_process.exec("cd app && bun run lint", cb)', "cd app && bun run lint"],
    ['cp.execFile("bun", ["run", "build"], cb)', "bun run build"],
    ["childProcess.spawnSync('pnpm', ['link'])", "pnpm link"],
    ['spawn("sh", ["-c", "pnpm typecheck"])', "sh '-c' 'pnpm typecheck'"],
    ['execFileSync("tsc")', "tsc"],
    ["execSync('pnpm\\x20build')", "pnpm build"],
    ["await Bun.$`pnpm typecheck`.quiet()", "pnpm typecheck"],
    ["await $`bun run lint`", "bun run lint"],
    ['subprocess.run(["pnpm", "build"], check=True)', "pnpm build"],
    ['os.system("pnpm lint")', "pnpm lint"],
  ])("extracts %s", (code, expected) => {
    expect(extractInlineShellCommands(code)).toEqual([expected])
  })

  test.each([
    '// execSync("pnpm build")\n/* Bun.spawn(["tsc"]) */',
    '# os.system("pnpm lint")',
    'console.log(`Bun.spawn(["pnpm", "build"])`)',
    'print("""subprocess.run(["tsc"])""")',
    'pattern.exec("pnpm build")',
    'worker.spawn("pnpm", ["build"])',
    'require("other").execSync("pnpm build")',
    'require("cp").exec("pnpm build")',
    'const pattern = /execSync("pnpm build")/',
    'Bun.spawn({ env: { cmd: ["tsc"] } })',
    'Bun.spawn(["pnpm", task])',
    'Bun.spawn(["pnpm", "lint"].concat(args))',
    'spawn("pnpm", args)',
    'execSync("pnpm build" + suffix)',
    "Bun.$`pnpm ${task}`",
  ])("ignores non-command or computed input %s", (code) => {
    expect(extractInlineShellCommands(code)).toEqual([])
  })
})
