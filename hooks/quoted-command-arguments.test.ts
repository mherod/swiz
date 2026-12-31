import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { SwizToolHook } from "../src/SwizHook.ts"
import { shellInvocations } from "../src/utils/dependency-commands.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import bannedCommands from "./pretooluse-banned-commands.ts"
import inlineWrites, { findInlineScriptWrites } from "./pretooluse-inline-script-write-gate.ts"
import sandbox from "./pretooluse-protect-sandbox.ts"

// Exercise the guards with shell payloads only. None of the commands run.
async function inspect(hook: SwizToolHook, command: string) {
  const result = await hook.run({
    tool_name: "Bash",
    tool_input: { command },
    cwd: join(import.meta.dir, ".."),
  })
  return "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
}

describe("shell data and executable commands (#1076)", () => {
  const report = String.raw`jq -r --arg w "$(jq -r ".[$i] | \"\(.name) (want \(.want))\"" checks.json)" \
  '"\($w) -> \(.hookSpecificOutput.permissionDecision // "allow")"'`
  const nested = `jq -r --arg w "$(jq -r '"a -> b"' checks.json)" '.name'`

  test.each([report, nested, `echo "$(${nested})"`])("allows quoted arrows in %s", async (cmd) => {
    expect((await inspect(bannedCommands, cmd))?.permissionDecision).not.toBe("deny")
  })

  test.each([
    `${report} > README.md`,
    `${nested} >> "README.md"`,
    `echo "$(jq -r '.name' checks.json > README.md)"`,
    `echo "$(${nested} | tee README.md)"`,
  ])("still blocks real output in %s", async (cmd) => {
    expect((await inspect(bannedCommands, cmd))?.permissionDecisionReason).toContain("redirects")
  })

  const write = String.raw`bun -e "await Bun.write(\"README.md\", \"x\")"`
  const example = quotePosixShellArg(write)

  test("unwrapping a subshell preserves closing parentheses inside a quoted script", () => {
    expect(shellInvocations(`(bun -e 'show(value())')`)[0]?.args).toEqual([
      "bun",
      "-e",
      "show(value())",
    ])
  })

  test.each([
    `try "inline README edit" ${example}`,
    `printf '%s' ${example}`,
    `bun fixture.ts -- ${example}`,
    `bun fixture.ts -e 'Bun.write("README.md", "x")'`,
    `printf '%s' bun -e 'Bun.write("README.md", "x")'`,
    `echo ok # ${write}`,
    `cat <<'EOF'\n${write}\nEOF`,
  ])("ignores an inline example in %s", async (cmd) => {
    expect(findInlineScriptWrites(cmd)).toEqual([])
    expect((await inspect(inlineWrites, cmd))?.permissionDecision).toBe("allow")
  })

  test.each([
    write,
    `bash -c ${example}`,
    `sh -c ${example}`,
    `eval ${example}`,
    `env CI=1 /bin/bash -lc ${example}`,
    `bun --cwd . --eval='Bun.write("README.md", "x")'`,
    `echo "$(${write})"`,
    `sh <<'EOF'\n${write}\nEOF`,
    `try ${example} && env CI=1 ${write}`,
    `timeout 5 ${write}`,
    `printf '%s' test | xargs ${write}`,
  ])("blocks an executed project write in %s", async (cmd) => {
    expect(findInlineScriptWrites(cmd)).toContain("Bun.write")
    expect((await inspect(inlineWrites, cmd))?.permissionDecisionReason).toContain("README.md")
  })

  const context = `bun -e 'console.log(process.env.HOME, items.join(","))'`
  const request = "api repos/owner/repo/issues/comments/1 --jq '.body | .[0:160]'"
  const helper = "bun /skills/scripts/gh-for-repo.mjs"

  test.each(["gh", helper, "/skills/scripts/gh-for-repo.mjs", `${helper} --account user`])(
    "treats the literal filter passed to %s as jq data",
    async (launcher) => {
      const result = await inspect(sandbox, `${context}; ${launcher} ${request}`)
      expect(result?.permissionDecision, result?.permissionDecisionReason).not.toBe("deny")
    }
  )

  test.each([
    `${helper} ${request} > "$HOME/.ssh/config"`,
    `${helper} api repos/owner/repo --jq "$HOME/.ssh/config"`,
    `${helper} api repos/owner/repo --jq 'include "~/.ssh/config"; .body'`,
    `bun other.mjs --jq 'join(homedir(), ".ssh/config")'`,
  ])("still inspects hidden paths in %s", async (cmd) => {
    const result = await inspect(sandbox, `${context}; ${cmd}`)
    expect(result?.permissionDecision).toBe("deny")
    expect(result?.permissionDecisionReason).toContain(".ssh/config")
  })
})
