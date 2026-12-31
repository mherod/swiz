import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseValidatedAgentDispatchWireJson } from "../src/dispatch/dispatch-zod-surfaces.ts"
import {
  PreToolUseStrategy,
  resolveFileEditDenyDowngrade,
} from "../src/dispatch/preToolUseStrategy.ts"
import { getHomeDir } from "../src/home.ts"
import { commitFile, useTempDir } from "../src/utils/test-utils.ts"
import { collectBlockedToolUseIds } from "../src/utils/transcript.ts"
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

async function evaluate(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd = "/repo",
  sessionLines: string[] = []
): Promise<Verdict> {
  const output = await hook.run({
    tool_name: toolName,
    tool_input: toolInput,
    cwd,
    _transcriptSummary: { toolNames: [], sessionLines },
  })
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
    expect(message).toContain("locks these files")
  })

  test.each(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"])(
    "checks a .%s script",
    async (extension) => {
      expect((await save(`/repo/fix.${extension}`, EDITS_SOURCE)).decision).toBe("warn")
    }
  )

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

  test("denies a source writer even after it is committed", async () => {
    const repo = await tmp.create()
    await initGitRepo(repo)
    await Bun.write(join(repo, "make.ts"), EDITS_SOURCE)
    const verdict = async () => (await evaluate("Bash", { command: "bun make.ts" }, repo)).decision

    expect(await verdict()).toBe("deny")
    await commitFile(repo, "make.ts", EDITS_SOURCE)
    expect(await verdict()).toBe("deny")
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

  test("allows the run when the list names new files of other types", async () => {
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

  test("denies a committed tool even when its edit list is committed too", async () => {
    const repo = await tmp.create()
    await initGitRepo(repo)
    await commitFile(repo, "patch.mjs", PATCH_TOOL)
    await Bun.write(join(repo, "edits.mjs"), editList("/repo/src/app.js"))
    const command = "bun patch.mjs edits.mjs"
    expect((await evaluate("Bash", { command }, repo)).decision).toBe("deny")
    await commitFile(repo, "edits.mjs", editList("/repo/src/app.js"))
    expect((await evaluate("Bash", { command }, repo)).decision).toBe("deny")
  })
})

const IMPORTER = "scripts/import-infill.mjs"
const OUTPUT = "src/infill-data.js"
const JSON_OUTPUT = "src/infill-data.json"
const HEADER = `// Map contributors. Generated by ${IMPORTER}.`
const moduleText = `${HEADER}\nexport default {"buildings":[]};\n`
const importer = (target: string) => `import { readFileSync, writeFileSync } from "node:fs"
const data = JSON.parse(readFileSync("work/data.json", "utf8"))
writeFileSync(
  "${target}",
  "export default " + JSON.stringify(data)
)`

function patch(path: string, body: string): string {
  return `*** Begin Patch\n*** Update File: ${path}\n@@\n${body}\n*** End Patch`
}

describe("generated source destinations", () => {
  test.each(["edit-protected", "skill-active"])(
    "delivers a hard denial to Codex in %s mode",
    async (mode) => {
      const cwd = await tmp.create()
      await Bun.write(join(cwd, IMPORTER), importer(OUTPUT))
      await Bun.write(join(cwd, OUTPUT), moduleText)
      const skill = mode === "skill-active"
      const payload = {
        cwd,
        tool_name: "apply_patch",
        tool_input: {
          command: patch(OUTPUT, '-export default {"buildings":[]};\n+export default {};'),
        },
        _currentSessionToolUsage: {
          toolNames: skill ? ["Skill"] : [],
          skillInvocations: skill ? ["commit"] : [],
          events: skill
            ? [
                {
                  kind: "skill",
                  value: "commit",
                  turnIndex: 1,
                  timestamp: new Date().toISOString(),
                },
              ]
            : [],
        },
      }
      expect(await resolveFileEditDenyDowngrade(payload, cwd)).toBe(mode)
      const response = await new PreToolUseStrategy().execute({
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        agentId: "codex",
        cwd,
        enrichedPayloadStr: JSON.stringify(payload),
        filteredGroups: [{ event: "preToolUse", matcher: hook.matcher, hooks: [{ hook }] }],
      })
      const wire = parseValidatedAgentDispatchWireJson(
        response,
        "preToolUse",
        "PreToolUse",
        "codex"
      )
      expect(wire.hookSpecificOutput?.permissionDecision).toBe("deny")
      expect(wire.hookSpecificOutput?.permissionDecisionReason).toContain(OUTPUT)
    }
  )

  test("checks the importer's output, even through the package launcher and a trailing diff", async () => {
    const repo = await tmp.create()
    await initGitRepo(repo)
    const command = `pnpm exec bun ${IMPORTER}; git diff --numstat -- ${OUTPUT}`
    await commitFile(repo, IMPORTER, importer(`/repo/${OUTPUT}`))
    const blocked = await evaluate("Bash", { command }, repo)
    expect(blocked.decision).toBe("deny")
    expect(blocked.message).toContain(OUTPUT)
    expect(blocked.message).toContain(".json")
    expect(blocked.message).toContain("patch")
    await Bun.write(join(repo, IMPORTER), importer(`/repo/${JSON_OUTPUT}`))
    expect((await evaluate("Bash", { command }, repo)).decision).toBe("quiet")
  })

  test("blocks a computed replacement even when it removes the generator header", async () => {
    const cwd = await tmp.create()
    await Bun.write(join(cwd, IMPORTER), importer(OUTPUT))
    await Bun.write(join(cwd, OUTPUT), moduleText)
    const body = `-${HEADER}\n-export default {"buildings":[]};\n+export default {"buildings":[{"id":1}]};`
    const command = patch("src/other.js", `+// change\n*** Update File: ${OUTPUT}\n@@\n${body}`)
    const blocked = await evaluate("apply_patch", { command }, cwd)
    expect(blocked.decision).toBe("deny")
    expect(blocked.message).toContain(OUTPUT)
    expect(blocked.message).toContain(IMPORTER)
    expect(blocked.message).toContain(".json")
    expect(
      (await evaluate("Write", { file_path: OUTPUT, content: "export {}" }, cwd)).decision
    ).toBe("deny")
    const edit = { file_path: join(cwd, OUTPUT), old_string: "[]", new_string: "[1]" }
    expect((await evaluate("Edit", edit, cwd)).decision).toBe("deny")
  })

  test("verifies the generator and destination before denying a new file", async () => {
    const cwd = await tmp.create()
    const add = (path: string) =>
      evaluate(
        "functions.apply_patch",
        {
          input: `*** Begin Patch\n*** Add File: ${path}\n+${HEADER}\n+export default {};\n*** End Patch`,
        },
        cwd
      )
    expect((await add(OUTPUT)).decision).toBe("quiet")
    await Bun.write(join(cwd, IMPORTER), importer(OUTPUT))
    expect((await add(OUTPUT)).decision).toBe("deny")
    expect((await add("src/other.js")).decision).toBe("quiet")
    expect((await add(JSON_OUTPUT)).decision).toBe("quiet")
    await Bun.write(join(cwd, IMPORTER), importer(JSON_OUTPUT))
    expect((await add(OUTPUT)).decision).toBe("quiet")
  })

  test("does not trust a generator outside the project or an invalid path in a comment", async () => {
    const dir = await tmp.create()
    const cwd = join(dir, "project")
    const file = join(cwd, OUTPUT)
    await Bun.write(join(dir, IMPORTER), importer(file))
    await Bun.write(join(cwd, IMPORTER), importer(OUTPUT))
    for (const generator of [`../${IMPORTER}`, `${IMPORTER}/missing.js`]) {
      await Bun.write(file, `// Generated by ${generator}\nexport default {}\n`)
      const result = await evaluate("apply_patch", { patch: patch(OUTPUT, "-old\n+new") }, cwd)
      expect(result.decision).toBe("quiet")
    }
  })

  test("honors cmd and workdir when invoked directly as a Codex shell hook", async () => {
    const workdir = await tmp.create()
    await Bun.write(join(workdir, IMPORTER), importer(`/repo/${OUTPUT}`))
    const result = await evaluate("exec_command", { cmd: `bun ${IMPORTER}`, workdir })
    expect(result.decision).toBe("deny")
  })
})

describe("patches after a denied source write", () => {
  const apply = (path: string, lines: string[]) =>
    evaluate("apply_patch", { command: patch(path, "-old\n+new") }, "/repo", lines)

  test("recognizes a Codex wait result, scoped to the current turn and exact target", async () => {
    const denial = await run("bun edit.ts", { "edit.ts": importer(`/repo/${OUTPUT}`) })
    const denied = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "wait-id",
        output: [
          { type: "input_text", text: "Script failed\n" },
          {
            type: "input_text",
            text: `Script error:\nCommand blocked by PreToolUse hook: ${denial.message}`,
          },
        ],
      },
    })
    const locked = await apply("src/../src/infill-data.js", [denied])
    expect(locked.decision).toBe("deny")
    for (const { message } of [denial, locked]) {
      expect(message).toContain("will also refuse these files until the user's next message")
      expect(message).toContain("asking them to reply")
      expect(message).not.toContain("Do not try to stop again")
      const result = { type: "tool_result", tool_use_id: "refused", content: message }
      const line = JSON.stringify({ type: "user", message: { content: [result] } })
      expect([...collectBlockedToolUseIds([line])]).toEqual(["refused"])
    }
    expect((await apply("other/infill-data.js", [denied])).decision).toBe("quiet")
    expect((await apply(JSON_OUTPUT, [denied])).decision).toBe("quiet")
    const next = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "Next" },
    })
    expect((await apply(OUTPUT, [denied, next])).decision).toBe("quiet")
    expect(
      (await apply(OUTPUT, [denied.replace("Command blocked by PreToolUse hook:", "stdout:")]))
        .decision
    ).toBe("quiet")
  })

  test("matches home-relative paths as displayed by Swiz in a direct Codex failure", async () => {
    const denied = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "exec-id",
        output:
          "Script failed\nWall time 0.0 seconds\nOutput:\nScript error:\n" +
          "Command blocked by PreToolUse hook: Do not run scripts that write JavaScript or TypeScript files.\n" +
          `Detected in writer.ts:\n  • Bun.file().write(...) → ~/example project/${OUTPUT}\n`,
      },
    })
    const file = join(getHomeDir(), "example project", OUTPUT)
    expect((await apply(file, [denied])).decision).toBe("deny")
    expect((await apply(OUTPUT, [denied])).decision).toBe("quiet")
  })

  test("accepts only genuine Claude error results, including relative targets from older denials", async () => {
    const message =
      "PreToolUse:Bash hook error: Do not run scripts that write JavaScript or TypeScript files.\n\n" +
      `Detected in ${IMPORTER}:\n  • writeFileSync(...) → ${OUTPUT}\n`
    const result = (isError: boolean) =>
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "id", is_error: isError, content: message },
          ],
        },
      })
    expect((await apply(OUTPUT, [result(true)])).decision).toBe("deny")
    expect((await apply(OUTPUT, [result(false)])).decision).toBe("quiet")
    expect(
      (await apply(OUTPUT, [JSON.stringify({ type: "assistant", message: { content: message } })]))
        .decision
    ).toBe("quiet")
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

/** A real project, because temporary folders are exempt. The hook never runs these scripts. */
const PROJECT = join(import.meta.dir, "..")
const README = join(PROJECT, "README.md")
const NEW_FILE = join(PROJECT, "docs/not-in-the-project.md")
const inProject = (command: string) => evaluate("Bash", { command }, PROJECT)
const heredoc = (start: string, body: string) => `${start} <<'EOF'\n${body}\nEOF`

describe("changing a file that is already in the project", () => {
  test("denies a script that is saved and run in one command", async () => {
    const script = (path: string) =>
      [
        `const path = "${path}"`,
        "let text = await Bun.file(path).text()",
        `text = text.replace("185 hooks", "186 hooks")`,
        "await Bun.write(path, text)",
      ].join("\n")
    const command = (path: string) =>
      `${heredoc("cat > /tmp/readme-edit.ts", script(path))}\nbun /tmp/readme-edit.ts`

    const { decision, message } = await inProject(command(README))
    expect(decision).toBe("deny")
    expect(message).toContain(README)
    expect(message).toContain("Edit tool")
    // Unlike JS/TS source, the file stays open to the edit tools.
    expect(message).not.toContain("until the user's next message")
    expect((await inProject(command(NEW_FILE))).decision).toBe("quiet")
  })

  test.each([
    ["a relative path", `Bun.write("README.md", "x")`],
    ["an unknown folder", `import { root } from "pkg"\nBun.write(join(root, "README.md"), "x")`],
    ["a pattern", `for (const f of new Bun.Glob("docs/*.md").scanSync()) Bun.write(f, "x")`],
    ["a data file", `writeFileSync("package.json", "{}")`],
  ])("recognises %s", async (_label, body) => {
    expect((await inProject(heredoc("bun -", body))).decision).toBe("deny")
  })

  test.each([
    ["a new file", `Bun.write("docs/not-in-the-project.md", "x")`],
    ["a temporary file", `Bun.write("/tmp/README.md", "x")`],
    ["an ignored file", `Bun.write("node_modules/.package-lock.json", "x")`],
    ["a name that is unknown", `Bun.write(\`docs/\${name}.md\`, "x")`],
    ["a file that is only read", `Bun.write("/tmp/a.md", await Bun.file("README.md").text())`],
  ])("allows %s", async (_label, body) => {
    expect((await inProject(heredoc("bun -", body))).decision).toBe("quiet")
  })

  test("allows a committed generator, unless its edit list is not committed", async () => {
    // It rewrites the committed plugins/swiz-core/hooks/*.json files.
    const generator = "scripts/build-plugin-hooks.ts"
    expect((await inProject(`bun ${generator}`)).decision).toBe("quiet")

    const repo = await tmp.create()
    await initGitRepo(repo)
    await commitFile(repo, "patch.mjs", PATCH_TOOL)
    await Bun.write(join(repo, "edits.mjs"), editList(README))
    const verdict = async () =>
      (await evaluate("Bash", { command: "bun patch.mjs edits.mjs" }, repo)).decision
    expect(await verdict()).toBe("deny")
    await commitFile(repo, "edits.mjs", editList(README))
    expect(await verdict()).toBe("quiet")
  })

  test("warns when such a script is saved", async () => {
    const { decision, message } = await save("/tmp/fix.ts", `await Bun.write("${README}", "x")`)
    expect(decision).toBe("warn")
    expect(message).toContain(README)
    expect(message).not.toContain("locks these files")
    expect((await save("/tmp/fix.py", `open("${README}", "w").write("x")`)).decision).toBe("warn")
    expect((await save("/tmp/new.ts", `await Bun.write("${NEW_FILE}", "x")`)).decision).toBe(
      "quiet"
    )
  })
})

describe("Python scripts", () => {
  const edit = `p = "README.md"\ns = open(p).read()\nopen(p, "w").write(s.replace("a", "b"))`
  const report = `s = open("README.md").read()\nopen("/tmp/report.txt", "w").write(s)`

  test.each(["python3 -", "python3", "python3.12 -u -", "cat"])(
    "denies a script sent to %s",
    async (runtime) => {
      const start = runtime === "cat" ? "cat <<'EOF' | python3 -" : `${runtime} <<'EOF'`
      expect((await inProject(`${start}\n${edit}\nEOF`)).decision).toBe("deny")
      expect((await inProject(`${start}\n${report}\nEOF`)).decision).toBe("quiet")
    }
  )

  test.each(["python3 /tmp/fix.py", "uv run /tmp/fix.py", "timeout 60 python3 /tmp/fix.py"])(
    "denies `%s`",
    async (command) => {
      const saved = (body: string) => `${heredoc("cat > /tmp/fix.py", body)}\n${command}`
      expect((await inProject(saved(edit))).decision).toBe("deny")
      expect((await inProject(saved(report))).decision).toBe("quiet")
    }
  )

  test("covers JS/TS source without locking it", async () => {
    const source = `open("src/manifest.ts", "w").write("x")`
    const { decision, message } = await inProject(heredoc("python3 -", source))
    expect(decision).toBe("deny")
    expect(message).toContain("not locked")
  })

  test("ignores input for code given with -c", async () => {
    const command = heredoc(`python3 -c "import sys; print(sys.stdin.read())"`, edit)
    expect((await inProject(command)).decision).toBe("quiet")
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
