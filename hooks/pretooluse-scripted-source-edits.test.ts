import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { commitFile, useTempDir } from "../src/utils/test-utils.ts"
import { initGitRepo } from "./_test-git-init.ts"
import hook, { parseScriptRun } from "./pretooluse-scripted-source-edits.ts"

const tmp = useTempDir("swiz-scripted-edits-")

// The folders these tests run in are temporary, so a relative target would be allowed.
const EDITS_SOURCE = `await Bun.write("/repo/src/app.ts", "changed")\n`
const MAKES_REPORT = `await Bun.write("report.html", "<p>done</p>")\n`
/** Reads its paths from an edit list, as agents' own patch tools do. */
const PATCH_TOOL = `
import { file, write } from "bun"
const { default: edits } = await import(\`\${process.cwd()}/\${process.argv[2]}\`)
const texts = new Map()
for (const [path, from, to] of edits) {
  const text = texts.get(path) ?? (await file(path).text())
  texts.set(path, text.replace(from, () => to))
}
for (const [path, text] of texts) await write(path, text)
`
const editList = (path: string) => `const file = "${path}"\nexport default [[file, "old", "new"]]\n`

type Verdict = { decision: "deny" | "warn" | "quiet"; message: string }

async function evaluate(toolName: string, toolInput: object, cwd = "/repo"): Promise<Verdict> {
  const output = await hook.run({ tool_name: toolName, tool_input: toolInput, cwd } as never)
  const result = (output as Record<string, unknown>).hookSpecificOutput as
    | Record<string, string | undefined>
    | undefined
  if (result?.permissionDecision === "deny") {
    return { decision: "deny", message: result.permissionDecisionReason ?? "" }
  }
  const message = result?.additionalContext ?? ""
  return { decision: message ? "warn" : "quiet", message }
}

const save = (path: string, content: string) => evaluate("Write", { file_path: path, content })

async function run(command: string, files: Record<string, string> = {}): Promise<Verdict> {
  const cwd = await tmp.create()
  for (const [name, content] of Object.entries(files)) await Bun.write(join(cwd, name), content)
  return await evaluate("Bash", { command }, cwd)
}

describe("saving a script", () => {
  test("warns when the script writes JS/TS files, and names them", async () => {
    const { decision, message } = await save("/repo/fix.ts", EDITS_SOURCE)
    expect(decision).toBe("warn")
    expect(message).toContain("src/app.ts")
    expect(message).toContain("Edit tool")
  })

  test.each([
    "js",
    "jsx",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "mts",
    "cts",
  ])("checks a .%s script", async (extension) => {
    expect((await save(`/repo/fix.${extension}`, EDITS_SOURCE)).decision).toBe("warn")
  })

  test.each([
    ["a generator of other file types", "/repo/report.ts", MAKES_REPORT],
    ["a test", "/repo/src/fix.test.ts", EDITS_SOURCE],
    ["a document", "/repo/notes.md", EDITS_SOURCE],
    ["a write to a temporary folder", "/repo/fix.ts", `Bun.write("/tmp/a.ts", "x")`],
    [
      "a write to a new temporary folder",
      "/repo/fix.ts",
      `Bun.write(join(mkdtempSync("a"), "b.ts"), "x")`,
    ],
    ["build output", "/repo/fix.ts", `Bun.write("dist/index.js", "x")`],
    ["generated code", "/repo/fix.ts", `Bun.write("src/routes.generated.ts", "x")`],
  ])("stays quiet for %s", async (_label, path, content) => {
    expect((await save(path, content)).decision).toBe("quiet")
  })

  test("warns about new targets only when an existing script is edited", async () => {
    const path = join(await tmp.create(), "make.ts")
    await Bun.write(path, `${EDITS_SOURCE}const label = "old"\n`)
    const edit = (oldText: string, newText: string) =>
      evaluate("Edit", { file_path: path, old_string: oldText, new_string: newText })

    expect((await edit('"old"', '"new"')).decision).toBe("quiet")
    const added = await edit('const label = "old"', `Bun.write("src/other.ts", "x")`)
    expect(added.decision).toBe("warn")
    expect(added.message).toContain("src/other.ts")
    expect(added.message).not.toContain("src/app.ts")
  })
})

describe("running a script", () => {
  test.each([
    "bun fix.ts",
    "bun run fix.ts",
    "bun --no-env-file fix.ts",
    "bun ./fix.ts --dry-run",
    "node fix.ts",
    "node --import ./setup.mjs fix.ts",
    "deno run -A fix.ts",
    "tsx fix.ts",
    "npx tsx fix.ts",
    "ts-node fix.ts",
    "./fix.ts",
    "FORCE=1 bun fix.ts",
    "echo start && bun fix.ts 2>&1 | tail -20",
    `sh -c "bun fix.ts"`,
    "name=fix.ts; bun $name",
    "pnpm exec bun fix.ts",
    "bun x tsx fix.ts",
    "timeout 60 bun fix.ts",
  ])("denies `%s`", async (command) => {
    const { decision, message } = await run(command, { "fix.ts": EDITS_SOURCE })
    expect(decision).toBe("deny")
    expect(message).toContain("src/app.ts")
    expect(message).toContain("Write tool")
  })

  test("allows a script that generates other file types", async () => {
    expect((await run("bun report.ts", { "report.ts": MAKES_REPORT })).decision).toBe("quiet")
  })

  test("reads the target from the script's arguments", async () => {
    const files = { "put.ts": `await Bun.write(process.argv[2], "x")` }
    expect((await run("bun put.ts /repo/src/app.ts", files)).decision).toBe("deny")
    expect((await run("bun put.ts report.json", files)).decision).toBe("quiet")
    expect((await run("T=$(mktemp -d); bun put.ts $T/app.ts", files)).decision).toBe("quiet")
  })

  test.each([
    "env -C DIR bun fix.ts",
    "cd DIR && bun fix.ts",
    "bun --cwd DIR fix.ts",
    "pnpm --dir DIR exec bun fix.ts",
  ])("uses the folder chosen by `%s`", async (template) => {
    const script = `await Bun.write("src/app.ts", "changed")`
    const folder = await tmp.create()
    await Bun.write(join(folder, "fix.ts"), script)
    const command = template.replace("DIR", folder)
    // The relative target is inside a temporary copy, so the edit is allowed.
    expect((await evaluate("Bash", { command })).decision).toBe("quiet")
    await Bun.write(join(folder, "fix.ts"), EDITS_SOURCE)
    expect((await evaluate("Bash", { command })).decision).toBe("deny")
  })

  test.each([
    "bun test fix.ts",
    "bun build fix.ts",
    "cat fix.ts",
    "bun missing.ts",
    "echo 'bun fix.ts'",
  ])("ignores `%s`, which does not run the script", async (command) => {
    expect((await run(command, { "fix.ts": EDITS_SOURCE })).decision).toBe("quiet")
  })

  test("allows a committed script until it is changed", async () => {
    const repo = await tmp.create()
    await initGitRepo(repo)
    await Bun.write(join(repo, "make.ts"), EDITS_SOURCE)
    const verdict = async () => (await evaluate("Bash", { command: "bun make.ts" }, repo)).decision

    expect(await verdict()).toBe("deny")
    await commitFile(repo, "make.ts", EDITS_SOURCE)
    expect(await verdict()).toBe("quiet")
    await Bun.write(join(repo, "make.ts"), `${EDITS_SOURCE}// changed\n`)
    expect(await verdict()).toBe("deny")
  })
})

describe("a patch tool with an edit list", () => {
  test("denies the run when the list names JS/TS files", async () => {
    const files = { "patch.mjs": PATCH_TOOL, "edits.mjs": editList("/repo/src/app.js") }
    const { decision, message } = await run("bun patch.mjs edits.mjs", files)
    expect(decision).toBe("deny")
    expect(message).toContain("/repo/src/app.js")
  })

  test("allows the run when the list names other files", async () => {
    const files = { "patch.mjs": PATCH_TOOL, "edits.mjs": editList("/repo/docs/notes.md") }
    expect((await run("bun patch.mjs edits.mjs", files)).decision).toBe("quiet")
  })

  test("reads a list saved earlier in the same command", async () => {
    const save = (path: string) => `cat > edits.mjs <<'EOF'\n${editList(path)}EOF\n`
    const files = { "patch.mjs": PATCH_TOOL }
    const verdict = async (path: string) =>
      (await run(`${save(path)}bun patch.mjs edits.mjs`, files)).decision
    expect(await verdict("/repo/src/app.js")).toBe("deny")
    expect(await verdict("/repo/docs/notes.md")).toBe("quiet")
  })

  test("denies a committed tool that is given a new list", async () => {
    const repo = await tmp.create()
    await initGitRepo(repo)
    await commitFile(repo, "patch.mjs", PATCH_TOOL)
    await Bun.write(join(repo, "edits.mjs"), editList("/repo/src/app.js"))
    const command = "bun patch.mjs edits.mjs"
    expect((await evaluate("Bash", { command }, repo)).decision).toBe("deny")
    await commitFile(repo, "edits.mjs", editList("/repo/src/app.js"))
    expect((await evaluate("Bash", { command }, repo)).decision).toBe("quiet")
  })
})

describe("scripts in a heredoc", () => {
  test.each([
    ["bun -", "bun - <<'EOF'"],
    ["node", "node <<'EOF'"],
    ["deno run -", "deno run - <<'EOF'"],
    ["a pipe", "cat <<'EOF' | bun -"],
  ])("denies a script sent to %s", async (_label, start) => {
    expect((await run(`${start}\n${EDITS_SOURCE}EOF`)).decision).toBe("deny")
    expect((await run(`${start}\n${MAKES_REPORT}EOF`)).decision).toBe("quiet")
  })

  test("denies saving and running a script in one command", async () => {
    const command = `cat > /tmp/fix.ts <<'EOF'\n${EDITS_SOURCE}EOF\nbun /tmp/fix.ts`
    expect((await run(command)).decision).toBe("deny")
  })

  test("follows a folder held in a shell variable", async () => {
    const command = `S=/tmp/work\ncat > "$S/fix.ts" <<'EOF'\n${EDITS_SOURCE}EOF\nbun "$S/fix.ts"`
    expect((await run(command)).decision).toBe("deny")
  })

  test("warns when the script is only saved", async () => {
    const command = `cat > /tmp/fix.ts <<'EOF'\n${EDITS_SOURCE}EOF`
    expect((await run(command)).decision).toBe("warn")
  })

  test("ignores a heredoc that is input for another script", async () => {
    const command = `bun report.ts <<'EOF'\n${EDITS_SOURCE}EOF`
    expect((await run(command, { "report.ts": MAKES_REPORT })).decision).toBe("quiet")
  })
})

describe("parseScriptRun", () => {
  test("separates the script from flags and arguments", () => {
    expect(parseScriptRun(["bun", "--preload", "./a.ts", "run", "b.ts", "c"])).toEqual({
      script: "b.ts",
      args: ["c"],
    })
    expect(parseScriptRun(["bun", "run", "build"])).toBeNull()
    expect(parseScriptRun(["git", "status"])).toBeNull()
  })
})
