import { describe, expect, test } from "bun:test"
import { parseValidatedAgentDispatchWireJson } from "../src/dispatch/dispatch-zod-surfaces.ts"
import { PreToolUseStrategy } from "../src/dispatch/preToolUseStrategy.ts"
import { manifest } from "../src/manifest.ts"
import { useTempDir } from "../src/utils/test-utils.ts"
import hook from "./pretooluse-claude-temp-folder.ts"

const tmp = useTempDir("swiz-claude-temp-")
const PROJECT = "/repo"
const PAD = "/private/tmp/claude-501/s/615989718251/scratchpad"
const OUTPUT = "/private/tmp/claude-501/-repo/session/tasks/b1.output"

async function denial(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd = PROJECT
): Promise<string | null> {
  const output = (await hook.run({ tool_name: toolName, tool_input: toolInput, cwd })) as Record<
    string,
    Record<string, string> | undefined
  >
  const result = output.hookSpecificOutput
  return result?.permissionDecision === "deny" ? (result.permissionDecisionReason ?? "") : null
}

const bash = (command: string, cwd?: string) => denial("Bash", { command }, cwd)

describe("file edits in Claude's temp folder", () => {
  test.each(["Write", "Edit", "NotebookEdit"])(
    "%s is blocked there and not in /tmp",
    async (tool) => {
      const key = tool === "NotebookEdit" ? "notebook_path" : "file_path"
      expect(await denial(tool, { [key]: `${PAD}/src/app.ts` })).toContain(`${PAD}/src/app.ts`)
      expect(await denial(tool, { [key]: "/tmp/repo-issue.md" })).toBeNull()
      expect(await denial(tool, { [key]: `${PROJECT}/src/app.ts` })).toBeNull()
    }
  )

  test("both spellings and relative paths are recognised", async () => {
    expect(await denial("Write", { file_path: "/tmp/claude-501/a.ts" })).not.toBeNull()
    expect(await denial("Write", { file_path: "../a.ts" }, `${PAD}/clean/src`)).not.toBeNull()
    expect(await denial("Write", { file_path: "/tmp/claude-notes.md" })).toBeNull()
  })

  test("a patch may delete files there but not add them", async () => {
    const patch = (action: string) =>
      `*** Begin Patch\n*** ${action} File: ${PAD}/a.ts\n*** End Patch`
    expect(await denial("apply_patch", { command: patch("Add") })).not.toBeNull()
    expect(await denial("apply_patch", { command: patch("Delete") })).toBeNull()
  })

  test("the message says where to work instead and how to clean up", async () => {
    const message = await denial("Write", { file_path: `${PAD}/a.ts` })
    expect(message).toContain("Edit the original files in the project")
    expect(message).toContain("/tmp/<project>-<name>")
    expect(message).toContain("trash <path>")
    expect(message).toContain("swiz doctor disk --fix")
  })
})

describe("commands that write or run in Claude's temp folder", () => {
  test.each([
    // Copying a project, in the forms agents have used.
    `mkdir -p ${PAD}/clean`,
    `git archive HEAD src lib | tar -x -C ${PAD}/clean`,
    `C=${PAD}/clean; for d in src lib; do ditto $d $C/$d; done`,
    `A=${PAD}; B=$A/clean; rsync -a src/ "$B/src"`,
    `git clone . ${PAD}/clone`,
    `git worktree add ${PAD}/tree main`,
    `mv src ${PAD}/src`,
    `ln -s node_modules ${PAD}/clean/node_modules`,
    // Writing files.
    `bun test > ${PAD}/test.log 2>&1`,
    `bun test &> ${PAD}/test.log`,
    `echo done >>"${PAD}/push.log"`,
    `echo hi | tee ${PAD}/a.txt`,
    `curl -sS -o ${PAD}/main.js http://127.0.0.1:4173/main.js`,
    `sort -o ${PAD}/a.txt a.txt`,
    `perl -pi -e 's/a/b/' ${PAD}/ask.sh`,
    `cat > ${PAD}/probe.ts <<'EOF'\nconsole.log(1)\nEOF`,
    `bun -e 'await Bun.write("${PAD}/a.json", "{}")'`,
    `python3 - <<'EOF'\nopen("${PAD}/a.js", "w").write("x")\nEOF`,
    // Running programs.
    `bun ${PAD}/probe.ts`,
    `${PAD}/run.sh`,
    `zsh ${PAD}/views.sh open`,
    `N=${PAD}/node; bun $N/send.ts a=src/a.js`,
    `pnpm --dir ${PAD}/clean build`,
    `pnpm --dir=${PAD}/clean build`,
    `cd ${PAD}/clean && pnpm build`,
    `cd /private/tmp && bun claude-501/a.ts`,
    `bash -c "bun ${PAD}/probe.ts"`,
    `echo "$(bun ${PAD}/probe.ts)"`,
    `timeout 60 bun ${PAD}/probe.ts`,
    `for f in ${PAD}/*.ts; do bun "$f"; done`,
    `find ${PAD} -name '*.ts' -exec bun {} \\;`,
    `find ${PAD} -name '*.ts' -exec cat {} \\; -exec bun {} \\;`,
    `BUN_OPTIONS="--preload ${PAD}/low.ts" bun test`,
    `git -C ${PAD}/clean commit -m "fix: copy"`,
  ])("blocks %s", async (command) => {
    expect(await bash(command)).toContain("Do not write or run anything in Claude's temp folder")
  })

  test("a command started inside the folder is blocked unless it reads or cleans", async () => {
    expect(await bash("pnpm build", `${PAD}/clean`)).not.toBeNull()
    expect(await bash("./run.sh", PAD)).not.toBeNull()
    expect(await bash("ls -la", `${PAD}/clean`)).toBeNull()
    expect(await bash("trash clean", PAD)).toBeNull()
    expect(await bash("pnpm build")).toBeNull()
  })
})

describe("commands that stay available", () => {
  test.each([
    // Cleaning up.
    `trash ${PAD}/clean`,
    `rm -rf ${PAD}/clean`,
    `[[ -e ${PAD}/clean ]] && trash ${PAD}/clean`,
    `for d in ${PAD}/*; do trash "$d"; done`,
    `S=${PAD}/head; unlink "$S/node_modules" && find "$S" -type l | head -5 && trash "$S"`,
    `find ${PAD} -name node_modules -prune -exec trash {} +`,
    `find ${PAD} -type f -mmin +360 -delete`,
    `chmod -R u+w ${PAD}/clean`,
    `pkill -f ${PAD}/server.ts`,
    `git worktree remove --force ${PAD}/tree`,
    "swiz doctor disk --fix",
    // Moving work out.
    `mv ${PAD}/notes.md docs/notes.md`,
    `ditto ${PAD}/new/a.js src/a.js`,
    `mv ${PAD}/clean ~/.Trash/`,
    // Reading, including the output of background commands.
    `ls -la ${PAD}`,
    `du -sh ${PAD}/* 2>/dev/null | sort -rh`,
    `tail -40 ${OUTPUT}`,
    `F=${OUTPUT}; rg -n 'fail' "$F" | cut -c1-200`,
    `until rg -q '^exit' ${OUTPUT}; do sleep 2; done`,
    `timeout 100 bash -c "until rg -q '^exit' ${OUTPUT}; do sleep 2; done"`,
    `jq -r .name ${PAD}/a.json > /tmp/repo-names.txt`,
    `diff -r ${PAD}/clean/src src`,
    `git -C ${PAD}/clean status --short`,
    `python3 -c "import json; print(json.load(open('${OUTPUT}')))"`,
    `bun scripts/summary.ts < ${OUTPUT}`,
    // Naming the folder in text.
    `git commit -m "fix: keep work out of ${PAD}"`,
    `gh issue comment 1 --body "It wrote to ${PAD}"`,
    `cat > /tmp/repo-issue.md <<'EOF'\nIt ran mkdir ${PAD}/x\nEOF`,
    // Other temporary folders.
    "bun test > /tmp/repo-test.log 2>&1",
    "bun /tmp/repo-probe.ts",
  ])("allows %s", async (command) => {
    expect(await bash(command)).toBeNull()
  })
})

describe("dispatch", () => {
  async function dispatch(tool_name: string, tool_input: Record<string, string>) {
    const cwd = await tmp.create()
    const payload = { tool_name, tool_input, cwd, session_id: "claude-temp-test" }
    const response = await new PreToolUseStrategy().execute({
      canonicalEvent: "preToolUse",
      hookEventName: "PreToolUse",
      agentId: "claude",
      cwd,
      enrichedPayloadStr: JSON.stringify(payload),
      filteredGroups: [{ event: "preToolUse", matcher: hook.matcher, hooks: [{ hook }] }],
    })
    return parseValidatedAgentDispatchWireJson(response, "preToolUse", "PreToolUse", "claude")
      .hookSpecificOutput?.permissionDecision
  }

  /** Dispatch turns most refused edits into advice, which would let the write through. */
  test("a refused edit stays refused", async () => {
    expect(await dispatch("Write", { file_path: `${PAD}/a.ts`, content: "1" })).toBe("deny")
    expect(await dispatch("Write", { file_path: "/tmp/a.md", content: "1" })).not.toBe("deny")
  })

  test("a refused command stays refused", async () => {
    expect(await dispatch("Bash", { command: `bun ${PAD}/a.ts` })).toBe("deny")
    expect(await dispatch("Bash", { command: `trash ${PAD}/a.ts` })).not.toBe("deny")
  })

  test("the hook is registered for edits and commands", () => {
    const group = manifest.find(({ hooks }) =>
      hooks.some((entry) => "hook" in entry && entry.hook === hook)
    )
    expect(group?.matcher).toBe("Edit|Write|NotebookEdit|Bash")
  })
})
