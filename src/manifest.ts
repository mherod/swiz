// Agent-agnostic hook manifest.
// Single source of truth for all hook scripts and event bindings.
// install.ts uses it to generate agent configs; dispatch.ts uses it at runtime.
// Hooks may set `async: true` for concurrent scheduling; optional `asyncMode` chooses
// fire-and-forget (default) vs block-until-complete (sync pipeline). See SwizHookMeta.

import commitMsgScrubCoauthors from "../hooks/commitmsg-scrub-coauthors.ts"
import notificationSpeak from "../hooks/notification-speak.ts"
import permissionrequestInfractionRecord from "../hooks/permissionrequest-infraction-record.ts"
import postcompactTaskRestore from "../hooks/postcompact-task-restore.ts"
import posttooluseActiveSkills from "../hooks/posttooluse-active-skills.ts"
import posttooluseAgentMessageGraph from "../hooks/posttooluse-agent-message-graph.ts"
import posttooluseAutoSteer from "../hooks/posttooluse-auto-steer.ts"
import posttooluseCommitAuthorVerification from "../hooks/posttooluse-commit-author-verification.ts"
import posttooluseDependencySetup from "../hooks/posttooluse-dependency-setup.ts"
import posttooluseDetachedHead from "../hooks/posttooluse-detached-head.ts"
import posttooluseFileTruncationGuard from "../hooks/posttooluse-file-truncation-guard.ts"
import posttoolusGitContext from "../hooks/posttooluse-git-context.ts"
import posttooluseGitTaskAutocomplete from "../hooks/posttooluse-git-task-autocomplete.ts"
import posttooluseGithubIdentity from "../hooks/posttooluse-github-identity.ts"
import posttooluseJbcontextReindex from "../hooks/posttooluse-jbcontext-reindex.ts"
import posttooluseJsonValidation from "../hooks/posttooluse-json-validation.ts"
import posttooluseLastCommitAge from "../hooks/posttooluse-last-commit-age.ts"
import posttooluseMcpChannelTrace from "../hooks/posttooluse-mcp-channel-trace.ts"
import posttooluseMeasureLintTime from "../hooks/posttooluse-measure-lint-time.ts"
import posttooluseMeasureTestTime from "../hooks/posttooluse-measure-test-time.ts"
import posttooluseMemorySize from "../hooks/posttooluse-memory-size.ts"
import posttoolusMidSessionPrompt from "../hooks/posttooluse-mid-session-prompt.ts"
import posttoolusPrChangesContext from "../hooks/posttooluse-pr-changes-context.ts"
import posttoolusPrContext from "../hooks/posttooluse-pr-context.ts"
import posttoolusePrCreateRefine from "../hooks/posttooluse-pr-create-refine.ts"
import posttoolusePrettierTs from "../hooks/posttooluse-prettier-ts.ts"
import posttooluseProcessMemory from "../hooks/posttooluse-process-memory.ts"
import posttoolusePushAutosteerIssue from "../hooks/posttooluse-push-autosteer-issue.ts"
import posttoolusePostPushCooldown from "../hooks/posttooluse-push-cooldown.ts"
import posttooluseReadClaims from "../hooks/posttooluse-read-claims.ts"
import posttooluseSanta from "../hooks/posttooluse-santa.ts"
import posttooluseSessionEdits from "../hooks/posttooluse-session-edits.ts"
import posttoolusSkillSteps from "../hooks/posttooluse-skill-steps.ts"
import posttooluseStateTransition from "../hooks/posttooluse-state-transition.ts"
import posttooluseTaskAdvisor from "../hooks/posttooluse-task-advisor.ts"
import posttooluseTaskCountContext from "../hooks/posttooluse-task-count-context.ts"
import posttooluseTaskOutput from "../hooks/posttooluse-task-output.ts"
import posttooluseTaskSubjectValidation from "../hooks/posttooluse-task-subject-validation.ts"
import {
  taskAuditSyncHook as posttooluseTaskAuditSync,
  taskListSyncHook as posttooluseTaskListSync,
} from "../hooks/posttooluse-task-sync.ts"
import posttooluseTestPairing from "../hooks/posttooluse-test-pairing.ts"
import posttooluseUnansweredPeerMessage from "../hooks/posttooluse-unanswered-peer-message.ts"
import posttoolusUpstreamSyncOnPush from "../hooks/posttooluse-upstream-sync-on-push.ts"
import posttoolusVerifyPush from "../hooks/posttooluse-verify-push.ts"
import posttoolusefailureRetryAdvisor from "../hooks/posttoolusefailure-retry-advisor.ts"
import precommitStagedValidation from "../hooks/precommit-staged-validation.ts"
import precompactSpeak from "../hooks/precompact-speak.ts"
import precompactTaskSnapshot from "../hooks/precompact-task-snapshot.ts"
import preSkillShellCommandPolicy from "../hooks/preskillshellcommand-command-policy.ts"
import pretooluseActiveSkills from "../hooks/pretooluse-active-skills.ts"
import pretooluseApplyDashboardPolishGate from "../hooks/pretooluse-apply-dashboard-polish-gate.ts"
import pretooluseApplyRscGate from "../hooks/pretooluse-apply-rsc-gate.ts"
import pretooluseBannedCommands from "../hooks/pretooluse-banned-commands.ts"
import pretooluseBlockCommitToMain from "../hooks/pretooluse-block-commit-to-main.ts"
import pretooluseBlockPreexistingDismissals from "../hooks/pretooluse-block-preexisting-dismissals.ts"
import pretooluseBlockTasksDirBash from "../hooks/pretooluse-block-tasks-dir-bash.ts"
import pretooluseBlockTasksDirEdit from "../hooks/pretooluse-block-tasks-dir-edit.ts"
import pretooluseBlockTasksDirGlob from "../hooks/pretooluse-block-tasks-dir-glob.ts"
import pretooluseBlockTasksDirRead from "../hooks/pretooluse-block-tasks-dir-read.ts"
import pretoolusBranchIntentGate from "../hooks/pretooluse-branch-intent-gate.ts"
import pretooluseBunApiEnforce from "../hooks/pretooluse-bun-api-enforce.ts"
import pretooluseBunTestConcurrent from "../hooks/pretooluse-bun-test-concurrent.ts"
import pretooluseClaudeMdUpdateMemoryGate from "../hooks/pretooluse-claude-md-update-memory-gate.ts"
import pretooluseClaudeMdWordLimit from "../hooks/pretooluse-claude-md-word-limit.ts"
import pretooluseClaudeTempFolder from "../hooks/pretooluse-claude-temp-folder.ts"
import pretooluseClaudeWordLimit from "../hooks/pretooluse-claude-word-limit.ts"
import pretooluseCollaborateSkillGate from "../hooks/pretooluse-collaborate-skill-gate.ts"
import pretooluseConcurrentSessionEdits from "../hooks/pretooluse-concurrent-session-edits.ts"
import pretooluseDependencySetup from "../hooks/pretooluse-dependency-setup.ts"
import pretooluseDetachedHead from "../hooks/pretooluse-detached-head.ts"
import pretooluseDirtyWorktreeGate from "../hooks/pretooluse-dirty-worktree-gate.ts"
import pretoolusEslintConfigStrength from "../hooks/pretooluse-eslint-config-strength.ts"
import pretooluseGitIndexLock from "../hooks/pretooluse-git-index-lock.ts"
import pretooluseGitFlowIntegrationBaseGate from "../hooks/pretooluse-gitflow-integration-base-gate.ts"
import pretooluseGithubIdentity from "../hooks/pretooluse-github-identity.ts"
import pretooluseGuardianAwareness from "../hooks/pretooluse-guardian-awareness.ts"
import pretooluseInfractionEscalation from "../hooks/pretooluse-infraction-escalation.ts"
import pretooluseInlineScriptWriteGate from "../hooks/pretooluse-inline-script-write-gate.ts"
import pretooluseInstallRegistry from "../hooks/pretooluse-install-registry.ts"
import pretooluseIssueSyncBeforeCheckout from "../hooks/pretooluse-issue-sync-before-checkout.ts"
import pretooluseIssueWorkflowGate from "../hooks/pretooluse-issue-workflow-gate.ts"
import pretoolusJsonValidation from "../hooks/pretooluse-json-validation.ts"
import pretooluseLargeFiles from "../hooks/pretooluse-large-files.ts"
import pretooluseLongSleep from "../hooks/pretooluse-long-sleep.ts"
import pretooluseLowBattery from "../hooks/pretooluse-low-battery.ts"
import pretooluseLowDiskSpace from "../hooks/pretooluse-low-disk-space.ts"
import pretooluseMainBranchScopeGate from "../hooks/pretooluse-main-branch-scope-gate.ts"
import pretoolUseManiOrderValidation from "../hooks/pretooluse-manifest-order-validation.ts"
import pretooluseMeasureLintTime from "../hooks/pretooluse-measure-lint-time.ts"
import pretooluseMeasureTestTime from "../hooks/pretooluse-measure-test-time.ts"
import pretooluseNoCp from "../hooks/pretooluse-no-cp.ts"
import pretoolUseNoDirectDeps from "../hooks/pretooluse-no-direct-deps.ts"
import pretooluseNoGitChecks from "../hooks/pretooluse-no-git-checks.ts"
import pretooluseNoHomePaths from "../hooks/pretooluse-no-home-paths.ts"
import pretooluseNoIssueClose from "../hooks/pretooluse-no-issue-close.ts"
import pretoolusNoLockfileEdit from "../hooks/pretooluse-no-lockfile-edit.ts"
import pretooluseNoMergeConflictComments from "../hooks/pretooluse-no-merge-conflict-comments.ts"
import pretooluseNoMixedToolCalls from "../hooks/pretooluse-no-mixed-tool-calls.ts"
import pretoolusNoNodeModulesEdit from "../hooks/pretooluse-no-node-modules-edit.ts"
import pretooluseNoNpm from "../hooks/pretooluse-no-npm.ts"
import pretooluseNoPhantomTaskCompletion from "../hooks/pretooluse-no-phantom-task-completion.ts"
import pretooluseNoPushWhenInstructed from "../hooks/pretooluse-no-push-when-instructed.ts"
import pretooluseNoReadyToBacklog from "../hooks/pretooluse-no-ready-to-backlog.ts"
import pretoolusNoSecrets from "../hooks/pretooluse-no-secrets.ts"
import pretooluseNoTaskDelegation from "../hooks/pretooluse-no-task-delegation.ts"
import pretooluseOffensiveLanguage from "../hooks/pretooluse-offensive-language.ts"
import pretooluesePeerStagedPathDeletion from "../hooks/pretooluse-peer-staged-path-deletion.ts"
import pretoolusePrAgeGate from "../hooks/pretooluse-pr-age-gate.ts"
import pretoolusePrChangesBranchGuard from "../hooks/pretooluse-pr-changes-branch-guard.ts"
import pretoolusePrCommentReadGate from "../hooks/pretooluse-pr-comment-read-gate.ts"
import pretoolusePrHeadCheckoutGate from "../hooks/pretooluse-pr-head-checkout-gate.ts"
import pretooluseProcessMemory from "../hooks/pretooluse-process-memory.ts"
import pretoolUseProtectSandbox from "../hooks/pretooluse-protect-sandbox.ts"
import pretoolusePprotectStrictMain from "../hooks/pretooluse-protect-strict-main.ts"
import pretoolusePushChecksGate from "../hooks/pretooluse-push-checks-gate.ts"
import pretoolusePushCooldown from "../hooks/pretooluse-push-cooldown.ts"
import pretooluseReadGrepStallGuard from "../hooks/pretooluse-read-grep-stall-guard.ts"
import pretooluseRepeatedLintTest from "../hooks/pretooluse-repeated-lint-test.ts"
import pretooluseRequireConvertToKotlin from "../hooks/pretooluse-require-convert-to-kotlin.ts"
import pretooluseRequirementsGenerateGate from "../hooks/pretooluse-requirements-generate-gate.ts"
import pretooluseSandboxGuidanceConsolidation from "../hooks/pretooluse-sandbox-guidance-consolidation.ts"
import pretooluseSandboxedEdits from "../hooks/pretooluse-sandboxed-edits.ts"
import pretooluseScriptedSourceEdits from "../hooks/pretooluse-scripted-source-edits.ts"
import pretooluseSessionEdits from "../hooks/pretooluse-session-edits.ts"
import pretooluseSkillInvocationGate from "../hooks/pretooluse-skill-invocation-gate.ts"
import pretooluseStaleApprovalGate from "../hooks/pretooluse-stale-approval-gate.ts"
import pretooluseStateGate from "../hooks/pretooluse-state-gate.ts"
import pretooluseStuckState from "../hooks/pretooluse-stuck-state.ts"
import pretooluseTaskGovernance, {
  enforceTaskupdateHook as pretooluseEnforceTaskupdate,
  requireTasksHook as pretooluseRequireTasks,
  taskupdateSchemaHook as pretooluseTaskupdateSchema,
  taskSubjectValidationHook as pretoolusTaskSubjectValidation,
} from "../hooks/pretooluse-task-governance.ts"
import pretooluseTaskoutputTimeout from "../hooks/pretooluse-taskoutput-timeout.ts"
import pretooluseTodoTracker from "../hooks/pretooluse-todo-tracker.ts"
import pretooluseTrunkModeBranchGate from "../hooks/pretooluse-trunk-mode-branch-gate.ts"
import pretooluseTrunkModeWorktree from "../hooks/pretooluse-trunk-mode-worktree.ts"
import pretooluseTrunkModeWorktreeCreation from "../hooks/pretooluse-trunk-mode-worktree-creation.ts"
import pretooluseTsEditStateGate from "../hooks/pretooluse-ts-edit-state-gate.ts"
import pretooluseTsQuality from "../hooks/pretooluse-ts-quality.ts"
import pretooluseUpdateMemoryEnforcement from "../hooks/pretooluse-update-memory-enforcement.ts"
import pretooluseWorkflowPermissionsGate from "../hooks/pretooluse-workflow-permissions-gate.ts"
import sessionstartCompactContext from "../hooks/sessionstart-compact-context.ts"
import sessionstartEnvironmentDetects from "../hooks/sessionstart-environment-detects.ts"
import sessionstartHealthSnapshot from "../hooks/sessionstart-health-snapshot.ts"
import sessionstartJbcontextWarmup from "../hooks/sessionstart-jbcontext-warmup.ts"
import sessionstartMorningStandupPrompt from "../hooks/sessionstart-morning-standup-prompt.ts"
import sessionstartSanta from "../hooks/sessionstart-santa.ts"
import sessionstartSelfHeal from "../hooks/sessionstart-self-heal.ts"
import sessionstartStateContext from "../hooks/sessionstart-state-context.ts"
import sessionstartWebsearchSuggester from "../hooks/sessionstart-websearch-suggester.ts"
import sessionstartWeeklyRetroPrompt from "../hooks/sessionstart-weekly-retro-prompt.ts"
import speakNarrator from "../hooks/speak-narrator.ts"
import stopAutoContinue from "../hooks/stop-auto-continue.ts"
import stopBranchConflicts from "../hooks/stop-branch-conflicts.ts"
import stopCompletionAuditor from "../hooks/stop-completion-auditor.ts"
import stopDependabotPrs from "../hooks/stop-dependabot-prs.ts"
import stopGdprDataModels from "../hooks/stop-gdpr-data-models.ts"
import stopGitStatus from "../hooks/stop-git-status.ts"
import stopIncompleteTasks from "../hooks/stop-incomplete-tasks.ts"
import stopLargeFiles from "../hooks/stop-large-files.ts"
import stopLifecycleTasks from "../hooks/stop-lifecycle-tasks.ts"
import stopLintStaged from "../hooks/stop-lint-staged.ts"
import stopLockfileDrift from "../hooks/stop-lockfile-drift.ts"
import stopMemorySize from "../hooks/stop-memory-size.ts"
import stopMemoryUpdateReminder from "../hooks/stop-memory-update-reminder.ts"
import stopNonDefaultBranch from "../hooks/stop-non-default-branch.ts"
import stopOffensiveLanguage from "../hooks/stop-offensive-language.ts"
import stopPersonalRepoIssues from "../hooks/stop-personal-repo-issues.ts"
import stopPrChangesRequested from "../hooks/stop-pr-changes-requested.ts"
import stopPrDescription from "../hooks/stop-pr-description.ts"
import stopPrFeedback from "../hooks/stop-pr-feedback.ts"
import stopQualityChecks from "../hooks/stop-quality-checks.ts"
import stopRequiredSkills from "../hooks/stop-required-skills.ts"
import stopSecretScanner from "../hooks/stop-secret-scanner.ts"
import stopShipChecklist from "../hooks/stop-ship-checklist.ts"
import stopSuppressionPatterns from "../hooks/stop-suppression-patterns.ts"
import stopTodoTracker from "../hooks/stop-todo-tracker.ts"
import stopUnownedChanges from "../hooks/stop-unowned-changes.ts"
import stopUpstreamBranchCount from "../hooks/stop-upstream-branch-count.ts"
import stopWorkflowPermissions from "../hooks/stop-workflow-permissions.ts"
import userpromptsubmitGitContext from "../hooks/userpromptsubmit-git-context.ts"
import userpromptsubmitJbcontextSearch from "../hooks/userpromptsubmit-jbcontext-search.ts"
import userpromptsubmitSanta from "../hooks/userpromptsubmit-santa.ts"
import userpromptsubmitSkillSteps from "../hooks/userpromptsubmit-skill-steps.ts"
import userpromptsubmitTaskAdvisor from "../hooks/userpromptsubmit-task-advisor.ts"
import { debugLog } from "./debug.ts"
import { detectFrameworks, type Framework } from "./detect-frameworks.ts"
import { SESSION_EDIT_OBSERVATION_MATCHER } from "./session-edit-snapshot.ts"
import { BANNED_BROWSER_TOOL_MATCHER } from "./tool-matchers.ts"

export { DISPATCH_TIMEOUTS } from "./dispatch/timeouts.ts"

// Hook type definitions live in hook-types.ts to break the circular dependency:
// manifest.ts → hook files → git-utils.ts → settings.ts → persistence.ts → manifest.ts
// Re-exported here for backward-compatible access.
export {
  type FileHookDef,
  type HookDef,
  type HookGroup,
  hookIdentifier,
  type InlineHookDef,
  isInlineHookDef,
  type SwizHook,
} from "./hook-types.ts"

/**
 * Evaluate a HookDef `condition` expression against the current environment.
 * Returns `true` (run the hook) when the expression is satisfied or unrecognised.
 * Returns `false` (skip the hook) when the expression is not satisfied.
 */
const VALID_FRAMEWORKS = new Set<string>([
  "nextjs",
  "vite",
  "express",
  "fastify",
  "nestjs",
  "remix",
  "astro",
  "bun-cli",
  "python",
  "go",
  "rust",
  "ruby",
  "java",
  "php",
  "kotlin",
  "gradle",
])

export async function evalCondition(condition: string | undefined, cwd?: string): Promise<boolean> {
  if (!condition) return true

  // Framework detection: framework:<name>
  if (condition.startsWith("framework:")) {
    const name = condition.slice("framework:".length)
    if (!VALID_FRAMEWORKS.has(name)) {
      debugLog(`[swiz] Unknown framework in condition: "${name}" — running hook anyway`)
      return true
    }
    const frameworks = await detectFrameworks(cwd)
    return frameworks.has(name as Framework)
  }

  const envMatch = condition.match(/^env:([^!=]+)(!=|=)?(.*)$/)
  if (!envMatch) {
    debugLog(`[swiz] Unknown hook condition syntax: "${condition}" — running hook anyway`)
    return true
  }

  const [, varName, op, expected] = envMatch
  const actual = process.env[varName!] ?? ""

  if (!op) return actual.length > 0
  if (op === "=") return actual === expected
  if (op === "!=") return actual !== expected

  debugLog(`[swiz] Unknown operator in hook condition: "${condition}" — running hook anyway`)
  return true
}

import { agentHasTaskTools } from "./agent-paths.ts"
// Local import for types used in this file (re-exports don't create local bindings).
import { type HookGroup, hookIdentifier } from "./hook-types.ts"

export const bundledHookManifest: HookGroup[] = [
  {
    event: "stop",
    hooks: [
      // Content & task completion (ordered: offensive → tasks → auditor → secrets → permissions)
      { hook: stopOffensiveLanguage },
      { hook: stopIncompleteTasks },
      { hook: stopCompletionAuditor },
      { hook: stopSecretScanner },
      { hook: stopWorkflowPermissions },
      { hook: stopSuppressionPatterns },

      // Ship checklist & code quality
      { hook: stopShipChecklist },
      { hook: stopQualityChecks },
      { hook: stopLintStaged },
      { hook: stopLargeFiles },
      { hook: stopLifecycleTasks },
      { hook: stopTodoTracker },

      // Git state & branch policy
      { hook: stopUnownedChanges },
      { hook: stopGitStatus },
      { hook: stopLockfileDrift },
      { hook: stopBranchConflicts },
      { hook: stopNonDefaultBranch },
      { hook: stopUpstreamBranchCount },

      // PR
      { hook: stopPrDescription },
      { hook: stopPrChangesRequested },
      { hook: stopPrFeedback },

      // Memory & knowledge
      { hook: stopMemorySize },
      { hook: stopMemoryUpdateReminder },
      { hook: stopGdprDataModels },

      // External integrations
      { hook: stopDependabotPrs },
      { hook: stopPersonalRepoIssues },

      // Session wrap-up
      { hook: stopRequiredSkills },
      { hook: stopAutoContinue },
      { hook: speakNarrator },
    ],
  },
  {
    event: "preSkillShellCommand",
    matcher: "Bash|PowerShell",
    hooks: [{ hook: preSkillShellCommandPolicy }],
  },
  {
    event: "preToolUse",
    matcher: "Bash|exec|functions.exec",
    hooks: [
      { hook: pretooluseLowDiskSpace },
      { hook: pretooluseLowBattery },
      { hook: pretooluseTrunkModeWorktreeCreation },
    ],
  },
  {
    event: "preToolUse",
    matcher: "EnterWorktree|Agent",
    hooks: [{ hook: pretooluseTrunkModeWorktree }],
  },
  {
    event: "preToolUse",
    hooks: [
      { hook: pretooluseActiveSkills },
      { hook: pretooluseProcessMemory },
      { hook: speakNarrator },
      { hook: pretooluseTaskGovernance },
    ],
  },
  {
    event: "preToolUse",
    matcher: "Task",
    hooks: [{ hook: pretooluseNoTaskDelegation }, { hook: pretooluseTrunkModeWorktree }],
  },
  {
    event: "preToolUse",
    matcher: SESSION_EDIT_OBSERVATION_MATCHER,
    hooks: [{ hook: pretooluseSessionEdits }, { hook: pretooluseDetachedHead }],
  },
  {
    event: "preToolUse",
    matcher: "TaskCreate|TodoWrite",
    hooks: [{ hook: pretoolusTaskSubjectValidation }],
  },
  {
    event: "preToolUse",
    matcher: "TaskUpdate",
    hooks: [
      { hook: pretooluseTaskupdateSchema },
      { hook: pretooluseEnforceTaskupdate },
      { hook: pretooluseNoPhantomTaskCompletion },
      { hook: pretooluseDirtyWorktreeGate },
    ],
  },
  {
    event: "preToolUse",
    matcher: "TaskOutput",
    hooks: [{ hook: pretooluseTaskoutputTimeout }],
  },
  {
    event: "preToolUse",
    matcher: "Edit|Write|NotebookEdit|Bash",
    hooks: [
      { hook: pretooluseOffensiveLanguage },
      { hook: pretooluseClaudeTempFolder },
      { hook: pretooluseUpdateMemoryEnforcement },
    ],
  },
  {
    event: "preToolUse",
    matcher: "Edit|Write|Bash",
    hooks: [
      { hook: pretooluseRequireTasks },
      { hook: pretooluseStateGate },
      { hook: pretooluseStuckState },
      { hook: pretooluseInfractionEscalation },
      { hook: pretooluseBlockPreexistingDismissals },
      { hook: pretoolusBranchIntentGate },
      { hook: pretooluseScriptedSourceEdits },
    ],
  },
  {
    event: "preToolUse",
    matcher: "Edit|Write|NotebookEdit",
    hooks: [
      { hook: pretooluseConcurrentSessionEdits },
      { hook: pretooluseApplyDashboardPolishGate },
      { hook: pretooluseApplyRscGate },
      { hook: pretooluseRequireConvertToKotlin },
      { hook: pretooluseSandboxedEdits },
      { hook: pretooluseSandboxGuidanceConsolidation },
      { hook: pretoolusJsonValidation },
      { hook: pretoolUseNoDirectDeps },
      { hook: pretoolusNoNodeModulesEdit },
      { hook: pretoolusNoLockfileEdit },
      { hook: pretooluseTsQuality },
      { hook: pretooluseTsEditStateGate },
      { hook: pretoolusEslintConfigStrength },
      { hook: pretoolusNoSecrets },
      { hook: pretooluseBunApiEnforce },
      { hook: pretooluseTodoTracker },
      { hook: pretooluseLargeFiles },
      { hook: pretooluseWorkflowPermissionsGate },
      { hook: pretoolUseManiOrderValidation },
      { hook: pretooluseClaudeMdUpdateMemoryGate },
      { hook: pretooluseRequirementsGenerateGate },
      { hook: pretooluseClaudeMdWordLimit },
    ],
  },
  {
    event: "preToolUse",
    matcher: `Bash|exec|functions.exec|${BANNED_BROWSER_TOOL_MATCHER}`,
    hooks: [{ hook: pretooluseBannedCommands }],
  },
  {
    event: "preToolUse",
    matcher: "Bash",
    hooks: [
      { hook: pretooluseNoMixedToolCalls },
      { hook: pretooluseGuardianAwareness },
      { hook: pretooluseEnforceTaskupdate },
      { hook: pretooluesePeerStagedPathDeletion },
      { hook: pretooluseInlineScriptWriteGate },
      { hook: pretooluseNoMergeConflictComments },
      { hook: pretooluseNoCp },
      { hook: pretooluseGitIndexLock },
      { hook: pretooluseGithubIdentity },
      { hook: pretooluseGitFlowIntegrationBaseGate },
      { hook: pretooluseNoNpm },
      { hook: pretooluseInstallRegistry },
      { hook: pretooluseDependencySetup },
      { hook: pretooluseNoGitChecks },
      { hook: pretooluseNoHomePaths },
      { hook: pretooluseBunTestConcurrent },
      { hook: pretoolUseProtectSandbox },
      { hook: pretoolusePprotectStrictMain },
      { hook: pretooluseLongSleep },
      { hook: pretooluseStaleApprovalGate },
      { hook: pretoolusePushChecksGate },
      { hook: pretooluseClaudeWordLimit },
      { hook: pretoolusePushCooldown },
      { hook: pretooluseMainBranchScopeGate },
      { hook: pretooluseBlockCommitToMain },
      { hook: pretoolusePrChangesBranchGuard },
      { hook: pretoolusePrCommentReadGate },
      { hook: pretoolusePrHeadCheckoutGate },
      { hook: pretooluseIssueWorkflowGate },
      { hook: pretooluseTrunkModeBranchGate },
      { hook: pretooluseIssueSyncBeforeCheckout },
      { hook: pretooluseSkillInvocationGate },
      { hook: pretooluseNoPushWhenInstructed },
      { hook: pretoolusePrAgeGate },
      { hook: pretooluseRepeatedLintTest },
      { hook: pretooluseNoReadyToBacklog },
      { hook: pretooluseNoIssueClose },
      { hook: pretooluseBlockTasksDirBash },
      { hook: pretooluseMeasureTestTime },
      { hook: pretooluseMeasureLintTime },
    ],
  },
  {
    event: "preToolUse",
    matcher: "Read|Grep|Glob",
    hooks: [{ hook: pretooluseReadGrepStallGuard }],
  },
  {
    event: "preToolUse",
    matcher: "Read",
    hooks: [{ hook: pretooluseBlockTasksDirRead }],
  },
  {
    event: "preToolUse",
    matcher: "Glob",
    hooks: [{ hook: pretooluseBlockTasksDirGlob }],
  },
  {
    event: "preToolUse",
    matcher: "Edit|Write|NotebookEdit",
    hooks: [{ hook: pretooluseBlockTasksDirEdit }],
  },
  {
    event: "preToolUse",
    matcher: "SendMessage",
    hooks: [{ hook: pretooluseCollaborateSkillGate }],
  },
  {
    event: "postToolUse",
    hooks: [
      { hook: posttooluseActiveSkills },
      { hook: posttooluseProcessMemory },
      { hook: posttooluseSessionEdits },
      { hook: posttooluseReadClaims },
      { hook: posttooluseDetachedHead },
      { hook: posttoolusGitContext },
      { hook: posttooluseLastCommitAge },
      { hook: posttooluseMcpChannelTrace },
      { hook: posttooluseUnansweredPeerMessage },
      { hook: posttooluseTaskAdvisor },
      { hook: speakNarrator },
      { hook: posttooluseAutoSteer },
    ],
  },
  {
    event: "postToolUse",
    matcher: "TaskCreate|TodoWrite",
    hooks: [{ hook: posttooluseTaskSubjectValidation }],
  },
  {
    event: "postToolUse",
    // The MCP name matches exactly; toolMatchesToken only aliases native task tools.
    matcher: "TaskList|mcp__swiz__TaskList",
    hooks: [{ hook: posttooluseTaskListSync }],
  },
  {
    event: "postToolUse",
    matcher: "TaskUpdate|TaskCreate|TodoWrite",
    hooks: [{ hook: posttooluseTaskAuditSync }, { hook: posttooluseTaskCountContext }],
  },
  {
    event: "postToolUse",
    matcher: "TaskOutput",
    hooks: [{ hook: posttooluseTaskOutput }],
  },
  {
    event: "postToolUse",
    matcher: "Skill",
    hooks: [{ hook: posttoolusSkillSteps }],
  },
  {
    event: "postToolUse",
    matcher: "SendMessage",
    hooks: [{ hook: posttooluseAgentMessageGraph }],
  },
  {
    event: "postToolUse",
    matcher: "Bash",
    hooks: [
      // Hosts without a failure event report failed shells here. Keep both recovery
      // hooks on both routes so a setup retry never takes priority over a Santa check.
      { hook: posttooluseSanta },
      { hook: posttooluseDependencySetup },
      { hook: posttoolusPrContext },
      { hook: posttoolusPrChangesContext },
      { hook: posttoolusePrCreateRefine },
      { hook: posttooluseGitTaskAutocomplete },
      { hook: posttoolusePostPushCooldown },
      { hook: posttoolusVerifyPush },
      { hook: posttooluseCommitAuthorVerification },
      { hook: posttooluseGithubIdentity },
      { hook: posttooluseStateTransition },
      { hook: posttoolusUpstreamSyncOnPush },
      { hook: posttoolusePushAutosteerIssue },
      { hook: posttooluseJbcontextReindex },
      { hook: posttooluseMeasureTestTime },
      { hook: posttooluseMeasureLintTime },
    ],
  },
  {
    event: "postToolUse",
    matcher: "Edit|Write",
    hooks: [
      { hook: posttooluseJsonValidation },
      { hook: posttooluseTestPairing },
      { hook: posttooluseMemorySize },
      { hook: posttooluseFileTruncationGuard },
      { hook: posttoolusePrettierTs },
      { hook: posttoolusMidSessionPrompt },
    ],
  },
  {
    event: "postToolUseFailure",
    hooks: [
      { hook: posttooluseSanta },
      { hook: posttoolusefailureRetryAdvisor },
      { hook: posttooluseSessionEdits },
      { hook: posttooluseDependencySetup },
    ],
  },
  {
    event: "sessionStart",
    matcher: "startup",
    hooks: [
      { hook: sessionstartSelfHeal },
      { hook: sessionstartEnvironmentDetects },
      { hook: sessionstartSanta },
      { hook: sessionstartHealthSnapshot },
      { hook: sessionstartJbcontextWarmup },
      { hook: sessionstartStateContext },
      { hook: sessionstartWebsearchSuggester },
      { hook: sessionstartMorningStandupPrompt },
      { hook: sessionstartWeeklyRetroPrompt },
      { hook: speakNarrator },
    ],
  },
  {
    event: "sessionStart",
    matcher: "compact",
    hooks: [{ hook: sessionstartCompactContext }],
  },
  {
    event: "preCompact",
    hooks: [{ hook: precompactTaskSnapshot }, { hook: precompactSpeak }],
  },
  {
    event: "postCompact",
    hooks: [{ hook: postcompactTaskRestore }],
  },
  {
    event: "permissionRequest",
    hooks: [{ hook: permissionrequestInfractionRecord }],
  },
  {
    event: "userPromptSubmit",
    hooks: [
      { hook: userpromptsubmitSanta },
      { hook: userpromptsubmitGitContext },
      { hook: userpromptsubmitTaskAdvisor },
      { hook: userpromptsubmitSkillSteps },
      { hook: userpromptsubmitJbcontextSearch },
      { hook: speakNarrator },
    ],
  },
  {
    event: "notification",
    hooks: [{ hook: speakNarrator }],
  },
  {
    event: "subagentStart",
    hooks: [],
  },
  {
    event: "subagentStop",
    hooks: [],
  },
  {
    event: "taskCreated",
    hooks: [],
  },
  {
    event: "taskCompleted",
    hooks: [],
  },
  {
    event: "sessionEnd",
    hooks: [],
  },
  {
    event: "notification",
    scheduled: true,
    hooks: [{ hook: notificationSpeak }],
  },
  {
    event: "preCommit",
    scheduled: true,
    hooks: [{ hook: precommitStagedValidation }],
  },
  {
    event: "commitMsg",
    scheduled: true,
    hooks: [{ hook: commitMsgScrubCoauthors }],
  },
  {
    event: "prePush",
    scheduled: true,
    hooks: [],
  },
]

const TASK_HOOK_IDENTIFIERS = new Set([
  "stop-incomplete-tasks.ts",
  "posttooluse-git-task-autocomplete.ts",
  "posttooluse-task-advisor.ts",
  "posttooluse-task-count-context.ts",
  "posttooluse-task-output.ts",
  "posttooluse-task-subject-validation.ts",
  "precompact-task-snapshot.ts",
  "pretooluse-enforce-taskupdate.ts",
  "pretooluse-no-phantom-task-completion.ts",
  "pretooluse-no-task-delegation.ts",
  "pretooluse-require-tasks.ts",
  "pretooluse-task-governance.ts",
  "pretooluse-task-subject-validation.ts",
  "pretooluse-taskoutput-timeout.ts",
  "pretooluse-taskupdate-schema.ts",
  "userpromptsubmit-task-advisor.ts",
])

/**
 * Filter the bundled manifest for a target with `tasksEnabled=false`.
 * Drops every entry in TASK_HOOK_IDENTIFIERS plus any group whose matcher is
 * exclusively for task tool names.
 */
function stripTaskHooks(groups: HookGroup[]): HookGroup[] {
  return groups.map((group) => {
    if (group.matcher && /Task|TodoWrite/.test(group.matcher)) {
      return { ...group, hooks: [] }
    }
    return {
      ...group,
      hooks: group.hooks.filter((h) => !TASK_HOOK_IDENTIFIERS.has(hookIdentifier(h))),
    }
  })
}

/**
 * Build a manifest tailored to a target agent. Use this at install time so a
 * Claude shell installing Codex hooks (or vice versa) emits the right shape
 * regardless of the calling process's environment. See #571.
 */
export function buildManifestForAgent(agent: { tasksEnabled: boolean }): HookGroup[] {
  if (agent.tasksEnabled) return bundledHookManifest
  return stripTaskHooks(bundledHookManifest)
}

const buildManifest = () => {
  const tasksEnabled = agentHasTaskTools()
  if (tasksEnabled) return bundledHookManifest
  return stripTaskHooks(bundledHookManifest)
}
export const manifest: HookGroup[] = buildManifest()

// ─── Runtime routing validator ──────────────────────────────────────────────
// Called at dispatch startup and install time to catch manifest/route/agent drift
// before it causes silent misrouting. Throws with actionable fix instructions.

type AgentDef = {
  id: string
  tasksEnabled: boolean
  hooksConfigurable: boolean
  eventMap: Record<string, string>
  unsupportedEvents?: string[]
}

function validateAgentEventMaps(agents: AgentDef[], agentEvents: string[]): string[] {
  const errors: string[] = []
  for (const agent of agents.filter((a) => a.hooksConfigurable)) {
    const unsupported = new Set(agent.unsupportedEvents ?? [])
    for (const event of agentEvents) {
      if (unsupported.has(event)) continue
      if (!(event in agent.eventMap)) {
        errors.push(
          `Agent "${agent.id}" is missing eventMap entry for manifest event "${event}". ` +
            `Add "${event}" to the eventMap in src/agents.ts.`
        )
      }
    }
  }
  return errors
}

export function validateDispatchRoutes(
  dispatchRoutes: Record<string, string>,
  agents: AgentDef[]
): void {
  const manifestEvents = [...new Set(manifest.map((g) => g.event))]
  const agentEvents = [...new Set(manifest.filter((g) => !g.scheduled).map((g) => g.event))]
  const routeEvents = Object.keys(dispatchRoutes)
  const errors: string[] = []

  for (const event of manifestEvents) {
    if (!(event in dispatchRoutes)) {
      errors.push(
        `Manifest event "${event}" has no DISPATCH_ROUTES entry. Add it to DISPATCH_ROUTES in src/commands/dispatch.ts.`
      )
    }
  }

  for (const event of routeEvents) {
    if (!manifest.some((g) => g.event === event)) {
      errors.push(
        `DISPATCH_ROUTES contains "${event}" but no manifest hooks subscribe to it. Remove it from DISPATCH_ROUTES or add hooks in src/manifest.ts.`
      )
    }
  }

  errors.push(...validateAgentEventMaps(agents, agentEvents))

  if (errors.length > 0) {
    throw new Error(
      `Dispatch routing validation failed (${errors.length} error${errors.length > 1 ? "s" : ""}):\n\n` +
        errors.map((e, i) => `  ${i + 1}. ${e}`).join("\n")
    )
  }
}
