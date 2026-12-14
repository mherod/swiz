#!/usr/bin/env bun

import { resolve } from "node:path"
import type { IssueStore } from "../src/issue-store.ts"
import {
  buildContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
  type SwizHookRunContext,
} from "../src/SwizHook.ts"
import { type PostToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import {
  captureEditSnapshot,
  type EditObservationIdentity,
  editContinuationInput,
  editContinuationOutput,
  editObservationIdentity,
  explicitEditTargets,
  failedEditResponse,
  isObservedEditCall,
} from "../src/session-edit-snapshot.ts"
import { extractFileEditTargetPaths, isFileEditTool } from "../src/tool-matchers.ts"
import { recordBranchActivity } from "../src/utils/session-branch-ownership.ts"

export function resolveEditTargets(input: ReturnType<typeof toolHookInputSchema.parse>): string[] {
  if (!isFileEditTool(input.tool_name ?? "")) return []
  return extractFileEditTargetPaths(input.tool_input ?? {})
}

function uncertainOwnership(): SwizHookOutput {
  return buildContextHookOutput(
    "PostToolUse",
    "File edit ownership is uncertain for this call (overlapping sessions or unavailable observation). Inspect the diff before claiming files.",
    { rephrase: false }
  )
}

/** Missing shell observations are not evidence that the call edited files. */
function unavailableOwnership(input: PostToolHookInput): SwizHookOutput {
  return isFileEditTool(input.tool_name ?? "") ? uncertainOwnership() : {}
}

async function recordExplicitEdits(
  input: PostToolHookInput,
  context?: SwizHookRunContext
): Promise<SwizHookOutput> {
  if (failedEditResponse(input)) return {}
  const parsed = toolHookInputSchema.parse(
    typeof input.tool_input === "string"
      ? { ...input, tool_input: { command: input.tool_input } }
      : input
  )
  const files = resolveEditTargets(parsed)
  if (files.length === 0) return {}
  const cwd = parsed.cwd ?? process.cwd()
  const sessionId = parsed.session_id
  if (!sessionId) return uncertainOwnership()
  const [{ getIssueStore }, { canonicalClaimPath, fileClaimProjectKey }] = await Promise.all([
    import("../src/issue-store.ts"),
    import("../src/session-file-claims.ts"),
  ])
  const store = getIssueStore()
  if (store.isNoOp) return uncertainOwnership()
  const projectKey = fileClaimProjectKey(cwd)
  const observedAt = Date.now()
  for (const file of files)
    await store.editObservations.retryBusy(
      () =>
        store.recordSessionEdit(
          projectKey,
          sessionId,
          canonicalClaimPath(resolve(cwd, file)),
          observedAt
        ),
      { signal: context?.signal }
    )
  return {}
}

async function finishObservation(
  store: IssueStore,
  identity: EditObservationIdentity,
  input: PostToolHookInput,
  context?: SwizHookRunContext
): Promise<SwizHookOutput | null> {
  const { cwd, project, session, tool } = identity
  const observations = store.editObservations
  const options = { signal: context?.signal }
  const continuation = editContinuationInput(input)
  const observation = await observations.retryBusy(
    () =>
      (continuation && observations.pending(project, session, continuation)) ||
      observations.get(project, session, tool)
  )
  if (!observation) return null
  if (observation.finished_at !== null) return {}
  let changed: string[] | null
  try {
    options.signal?.throwIfAborted()
    const pending = editContinuationOutput(input.tool_response)
    if (pending) {
      await observations.retryBusy(
        () => observations.pause(project, session, observation.tool_id, pending),
        options
      )
      return {}
    }
    const previousPaths = Object.keys(JSON.parse(observation.snapshot ?? "{}"))
    const targets = explicitEditTargets(input)
    const after = await captureEditSnapshot(cwd, [...previousPaths, ...targets], {
      targetsOnly: targets.length > 0,
      signal: options.signal,
    })
    // Retrying persistence must not make this snapshot newer than a peer's later edit.
    const finishedAt = Date.now()
    changed = await observations.retryBusy(
      () => observations.finish(project, session, observation.tool_id, after, finishedAt),
      options
    )
  } catch (error) {
    await observations.retryBusy(() => observations.abandon(project, session, observation.tool_id))
    throw error
  }
  if (changed !== null) return {}
  return observation.snapshot ? uncertainOwnership() : unavailableOwnership(input)
}

async function recordObservedEdits(
  input: PostToolHookInput,
  context?: SwizHookRunContext
): Promise<SwizHookOutput | null> {
  try {
    const identity = editObservationIdentity(input)
    if (!identity) return null
    const { getIssueStore } = await import("../src/issue-store.ts")
    const store = getIssueStore()
    if (store.isNoOp) return unavailableOwnership(input)
    return await finishObservation(store, identity, input, context)
  } catch {
    return unavailableOwnership(input)
  }
}

export async function evaluatePosttooluseSessionEdits(
  input: PostToolHookInput,
  context?: SwizHookRunContext
): Promise<SwizHookOutput> {
  // Read-only work can keep an existing branch lease live without recording a file edit.
  const observed = isObservedEditCall(input) ? await recordObservedEdits(input, context) : {}
  await recordBranchActivity(input)
  if (observed) return observed
  if (isFileEditTool(input.tool_name ?? "")) {
    try {
      return await recordExplicitEdits(input, context)
    } catch {
      return uncertainOwnership()
    }
  }
  return {}
}

const hook: SwizHook<PostToolHookInput> = {
  name: "posttooluse-session-edits",
  event: "postToolUse",
  timeout: 10,
  // Finishes the edit observation its PreToolUse half began.
  sideEffect: true,
  run: evaluatePosttooluseSessionEdits,
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
