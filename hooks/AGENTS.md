# Swiz hooks

Paths are relative to the repository root. See the [delivery and test guide](../scripts/AGENTS.md) for commits, pushes and test selection.

## Hook System

- Hooks live in `hooks/`; `manifest` lives in `src/manifest.ts`.
- CamelCase events: `stop`, `preToolUse`, `postToolUse`, `sessionStart`, `userPromptSubmit`, `preCommit`.
- Use each agent's `eventMap` and `toolAliases` in `src/agents.ts` for event and tool names. Claude uses nested `settings.json` matchers. Cursor uses flat `hooks.json` lists.
- Add hook flow (agent events):
  1. Add `hooks/<name>.ts`.
  2. Add entry to `manifest` in `src/manifest.ts`.
  3. If new event: update `DISPATCH_ROUTES` in `src/dispatch/index.ts` and each agent `eventMap` in `src/agents.ts`.
  4. Run `swiz install --dry-run`.
  5. Run `swiz install` to write dispatch entries.
- Add hook flow (non-agent/scheduled events like `preCommit`, `prePush`):
  1. Add `hooks/<name>.ts`.
  2. Add entry to `manifest` with `scheduled: true` — skips agent eventMap validation and `swiz install`.
  3. Add `DISPATCH_ROUTES` entry in `src/dispatch/index.ts`.
  4. Add event to `TOOL_NAME_OPTIONAL_EVENTS` in `src/dispatch/execute.ts`.
  5. Add a `DISPATCH_TIMEOUTS` entry in `src/dispatch/timeouts.ts`.
  6. Wire Git events through `dispatch` in [scripts/git-hooks.sh](../scripts/git-hooks.sh). Keep `SWIZ_DIRECT=1 bun run index.ts dispatch <event>` to avoid the global-link check. Leave pre-push stdin to `scripts/get-test-scope.ts --pre-push`. Keep Git hook tests under `src/`.
- Synchronize `DISPATCH_ROUTES`, `manifest`, and agent `eventMap`.
- `validateDispatchRoutes()` in `src/manifest.ts` must pass from both `swiz dispatch` and `swiz install`.
- Keep `src/dispatch-routing.test.ts` passing.
- Add hooks to existing preToolUse matcher groups; duplicates are shadowed because `manifest.find()` returns the first match.
- DO NOT add sync hooks to unmatchered preToolUse groups — `manifest.test.ts` requires `matcher` for groups with sync hooks; async-only groups are exempt.
- **DO**: Set `sideEffect: true` (`src/SwizHook.ts`) on any postToolUse hook that writes state another hook or gate reads (sentinels, stores, cooldowns). Without it the hook is silently skipped while a skill is active and for `mcp__*` tools under `ignoreMcpTools` (`keepSideEffectPostToolGroups` in `src/dispatch/blockingStrategy.ts`); list advice-only writers in `ADVISORY_WRITE_HOOKS` (`src/dispatch/side-effect-hooks.test.ts`), which fails on an unclassified writer (#994).
- Matchers alias native task tools only (`toolMatchesToken`); name an MCP tool verbatim, e.g. `TaskList|mcp__swiz__TaskList`.
- DON'T hard-code agent event or tool names in hook scripts.
- `classifyHookOutput` (`src/dispatch/worker-types.ts`) validates subprocess stdout with `hookOutputSchema`; failures return `"invalid-schema"`. Rejected silent output requires `systemMessage`, `reason`, `stopReason`, or `additionalContext`; `{}` is valid. **Stop/SubagentStop** responses use `stopHookOutputSchema` (`src/dispatch/stop-response.ts`); see `src/schemas.ts` for event stdout fields.
- Hooks scanning staged diffs for code patterns (`.only`, `fdescribe`, etc.) must exclude `hooks/` and test files via `FOCUSED_TEST_EXCLUDE_RE` — regex definitions in hook source trigger false positives on themselves.
- **Inline SwizHook imports**. Never import the old `hook-utils.ts` barrel or `src/utils/git-utils.ts` from manifest-loaded hooks. Cycles through `skill-utils.ts` → `agents.ts` or `settings.ts` → `settings/persistence.ts` → `manifest.ts` break dispatch. Prefer leaf modules in `src/` such as `tool-matchers.ts`, `git-helpers.ts`, `skill-utils.ts`, `node-modules-path.ts`, `command-utils.ts`, `schemas.ts`, `utils/shell-patterns.ts`, `utils/edit-projection.ts`, `utils/inline-hook-helpers.ts` and `utils/package-detection.ts`.
- Create helpers before importing them. Add imports with their first use, including delegated edits. Tool boundaries load `src/manifest.ts` between edits. Run `bun run typecheck` after extraction and ship helpers with their consumers in one commit. Re-export all types downstream consumers import.
- **Inline SwizHook output**: Use `preToolUseAllow()`/`preToolUseDeny()` from `SwizHook.ts` — return objects instead of calling `process.exit`. Use `runSwizHookAsMain()` for standalone `import.meta.main` compatibility.
- **Inline SwizHook import.meta.main**: Replace the old standalone block with `if (import.meta.main) await runSwizHookAsMain(hook)`. DON'T keep a `Bun.stdin.json()` read alongside it — `runSwizHookAsMain` owns stdin; double-read causes null input, silent exit 0, empty subprocess stdout (`JSON.parse(stdout)` throws `Unexpected EOF`).
- **Debt marker self-detection**: Hook files containing keywords in `//` comments trigger `pretooluse-todo-tracker`. Use JSDoc `/** */` format for headers or dynamic regex construction (`"TO" + "DO"`) to avoid self-detection.

## Writing Hooks

- Update `README.md` whenever `src/manifest.ts` changes.
- `src/readme-hook-counts.test.ts` invariants:
  1. `### <EventName> (N)` heading count matches section rows.
  2. The README intro's hook and event counts match the manifest.
  3. Every README hook filename exists on disk.
- For each addition update the section count, table row and intro total. Run `bun test --reporter=dots src/readme-hook-counts.test.ts`.
- For standalone TypeScript hooks, read JSON stdin once and exit 0. Use `src/utils/hook-response.ts` for subprocess output. For inline context, return `buildContextHookOutput()` from `src/SwizHook.ts` so dispatch can combine responses and record cooldowns.
- Output helpers (call `process.exit(0)`; no stdout after):
  - PreToolUse: `denyPreToolUse(reason)` — block with footer; `allowPreToolUse(reason)` — allow with hint; `allowPreToolUseWithUpdatedInput(updatedInput, reason?)` — allow with modified input.
  - PostToolUse: `denyPostToolUse(reason)` — feed error back to Claude.
  - Use `emitContext(eventName, context)` for SessionStart, UserPromptSubmit and PostToolUse `additionalContext`. It handles the `systemMessage` wrapper and state-line injection.
  - Use `blockStop(reason)` for a footer and `blockStopRaw(reason)` to omit it.
- **DO NOT** write raw `console.log(JSON.stringify(...))` — use output helpers: `allowPreToolUse`, `denyPreToolUse`, `emitContext`, `blockStop`/`blockStopRaw`.
- Use `spawnWithTimeout(cmd, { cwd, timeoutMs })` from `src/utils/process-utils.ts` for subprocesses. Avoid manual timers around `Bun.spawn()`.
- **Dispatch abort**: Strategies with `AbortController` must listen on `ctx.signal` (from `DispatchRequest.signal` or `HookStrategyContext.signal`).
- **Dispatch payload enrichment**: `performDispatch` injects `_effectiveSettings` and `_terminal` into payload. Read from payload; don't call `detectTerminal()` in daemon code.
- **Agent detection in hooks**: `detectCurrentAgentFromHookPayload()` checks `_agent`, payload `_env`, and tool fingerprints (never ambient `process.env`). When testing hooks in-process or via runners where agent behavior differs (e.g. Codex stand-down), inject `_env` directly into the payload object.
- **Cursor cwd + captures**: `normalizeAgentHookPayload` uses `workspace_roots` if cwd empty/outside; strips `…/.cursor` (not `…/projects/`). `swiz dispatch` injects `process.cwd()` if missing. Captured in `/tmp/swiz-incoming/` via `incoming-capture.ts`, `src/commands/dispatch.ts` for CLI dispatch and `src/SwizHook.ts` `runSwizHookAsMain` for standalone hook subprocesses. Each dispatch also appends a sanitized raw payload line to `/tmp/swiz-incoming/{canonicalEventName}.jsonl` (via `schedulePayloadJsonlAppend`; wired in CLI dispatch and daemon). See `_envKeys`, `SWIZ_CAPTURE_INCOMING=0` (~10m retention).
- **File-path guard**: `filePathGuardHook(predicate, denyReason, allowMsg?)` for file-path PreToolUse hooks.

## Git and GitHub

- Reuse `git`, `gh`, `ghJson`, `isDocsOrConfig`, `parseCommitType`, status types and queries from `src/git-helpers.ts`. `gitEnv()` in `src/git/client.ts` filters inherited `GIT_*` variables, including `GIT_SSH_COMMAND`. Preserve the allowlist for runtime and trust settings.
- **PR merge detection**: Use `isPullRequestMergeCommand()` from `src/utils/git-utils.ts` in behavioral gates; `GH_PR_MERGE_RE` matches only native `gh pr merge`. It detects REST `PUT .../pulls/{number}/merge` and GraphQL `mergePullRequest`, `enablePullRequestAutoMerge`, and `enqueuePullRequest`.
- **DON'T** run `stripQuotedShellStrings()` before detection; GraphQL bodies are quoted CLI arguments. Hooks using `extractPrNumber()` must handle `null` for GraphQL node-ID mutations.
- **GitHub CLI throttle.** Swiz shares 100 `gh` calls per rolling 60 seconds across processes. `githubEnvironment()` reserves one local slot for its subprocess after resolving identity. For a raw launch without that helper, call `reserveGhCall()` immediately before spawning. `acquireGhSlot()` separately respects GitHub's reported API budget. All `gh` subcommands count toward the local limit. Observe each completed subprocess once using `readGhResult()` or `runGhPassthrough()`. Both share incident backoff across processes and use the same quiet abort as an exhausted call window.
- Preserve the advisory path for recognized REST incidents in `runSwizHook()` and `withGithubIncidents()` with `githubCooldownReason`. Enforce confirmed invalid input and identity mismatches. Test success, timeout, 503, cooldown and explicit policy denials independently.

## Input and state

- Use `skillExists()` and `skillAdvice()` from `src/skill-utils.ts` for installed skills. Check the originating agent's payload in daemon code. Lookup includes `SKILL.md` in `.skills/` and `~/.claude/skills/`.
- Cross-agent tool checks: `isShellTool`, `isEditTool`, `isFileEditTool`, `isCodeChangeTool`, `isTaskTool`, `isTaskCreateTool`.
- Task-tracking exemptions: `isTaskTrackingExemptShellCommand()` exempts read-only git, `gh`, `swiz`, setup, recovery (`RECOVERY_CMD_RE`: `ps`, `lsof`, `trash`, `wc`). **DON'T** add broad patterns to `RECOVERY_CMD_RE`.
- **DO** align `hooks/shim.sh` package-manager decisions with `src/utils/package-detection.ts`: honour `package.json#packageManager`, allow npm when npm and non-npm lockfiles coexist, resolve npm/npx `--prefix` targets, and test sourced-shell behaviour in `src/commands/shim.test.ts`. **DON'T** let an ancestor `pnpm-lock.yaml` override nearer explicit npm signals.
- Typed inputs: `StopHookInput`, `ToolHookInput`, `SessionHookInput` — parse with `stopHookInputSchema`, `toolHookInputSchema`, `fileEditHookInputSchema`, `shellHookInputSchema`, or `sessionHookInputSchema`, or annotate directly; **DO NOT** cast stdin with `as { ... }`.
- Hook schemas (`src/schemas.ts`, `z.looseObject`): `fileEditHookInputSchema`, `shellHookInputSchema`, `toolHookInputSchema`, `stopHookInputSchema`, `sessionHookInputSchema`, `hookOutputSchema`, `stopHookOutputSchema`, `taskUpdateInputSchema` — module doc = stdout fields by event. Settings (`src/settings.ts`): `swizSettingsSchema`, `projectSettingsSchema`, `sessionSwizSettingsSchema`, `projectStateSchema`. State (`src/state-machine.ts`): `workflowIntentSchema`, `statePrioritySchema`, `stateMetadataSchema`.
- **DO**: Inspect runtime type predicate definitions (e.g. `isCurrentSessionUsageEvent` in `src/transcript-summary.ts`) before constructing mock test event objects to ensure correct property types (e.g. `timestamp` ISO string).
- **Hook cooldowns**: `cooldownSeconds` skips re-runs within the window (per hook+cwd).
- **Auto-steer**: `scheduleAutoSteer(sessionId, message, trigger?, cwd?)` (`src/utils/auto-steer-helpers.ts`); pass `cwd`, branch on return (allow vs deny PreToolUse), `store.consumeOne()`. `requiredSettings: ["autoSteer"]`. Triggers: `next_turn`, `after_commit`, `after_all_tasks_complete`, `on_session_stop`.
- Resolve `memoryLineThreshold` and `memoryWordThreshold` with `resolveThresholds(cwd)` in `hooks/posttooluse-memory-size.ts` (project > global > default, 5000 words by default). In `src/project-memory.ts`, resolve the nearest guide once. Test both relative link directions, independent siblings, unsafe paths and child scopes in `hooks/memory-guides.test.ts`.
- **DO**: Use `computeProjectedContent()` from `src/utils/edit-projection.ts` — suppresses `$&`/`$'`/`` $` `` interpolation. DON'T call `.replace()` directly. Fail-open on errors.
- NFKC-normalize `new_string`/`content`/`old_string` before pattern matching in content-inspecting hooks: `.normalize("NFKC")`. Enforced by `src/nfkc-enforcement.test.ts`. Exempt hooks must be listed in `EXEMPT_HOOKS`.
- Apply `TEST_FILE_RE` exclusions (`.test.ts`, `.spec.ts`, `__tests__/`, `/test/`). The shared pattern is in `src/utils/git-utils.ts`. Keep inline imports cycle-free.
- DO NOT test external repo code here; file issue in owning repo.
- Track current diff file from `+++ b/<path>` headers; apply file-level exclusions via that path.
- Use `sanitizeSessionId()` for `/tmp` names.
- DO: Use `src/temp-paths.ts` for `/tmp` paths; no `/tmp/*` literals.
- DO NOT hardcode `/tmp` sentinel session IDs in tests; use unique IDs or `mtime` checks.
- For `pgrep` checks, use ancestry (`process.ppid`) and scope (`lsof -a -p <pid> -d cwd -Fn`). **DON'T** omit `-a`: `lsof` then ORs its filters and lists every process's directory.

## Feedback and verification

- Use `hooks/stop-ship-checklist.ts` for Git, CI and issues. Test `collectGitWorkflowStop` via `hooks/stop-git-status.ts` and `evaluateStopGitStatus` via `hooks/stop-git-status/evaluate.ts`.
- Select the most pressing cause deterministically in `src/stop-actions.ts` and `src/dispatch/blockingStrategy.ts`. In `src/stop-feedback.ts` give one actionable next step. Preserve required human decisions, IDs and exact commands. Keep remaining diagnostics in logs.
- For `~/.claude/projects/` lookups import `projectKeyFromCwd` from `src/project-key.ts`. Use a lazy `await import(...)` if needed to avoid a cycle. Never copy its implementation.
- Reproduce the original tool payload. Test `extractCodexExecCommands()` in `src/utils/shell-patterns.ts` with nested calls, escaped quotes and quoted examples. For scripted edits, exercise both an allowed data import and a denied source rewrite through actual dispatch. Verify the caller receives the denial.
- Before shipping a new or wider PreToolUse refusal, replay recent real shell commands from session transcripts through the old and new hook. Read every newly refused command and fix each false refusal. Pair each refusal test with a similar command that stays allowed.
- Keep `hooks/pretooluse-claude-temp-folder.ts` and `hooks/pretooluse-scripted-source-edits.ts` strict. The project owner chose to refuse small scripts and logs in Claude's temp folder, and scripted edits to tracked files of every type. Don't loosen either unasked.
- Workflow enforcement: scan `transcript_path` for evidence — no extra state files.
- `pretooluse-update-memory-enforcement.ts` checks for a recent `/update-memory` read and a subsequent write to the selected physical guide or a repository memory note. Resolve paths with `resolveProjectMemory()` and verify the write belongs to the same repository.
- Cross-repo issue guidance: `buildIssueGuidance()` in `src/utils/inline-hook-helpers.ts`. Generic: `buildIssueGuidance(null)`; cross-repo: `buildIssueGuidance(repo, {crossRepo:true, hostname})`.
