import { extractContext, isAsyncFireAndForgetHook } from "./engine.ts"
import {
  formatPreSkillShellCommandOutput,
  preSkillShellCommandDeny,
} from "./pre-skill-shell-command.ts"
import {
  type HookExecutionStrategy,
  type HookStrategyContext,
  runStrategyPipeline,
} from "./strategy-base.ts"

export const FAILED_PRE_SKILL_CHECK_STATUSES = new Set([
  "error",
  "timeout",
  "invalid-json",
  "invalid-schema",
  "aborted",
])

/** Injected commands require synchronous checks, and a failed check blocks execution. */
export class PreSkillShellCommandStrategy implements HookExecutionStrategy {
  async execute(ctx: HookStrategyContext): Promise<Record<string, any>> {
    if (ctx.filteredGroups.some((group) => group.hooks.some(isAsyncFireAndForgetHook))) {
      return preSkillShellCommandDeny(
        "Injected skill-command checks must run synchronously. Remove fire-and-forget hooks from this event before retrying."
      )
    }
    return runStrategyPipeline(ctx, {
      processResults(results, executions) {
        executions.push(...results.map((result) => result.execution))
        const outputs = results
          .filter((result) => result.parsed)
          .map((result) => formatPreSkillShellCommandOutput(result.parsed!))
        const stopped = outputs.find((output) => output.continue === false)
        if (stopped) return stopped
        const failure = results.find((result) =>
          FAILED_PRE_SKILL_CHECK_STATUSES.has(result.execution.status)
        )
        if (failure) {
          return preSkillShellCommandDeny(
            `Swiz could not check this injected command: ${failure.execution.file} ${failure.execution.status}. Fix the hook and retry.`
          )
        }
        const denied = outputs.find(
          (output) => output.hookSpecificOutput?.permissionDecision === "deny"
        )
        if (denied) return denied
        const context = [
          ...new Set(
            outputs
              .flatMap((output) => [output.systemMessage, extractContext(output)])
              .filter(Boolean)
          ),
        ].join("\n\n")
        return context ? { systemMessage: context } : {}
      },
    })
  }
}
