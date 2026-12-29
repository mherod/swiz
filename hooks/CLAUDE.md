## Hook System

- Hooks live in `hooks/`; `manifest` lives in `src/manifest.ts`.
- CamelCase events: `stop`, `preToolUse`, `postToolUse`, `sessionStart`, `userPromptSubmit`, `preCommit`.
- `EVENT_MAP` maps events; `TOOL_ALIASES` maps agent tools. Claude uses nested `settings.json` matchers; Cursor uses flat `hooks.json` lists.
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
  5. Add `DISPATCH_TIMEOUTS` entry in `src/manifest.ts`.
  6. Wire into `lefthook.yml` with `SWIZ_DIRECT=1 bun run index.ts dispatch <event>`.
- Synchronize `DISPATCH_ROUTES`, `manifest`, and agent `eventMap`.
- `validateDispatchRoutes()` in `src/manifest.ts` must pass from both `swiz dispatch` and `swiz install`.
- Keep `src/dispatch-routing.test.ts` passing.
- Add hooks to existing preToolUse matcher groups; duplicates are shadowed because `manifest.find()` returns the first match.
- DO NOT add sync hooks to unmatchered preToolUse groups — `manifest.test.ts` requires `matcher` for groups with sync hooks; async-only groups are exempt.
- **DO**: Set `sideEffect: true` (`src/SwizHook.ts`) on any postToolUse hook that writes state another hook or gate reads (sentinels, stores, cooldowns). Without it the hook is silently skipped while a skill is active and for `mcp__*` tools under `ignoreMcpTools` (`keepSideEffectPostToolGroups` in `src/dispatch/blockingStrategy.ts`); list advice-only writers in `ADVISORY_WRITE_HOOKS` (`src/dispatch/side-effect-hooks.test.ts`), which fails on an unclassified writer (#994).
- Matchers alias native task tools only (`toolMatchesToken`); name an MCP tool verbatim, e.g. `TaskList|mcp__swiz__TaskList`.
- DON'T hard-code agent event or tool names in hook scripts.
- `classifyHookOutput` (`src/dispatch/worker-types.ts`) validates subprocess stdout with `hookOutputSchema`; failures return `"invalid-schema"`. Rejected silent output requires `systemMessage`, `reason`, `stopReason`, or `additionalContext`; `{}` is valid. **Stop/SubagentStop** responses use `stopHookOutputSchema` (`src/dispatch/stop-response.ts`); see `hooks/schemas.ts` for event stdout fields.
- In `lefthook.yml`, use `SWIZ_DIRECT=1 bun run index.ts dispatch <event>`; omitting triggers the global-link check.
- Hooks scanning staged diffs for code patterns (`.only`, `fdescribe`, etc.) must exclude `hooks/` and test files via `FOCUSED_TEST_EXCLUDE_RE` — regex definitions in hook source trigger false positives on themselves.
- **Inline SwizHook imports**: Hooks imported by `manifest.ts` must NOT import from `hook-utils.ts` (circular dep via `skill-utils.ts` → `agents.ts`) or `git-utils.ts` (circular dep via `settings/persistence.ts` → `manifest.ts`). Safe imports: `tool-matchers.ts`, `git-helpers.ts`, `shell-patterns.ts`, `skill-utils.ts`, `command-utils.ts`, `utils/*`, `hooks/schemas.ts`.
- **DO**: Create helper modules before importing them from dispatch-loaded hooks; add symbol imports with their first usage. Tool boundaries load `src/manifest.ts`, and `lefthook pre-commit` runs `daemon-restart` before typecheck. Never leave missing modules or imports between edits, including delegated edits; confirm dependencies exist before publishing consumers.
- **Inline SwizHook output**: Use `preToolUseAllow()`/`preToolUseDeny()` from `SwizHook.ts` — return objects instead of calling `process.exit`. Use `runSwizHookAsMain()` for standalone `import.meta.main` compatibility.
- **Inline SwizHook import.meta.main**: Use `if (import.meta.main) await runSwizHookAsMain(hook)`. DON'T keep a `Bun.stdin.json()` read alongside it — `runSwizHookAsMain` owns stdin; double-read causes null input, silent exit 0, empty subprocess stdout (`JSON.parse(stdout)` throws `Unexpected EOF`).
- **Debt marker self-detection**: Hook files containing keywords in `//` comments trigger `pretooluse-todo-tracker`. Use JSDoc `/** */` format for headers or dynamic regex construction (`"TO" + "DO"`) to avoid self-detection.
## Writing Hooks

- Update `README.md` whenever `src/manifest.ts` changes.
- `src/readme-hook-counts.test.ts` invariants:
  1. `### <EventName> (N)` heading count matches section rows.
  2. README intro `**N hooks**` (line 7) matches manifest total.
  3. Every README hook filename exists on disk.
- Per hook: increment section count, add table row, increment `**N hooks**`, run `bun test src/readme-hook-counts.test.ts`.
- Hooks are TypeScript, use `hooks/hook-utils.ts`, read JSON stdin, exit 0.
- Output helpers (call `process.exit(0)`; no stdout after):
  - PreToolUse: `denyPreToolUse(reason)` — block with footer; `allowPreToolUse(reason)` — allow with hint; `allowPreToolUseWithUpdatedInput(updatedInput, reason?)` — allow with modified input.
  - PostToolUse: `denyPostToolUse(reason)` — feed error back to Claude.
  - Context injection: `emitContext(eventName, context, cwd?)` — injects `systemMessage` wrapper and state-line automatically (`SessionStart`, `UserPromptSubmit`, `PostToolUse`).
  - Stop: `blockStop(reason, opts?)` — block with footer; `blockStopRaw(reason)` — block without footer.
- **DO NOT** write raw `console.log(JSON.stringify(...))` — use output helpers (`allowPreToolUse`, `denyPreToolUse`, `emitContext`, `blockStop`).
- **Subprocess timeout**: Use `spawnWithTimeout(cmd, { cwd, timeoutMs })` from `hook-utils.ts`. DON'T use raw `Bun.spawn()` with manual timers.
- **Dispatch abort**: Strategies with `AbortController` must listen on `ctx.signal` (from `DispatchRequest.signal` or `HookStrategyContext.signal`).
- **Dispatch payload enrichment**: `performDispatch` injects `_effectiveSettings` and `_terminal` into payload. Read from payload; don't call `detectTerminal()` in daemon code.
- **Agent detection in hooks**: `detectCurrentAgentFromHookPayload()` checks `_agent`, payload `_env`, and tool fingerprints (never ambient `process.env`). When testing hooks in-process or via runners where agent behavior differs (e.g. Codex stand-down), inject `_env` directly into the payload object.
- **Cursor cwd + captures**: `normalizeAgentHookPayload` uses `workspace_roots` if cwd empty/outside; strips `…/.cursor`. `swiz dispatch` injects `process.cwd()` if missing. Dispatches append sanitized payloads to `/tmp/swiz-incoming/{canonicalEventName}.jsonl` via `schedulePayloadJsonlAppend` (~10m retention; see `_envKeys`, `SWIZ_CAPTURE_INCOMING=0`).
- **File-path guard**: `filePathGuardHook(predicate, denyReason, allowMsg?)` for file-path PreToolUse hooks.
- **Git utilities**: Import canonical helpers; never define local copies. `src/utils/hook-utils.ts`: regexes, extractors, runtime helpers (`git`, `gh`, `ghJson`). `src/git-helpers.ts`: classifiers (`isDocsOrConfig`, `parseCommitType`), status types, queries; its `git()` strips `GIT_*` env vars.
- **PR merge detection**: Use `isPullRequestMergeCommand()` from `src/utils/git-utils.ts` in behavioral gates; `GH_PR_MERGE_RE` matches only native `gh pr merge`. It detects REST `PUT .../pulls/{number}/merge` and GraphQL `mergePullRequest`, `enablePullRequestAutoMerge`, and `enqueuePullRequest`.
- **DON'T** run `stripQuotedShellStrings()` before detection; GraphQL bodies are quoted CLI arguments. Hooks using `extractPrNumber()` must handle `null` for GraphQL node-ID mutations.
- **GitHub CLI throttle.** Swiz shares 100 `gh` calls per rolling 60 seconds across processes. `githubEnvironment()` reserves one local slot for its subprocess after resolving identity. For a raw launch without that helper, call `reserveGhCall()` immediately before spawning. `acquireGhSlot()` separately respects GitHub's reported API budget. All `gh` subcommands count toward the local limit. Observe each completed subprocess once using `readGhResult()` or `runGhPassthrough()`. Both share incident backoff across processes and use the same quiet abort as an exhausted call window.
- Skill helpers: `skillExists` (checks `.skills/` and `~/.claude/skills/` for `SKILL.md`), `skillAdvice`.
- Cross-agent tool checks: `isShellTool`, `isEditTool`, `isFileEditTool`, `isCodeChangeTool`, `isTaskTool`, `isTaskCreateTool`.
- Task-tracking exemptions: `isTaskTrackingExemptShellCommand()` exempts read-only git, `gh`, `swiz`, setup, recovery (`RECOVERY_CMD_RE`: `ps`, `lsof`, `trash`, `wc`). **DON'T** add broad patterns to `RECOVERY_CMD_RE`.
- **DO** align `hooks/shim.sh` package-manager decisions with `src/utils/package-detection.ts`: honour `package.json#packageManager`, allow npm when npm and non-npm lockfiles coexist, resolve npm/npx `--prefix` targets, and test sourced-shell behaviour in `src/commands/shim.test.ts`. **DON'T** let an ancestor `pnpm-lock.yaml` override nearer explicit npm signals.
- Typed inputs: `StopHookInput`, `ToolHookInput`, `SessionHookInput` — parse with `stopHookInputSchema`, `toolHookInputSchema`, `fileEditHookInputSchema`, `shellHookInputSchema`, or `sessionHookInputSchema`, or annotate directly; **DO NOT** cast stdin with `as { ... }`.
- Hook schemas (`hooks/schemas.ts`, `z.looseObject`): `fileEditHookInputSchema`, `shellHookInputSchema`, `toolHookInputSchema`, `stopHookInputSchema`, `sessionHookInputSchema`, `hookOutputSchema`, `stopHookOutputSchema`, `taskUpdateInputSchema` — module doc = stdout fields by event. Settings (`src/settings.ts`): `swizSettingsSchema`, `projectSettingsSchema`, `sessionSwizSettingsSchema`, `projectStateSchema`. State (`src/state-machine.ts`): `workflowIntentSchema`, `statePrioritySchema`, `stateMetadataSchema`.
- **DO**: Inspect runtime type predicates (`isCurrentSessionUsageEvent` in `src/transcript-summary.ts`) before building mock test events, for correct property types (`timestamp` ISO string).
- **Hook cooldowns**: `cooldownSeconds` skips re-runs within the window (per hook+cwd).
- **Auto-steer**: `scheduleAutoSteer(sessionId, message, trigger?, cwd?)` (`hook-utils.ts`); pass `cwd`, branch on return (allow vs deny PreToolUse), `store.consumeOne()`. `requiredSettings: ["autoSteer"]`. Triggers: `next_turn`, `after_commit`, `after_all_tasks_complete`, `on_session_stop`.
- **DO**: Memory-threshold checkpoints use `resolveThresholds(cwd)` (project > global > default 5000). Never hardcode.
- **DO**: Use `computeProjectedContent()` (`hook-utils.ts`) — suppresses `$&`/`$'`/`` $` `` interpolation. DON'T call `.replace()` directly; fail-open on errors.
- NFKC-normalize `new_string`/`content`/`old_string` before pattern matching in content-inspecting hooks: `.normalize("NFKC")`. Enforced by `src/nfkc-enforcement.test.ts`. Exempt hooks must be listed in `EXEMPT_HOOKS`.
- Use `TEST_FILE_RE` (`.test.ts`, `.spec.ts`, `__tests__/`, `/test/`) for test-file exclusions.
- DO NOT test external repo code here; file issue in owning repo.
- Track current diff file from `+++ b/<path>` headers; apply file-level exclusions via that path.
- Use `sanitizeSessionId()` for `/tmp` names.
- DO: Use `src/temp-paths.ts` for `/tmp` paths; no `/tmp/*` literals.
- DO NOT hardcode `/tmp` sentinel session IDs in tests; use unique IDs or `mtime` checks.
- For `pgrep` checks, use ancestry (`process.ppid`) and scope (`lsof -a -p <pid> -d cwd -Fn`). **DON'T** omit `-a`: `lsof` then ORs its filters and lists every process's directory.
- Reference implementation: `hooks/stop-ship-checklist.ts` (git + CI + issues). `hooks/stop-git-status.ts` exports `collectGitWorkflowStop` / `evaluateStopGitStatus` for tests.
- For `~/.claude/projects/` lookups, import `projectKeyFromCwd` from `src/transcript-utils.ts` — DO NOT reimplement.
- In `hook-utils.ts`, lazy `await import(...)` for `projectKeyFromCwd` (circular import avoidance).
- Workflow enforcement: scan `transcript_path` for evidence — no extra state files.
- `pretooluse-update-memory-enforcement.ts` requires reading `update-memory/SKILL.md` and writing `.md` before unblocking.
- Cross-repo issue guidance: `buildIssueGuidance()` in `hook-utils.ts`. Generic: `buildIssueGuidance(null)`; cross-repo: `buildIssueGuidance(repo, {crossRepo:true, hostname})`.
- **DO**: When extracting from a shared module, re-export all types downstream consumers import. Verify `bun run typecheck` before committing.
