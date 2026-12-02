#!/usr/bin/env bun

/**
 * Reading uncommitted work is not evidence of authorship or intent to take ownership.
 * Report unattributed dirty reads so the agent can establish ownership explicitly.
 *
 * Positive evidence only: files another session edited or claimed, files this session disowned,
 * and clean files need no advisory. This hook never mutates ownership.
 */

import { relative, resolve } from "node:path"
import { git } from "../src/git-helpers.ts"
import {
  buildContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
} from "../src/SwizHook.ts"
import type { PostToolHookInput } from "../src/schemas.ts"
import { canonicalClaimPath } from "../src/session-file-claims.ts"
import { getFileReadTargets } from "../src/tool-matchers.ts"
import { readDisownedPaths } from "../src/utils/session-file-disowns.ts"
import { resolveSessionFileOwnershipResult } from "../src/utils/session-file-ownership.ts"

/** Canonical absolute paths with uncommitted changes (modified, staged or untracked). */
export async function dirtyPaths(cwd: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return []
  const root = (await git(["rev-parse", "--show-toplevel"], cwd)).trim()
  if (!root) return []
  const pathspec = ["--", ...paths.map((path) => relative(root, path))]
  // Name-only lists, not porcelain status: `git()` trims output, which would eat the
  // significant leading space of an unstaged ` M path` entry.
  const lists = await Promise.all([
    git(["diff", "--name-only", "-z", ...pathspec], root),
    git(["diff", "--cached", "--name-only", "-z", ...pathspec], root),
    git(["ls-files", "--others", "--exclude-standard", "-z", ...pathspec], root),
  ])
  const dirty = new Set(
    lists
      .flatMap((list) => list.split("\0"))
      .filter(Boolean)
      .map((file) => canonicalClaimPath(resolve(root, file)))
  )
  return paths.filter((path) => dirty.has(path))
}

async function unownedDirtyReads(input: PostToolHookInput, cwd: string, sessionId: string) {
  const targets = getFileReadTargets(input.tool_name, input.tool_input ?? {})
  if (targets.length === 0) return []
  const absolute = [...new Set(targets.map((path) => canonicalClaimPath(resolve(cwd, path))))]
  const dirty = await dirtyPaths(cwd, absolute)
  if (dirty.length === 0) return []
  const result = await resolveSessionFileOwnershipResult(cwd, sessionId, dirty)
  if (!result.known || result.ownership.unattributed.length === 0) return []
  const disowned = await readDisownedPaths(input.transcript_path, cwd)
  return result.ownership.unattributed.filter((path) => !disowned.has(path))
}

export async function evaluatePosttooluseReadClaims(
  input: PostToolHookInput
): Promise<SwizHookOutput> {
  const sessionId = input.session_id
  if (!sessionId) return {}
  const cwd = input.cwd ?? process.cwd()
  try {
    const unowned = await unownedDirtyReads(input, cwd, sessionId)
    if (unowned.length === 0) return {}
    const list = unowned.map((path) => relative(cwd, path)).join(", ")
    return buildContextHookOutput(
      "PostToolUse",
      `Read ${unowned.length} unowned file(s) with uncommitted changes: ${list}. ` +
        "Reading a file does not establish ownership. Check the diff and coordinate with active sessions before editing. " +
        'Use FileOwnership action "claim" only when taking responsibility for the work; read-only reviewers leave it unclaimed.',
      { rephrase: false }
    )
  } catch {
    return {}
  }
}

const hook: SwizHook<PostToolHookInput> = {
  name: "posttooluse-read-claims",
  event: "postToolUse",
  timeout: 10,
  run: evaluatePosttooluseReadClaims,
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
