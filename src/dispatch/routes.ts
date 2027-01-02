import type { DispatchStrategy } from "./types.ts"

export const DISPATCH_ROUTES: Record<string, DispatchStrategy> = {
  preToolUse: "preToolUse",
  preSkillShellCommand: "preSkillShellCommand",
  stop: "blocking",
  postToolUse: "blocking",
  postToolUseFailure: "context",
  sessionStart: "context",
  userPromptSubmit: "context",
  preCompact: "context",
  postCompact: "context",
  permissionRequest: "context",
  notification: "context",
  subagentStart: "context",
  subagentStop: "blocking",
  taskCreated: "context",
  taskCompleted: "context",
  sessionEnd: "blocking",
  preCommit: "blocking",
  commitMsg: "blocking",
  prePush: "blocking",
}
