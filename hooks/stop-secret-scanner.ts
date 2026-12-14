#!/usr/bin/env bun

// Stop hook: Block stop if secrets/credentials detected in recent commits
//
// Dual-mode: SwizStopHook for inline dispatch + subprocess via runSwizHookAsMain.

import { git } from "../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizStopHook } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { type StopHookInput, stopHookInputSchema } from "../src/schemas.ts"
import { stopActionId, withStopAction } from "../src/stop-actions.ts"
import { TEST_FILE_RE } from "../src/utils/git-utils.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"

const PRIVATE_KEY_RE = /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY/i
const TOKEN_RE =
  /AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{36}|ghs_[a-zA-Z0-9]{36}|xox[baprs]-[0-9A-Za-z]{10,}|sk-[a-zA-Z0-9]{32,}|sk_live_[a-zA-Z0-9]{24,}|rk_live_[a-zA-Z0-9]{24,}/i
const GENERIC_SECRET_RE =
  /(api_?key|api_?secret|auth_?token|access_?token|secret_?key|private_?key|password|passwd|client_?secret)\s*[:=]\s*["'][^"']{8,}["']/i
const GENERIC_EXCLUDE_RE =
  /example|placeholder|your[_-]|<.*>|xxxx|test|fake|dummy|["'](?:mock|demo)-password["']|replace|env\.|not-needed/i

function isSecretLine(line: string): boolean {
  if (PRIVATE_KEY_RE.test(line)) return true
  if (TOKEN_RE.test(line)) return true
  return GENERIC_SECRET_RE.test(line) && !GENERIC_EXCLUDE_RE.test(line)
}

function nextDiffLine(previous: number, line: string): number {
  const hunk = line.match(/^@@ -[\d,]+ \+(\d+)/)
  if (hunk) return Number(hunk[1]) - 1
  return /^[ +]/.test(line) ? previous + 1 : previous
}

/** Only return locations. Neither the agent nor diagnostic logs need the matched value. */
export function scanDiffForSecrets(diff: string, limit = 10): string[] {
  const findings: string[] = []
  let currentFile = "diff"
  let newLine = 0
  for (const line of diff.split("\n")) {
    const file = line.match(/^\+\+\+ "?b\/(.+?)"?\s*$/)?.[1]
    if (file) {
      currentFile = file
      newLine = 0
      continue
    }
    if (TEST_FILE_RE.test(currentFile)) continue
    newLine = nextDiffLine(newLine, line)
    if (!line.startsWith("+") || line.startsWith("+++")) continue
    if (isSecretLine(line)) findings.push(`${currentFile}:${newLine}`)
    if (findings.length >= limit) break
  }
  return findings
}

async function findSecretFindings(cwd: string): Promise<string[]> {
  const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
  const base = (await git(["rev-parse", "--verify", "HEAD~10"], cwd)) || GIT_EMPTY_TREE
  const diff = await git(["diff", `${base}..HEAD`], cwd)
  if (!diff) return []
  return scanDiffForSecrets(diff)
}

export async function evaluateStopSecretScanner(input: StopHookInput): Promise<SwizHookOutput> {
  const parsed = stopHookInputSchema.parse(input)
  const cwd = parsed.cwd ?? process.cwd()

  if (!(await isGitRepoForHookPayload(parsed, cwd))) return {}

  const findings = await findSecretFindings(cwd)
  const first = findings[0]
  if (!first) return {}
  const instruction = "Inspect the match and remove any exposed secret before publishing."
  const examples = 'For fixtures use password = "mock-password" or password = "demo-password".'
  return withStopAction(
    blockStopObj(
      `Potential secrets detected in recent commits. ${examples}\n${findings.join("\n")}\n${instruction}`
    ),
    {
      id: stopActionId(cwd, "secret", first),
      kind: "security",
      title: "Review the potential secret",
      reason: `Recent commits contain a potential secret at ${first}.`,
      instruction,
      doneWhen: "The secret scan passes.",
    }
  )
}

const stopSecretScanner: SwizStopHook = {
  name: "stop-secret-scanner",
  event: "stop",
  timeout: 10,

  run(input) {
    return evaluateStopSecretScanner(input)
  },
}

export default stopSecretScanner

if (import.meta.main) {
  await runSwizHookAsMain(stopSecretScanner)
}
