#!/usr/bin/env bun

import type { IssueStore } from "../src/issue-store.ts"
import {
  buildContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
  type SwizHookRunContext,
} from "../src/SwizHook.ts"
import type { ToolHookInput } from "../src/schemas.ts"
import {
  captureEditSnapshot,
  type EditObservationIdentity,
  editContinuationInput,
  editObservationIdentity,
  explicitEditTargets,
  isObservedEditCall,
  SESSION_EDIT_OBSERVATION_MATCHER,
} from "../src/session-edit-snapshot.ts"

async function beginObservation(
  store: IssueStore,
  identity: EditObservationIdentity,
  input: ToolHookInput,
  context?: SwizHookRunContext
): Promise<void> {
  const { cwd, project, session, tool } = identity
  const continuation = editContinuationInput(input)
  const signal = context?.signal
  const observations = store.editObservations
  if (
    continuation &&
    (await observations.retryBusy(() => observations.pending(project, session, continuation), {
      signal,
    }))
  )
    return
  if (signal?.aborted) return
  const startedAt = Date.now()
  if (
    !(await observations.retryBusy(() => observations.begin(project, session, tool, startedAt), {
      signal,
    }))
  )
    return
  let cleanup: Promise<void> | undefined
  const cancel = () =>
    (cleanup ??= observations.retryBusy(() => observations.cancel(project, session, tool)))
  // Keep this listener after capture: a later sibling denial must cancel the baseline too.
  signal?.addEventListener(
    "abort",
    () => {
      void cancel().catch(() => {})
    },
    { once: true }
  )
  try {
    signal?.throwIfAborted()
    const targets = explicitEditTargets(input)
    const snapshot = await captureEditSnapshot(cwd, targets, {
      targetsOnly: targets.length > 0,
      signal,
    })
    await observations.saveWithRetry(project, session, tool, snapshot, { signal })
  } catch (error) {
    await cancel()
    throw error
  }
}

export async function evaluatePretooluseSessionEdits(
  input: ToolHookInput,
  context?: SwizHookRunContext
): Promise<SwizHookOutput> {
  if (!isObservedEditCall(input)) return {}
  try {
    const identity = editObservationIdentity(input)
    if (!identity) return {}
    const { getIssueStore } = await import("../src/issue-store.ts")
    const store = getIssueStore()
    if (store.isNoOp) throw new Error("Edit history database unavailable")
    await beginObservation(store, identity, input, context)
    return {}
  } catch {
    return buildContextHookOutput(
      "PreToolUse",
      "File edit observation is unavailable for this call; automatic ownership coverage may be incomplete.",
      { rephrase: false }
    )
  }
}

const hook: SwizHook = {
  name: "pretooluse-session-edits",
  event: "preToolUse",
  matcher: SESSION_EDIT_OBSERVATION_MATCHER,
  timeout: 10,
  run: evaluatePretooluseSessionEdits,
}

export default hook
if (import.meta.main) await runSwizHookAsMain(hook)
