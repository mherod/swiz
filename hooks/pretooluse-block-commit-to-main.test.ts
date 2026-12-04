// noinspection GrazieInspectionRunner

import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reserveGhCall, setGhCallWindowForTests } from "../src/gh-call-window.ts"
import {
  githubIdentityShellFixture,
  writeGithubFetchPreload,
} from "../src/utils/github-auth-fixture.ts"
import { createTestRepo } from "../src/utils/test-utils.ts"

// Use the currently running Bun binary rather than resolving via PATH, which
// can accidentally pick up the npm `bun` shim (requires postinstall).
const BUN_EXE = process.execPath
const WORKSPACE_ROOT = process.cwd()

async function createFakeGhBin(currentUser: string): Promise<string> {
  const fakeBin = await mkdtemp(join(tmpdir(), "pretooluse-block-commit-gh-"))
  const ghPath = join(fakeBin, "gh")
  await writeFile(
    ghPath,
    `#!/bin/sh
${githubIdentityShellFixture(currentUser)}
if [ "$1" = "api" ] && echo " $* " | grep -q ' user '; then
  echo "${currentUser}"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  echo "[]"
  exit 0
fi
if [ "$1" = "api" ]; then
  echo "[]"
  exit 0
fi
echo ""
exit 0
`
  )
  await chmod(ghPath, 0o755)
  await writeGithubFetchPreload(fakeBin, currentUser)
  return fakeBin
}

// PROCESS_CONTRACT_TEST: verify the standalone hook's stdout decision with its own repository and quota.
async function runHook(
  cwd: string,
  command: string,
  pathOverride?: string
): Promise<{ raw: string; parsed: Record<string, any> | null; decision?: string }> {
  const payload = JSON.stringify({
    tool_name: "Bash",
    tool_input: { command, cwd },
    cwd,
  })

  const env = {
    ...process.env,
    HOME: cwd,
    ...(pathOverride
      ? { PATH: `${pathOverride}:${process.env.PATH ?? ""}`, GH_CONFIG_DIR: pathOverride }
      : {}),
  }
  const preload = pathOverride ? ["--preload", join(pathOverride, "github-fetch-fixture.ts")] : []
  const proc = Bun.spawn([BUN_EXE, ...preload, "hooks/pretooluse-block-commit-to-main.ts"], {
    cwd: WORKSPACE_ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  })
  await proc.stdin.write(payload)
  await proc.stdin.end()
  const raw = (await new Response(proc.stdout).text()).trim()
  const stderr = (await new Response(proc.stderr).text()).trim()
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`hook exited with ${exitCode}: ${stderr || "(no stderr)"}`)
  }
  if (!raw) return { raw, parsed: null }
  const parsed = JSON.parse(raw) as Record<string, any>
  const hso = parsed.hookSpecificOutput as Record<string, any> | undefined
  const decision =
    (hso?.permissionDecision as string | undefined) ??
    (parsed.decision as string | undefined) ??
    // Codex strips explicit allow decisions from PreToolUse output. In subprocess
    // tests, any parsed non-deny/non-block envelope from this PreToolUse hook still represents allow.
    "allow"
  return { raw, parsed, decision }
}

describe("pretooluse-block-commit-to-main", () => {
  test("silently denies the commit when its collaboration check exhausts the shared allowance", async () => {
    const repo = await createTestRepo("https://github.com/acme/repo.git")
    const fakeBin = await createFakeGhBin("mherod")
    try {
      setGhCallWindowForTests(join(repo, ".cache", "swiz", "gh-calls.db"))
      for (let i = 0; i < 100; i++) reserveGhCall()
      const result = await runHook(repo, 'git commit -m "test"', fakeBin)
      expect(result.parsed).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "" },
      })
      expect(result.parsed?.systemMessage).toBeUndefined()
      expect(result.parsed?.reason ?? "").toBe("")
    } finally {
      setGhCallWindowForTests(":memory:")
      await Promise.all([
        rm(repo, { recursive: true, force: true }),
        rm(fakeBin, { recursive: true, force: true }),
      ])
    }
  })

  test("blocks git commit on default branch in collaborative repo", async () => {
    const repo = await createTestRepo("https://github.com/acme/repo.git")
    const fakeBin = await createFakeGhBin("mherod")
    try {
      const result = await runHook(repo, 'git commit -m "test"', fakeBin)
      expect(result.parsed).not.toBeNull()
      const hso = result.parsed?.hookSpecificOutput as Record<string, any>
      expect(hso.permissionDecision).toBe("deny")
      expect(String(hso.permissionDecisionReason ?? "")).toContain(
        "Committing directly to 'main' is blocked"
      )
    } finally {
      await Promise.all([
        rm(repo, { recursive: true, force: true }),
        rm(fakeBin, { recursive: true, force: true }),
      ])
    }
  })

  test("allows git commit on default branch in solo repo", async () => {
    const repo = await createTestRepo("https://github.com/mherod/repo.git")
    const fakeBin = await createFakeGhBin("mherod")
    try {
      const result = await runHook(repo, 'git commit -m "test"', fakeBin)
      expect(result.decision).toBe("allow")
    } finally {
      await Promise.all([
        rm(repo, { recursive: true, force: true }),
        rm(fakeBin, { recursive: true, force: true }),
      ])
    }
  })

  test("allows git commit on feature branch in collaborative repo", async () => {
    const repo = await createTestRepo("https://github.com/acme/repo.git")
    const fakeBin = await createFakeGhBin("mherod")
    await Bun.spawn(["git", "checkout", "-b", "feat/test"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    }).exited
    try {
      const result = await runHook(repo, 'git commit -m "test"', fakeBin)
      expect(result.decision).toBe("allow")
    } finally {
      await Promise.all([
        rm(repo, { recursive: true, force: true }),
        rm(fakeBin, { recursive: true, force: true }),
      ])
    }
  })
})
