# Swiz source

Paths are relative to the repository root. Follow the [repository guide](../AGENTS.md) for issue closure and the [delivery and test guide](../scripts/AGENTS.md) for commits, pushes and tests.

## Daemon

- `src/commands/daemon.ts`: long-lived `Bun.serve` on port 7943; scope per-project state by `cwd`.
- Endpoints: `/health`, `/dispatch` (POST), `/status-line/snapshot` (POST), `/metrics` (GET), `/ci-watch` (POST), `/ci-watches` (GET).
- `swiz daemon status` fetches `/metrics`; metrics are in-memory, global and per-project.
- Bare `swiz status-line` reads no stdin JSON: `session_id` is null, so tasks/ctx segments vanish (expected). Test by piping a sanitized representative payload into `SWIZ_DIRECT=1 bun index.ts status-line`.
- LaunchAgent: `~/Library/LaunchAgents/com.swiz.daemon.plist`; `swiz daemon --install` / `--uninstall`.
- **DO**: Keep the shared daemon under `com.swiz.daemon` in the user's launchd GUI domain. Verify `launchctl print gui/$(id -u)/com.swiz.daemon` reports running and its PID owns port 7943 before live acceptance. **DON'T** substitute a daemon spawned under Codex or count its timings as service verification.
- **DO**: Run the LaunchAgent without Bun `--watch` or source `WatchPaths`; source edits otherwise restart every chat's shared service and discard warm caches. Restart through launchd after a verified repair, then check `/health`, `/metrics`, and real hook receipts. Back up the plist and preserve its verified Bun executable and environment before changing it; establish a permitted restoration route before unloading a working service.
- **DO**: In daemon-served `src/web/**` modules, use browser-resolvable imports only (`./`, `../`, `/web/...`). **DON'T** use bare package imports unless daemon adds import-map/bundling support.
- **DO**: Restart daemon after `src/web/**`, hook, or dispatch changes. If live `swiz dispatch` contradicts current code, replay raw payload with `bun hooks/<hook>.ts < /tmp/swiz-incoming/<file>.raw.json`; if standalone passes, restart the service on port 7943 and confirm fresh `swiz daemon status`.
- **DON'T** test a refusal by sending a real process ID to `POST /process/agents/kill` on the live daemon. After a failed restart it still runs the old code and can stop a user's session. Prove refusals in `src/commands/daemon/process-routes.test.ts` with a disposable `sleep` child. For a live check, first confirm the new code is loaded with `GET /process/agents`, then use only a process created for the check.
- **DO**: Use `IssueStore` (`src/issue-store.ts`) for issues/PRs/CI. Daemon `syncUpstreamState` keeps it fresh. **DON'T** use per-project file caches — `~/.swiz/issues.db` replaces them.
- **DO**: Add consumer-needed fields (`mergeable`, `url`) to `syncUpstreamState` in `src/issue-store.ts`.
- Prefer `gh api repos/{owner}/{repo}/...` for repository reads when GraphQL limits affect `gh issue view` or `gh pr list`. Never PATCH an issue closed to sidestep evidence checks.
- Keep the two-minute fetch in `src/commands/daemon/project-lifecycle.ts` independent of auto-pull. In `src/commands/daemon/git-sync.ts`, require trusted project opt-in (`swiz settings enable auto-pull --project`), a fresh upstream tip and a clean, unlocked checkout with no operation in progress. Recheck the branch, ancestry and opt-in before `--ff-only`. Test dirty, diverged and disabled projects.
- Measure the client, daemon, strategy, hook and local fallback against one deadline. Bound cleanup within the remaining time. Reserving all five seconds of a five-second inline budget yields `No execution time remains`. Test delayed daemon failure and cancellation.

## Task storage

- Use `createDefaultTaskStore()` in `src/task-roots.ts` via `getTaskRoots()` in `src/provider-adapters.ts`. Native tasks use the session ID. `src/commands/mcp.ts` uses `projectKeyFromCwd(cwd)`. Use `readTasksAcrossStores(sessionId, projectKeyFromCwd(cwd), tasksDir)` for counts and gates as in `hooks/stop-completion-auditor/context.ts`. Bare `readTasks` can miss the MCP queue.
- Keep `readSessionTasks()` in `src/tasks/task-recovery.ts` for session recovery. Merge caches with `mergeTaskStoresByRecency`. `TaskStateCache` watches the project-key directory directly.
- In hooks create tasks via `createTaskInProcess()` in `src/tasks/task-service.ts` or `createSessionTask()` in `src/utils/session-task-io.ts`.
- Stop hooks inject session tasks from `~/.claude/tasks/<session_id>/`; format `IN PROGRESS` before `COMPLETED`.
- **DO**: Use `mergeActionPlanIntoTasks(planSteps, sessionId, cwd)` in hooks that build action plans — auto-creates tasks before blocking. Call before `blockStop`/`denyPreToolUse` since those call `process.exit(0)`.

## Settings Configuration

- Separate state files for runtime data (`.swiz/context-stats.json`); never mix into config (`.swiz/config.json`).
- **DO**: Use `recordExecutionDuration()` in `src/utils/execution-timing.ts` for lint/test/typecheck timings. Preserve legacy `totalTimeMs`/`count`, the 50-sample `recentRuns` limit, source/outcome metadata, file locks, and atomic writes. Keep the stop-hook lock-acquisition timeout parameter at 250ms to leave cleanup headroom; this is not a cap on total recording time. Recording failures must not change verification results. Measure subprocesses individually with `performance.now()` and preserve parallel execution; whole-hook duration cannot substitute for individual check times.
- 3-tier resolution: `project > user > default`. Track source per value, not per group. Label with `(project)`, `(user)`, `(default)`.
- Show all effective values; never hide user/default. No shared `source` for multiple settings.
- Adding a boolean setting (global scope) requires updating `src/settings/{types,registry,persistence,resolution}.ts`, `src/commands/settings{.ts,.test.ts}`, and `src/web/components/settings-panel.tsx`.

## GitHub and Git

- Resolve repository access independently of the signing email. Keep credentials scoped to the selected repository and process. Never log credentials, proxy bodies or private endpoints. Verify the LaunchAgent environment separately from the shell.
- Keep TLS verification enabled. In `src/github-http.ts`, `githubTlsOptions()` combines Bun and macOS roots only without explicit trust configuration. Preserve the filtering in `src/dispatch/caller-env.ts`. Distinguish HTTP 407, proxy CONNECT, policy and certificate errors from service outages. A bare 403 alone cannot establish a proxy denial.
- In `src/utils/session-branch-ownership.ts`, only verified commits acquire a lease. Successful owner activity may extend expiry only for the same active checkout, session, branch and tip. Never revive an expired or released claim. At stop, check live activity and checkout cleanliness separately.

## CLI Error Handling

- Throw errors in `src/commands/` instead of `process.exit(1)`. `src/cli.ts` and `src/commands/continue.ts` handle errors via `process.exitCode = 1`. Hook scripts (`hooks/*.ts`) use `process.exit(0)`.
- Use `console.error` (not `console.log`) in CI/hook scripts. Use `debugLog` from `./debug.ts` elsewhere. `console.*` is blocked except where allowlisted in `src/debug-logging.test.ts` with a justification.
- Reference implementations: `src/issue-store.ts`, `src/manifest.ts`, `src/commands/tasks.ts`.
- **DO**: Keep guardian retry budgets command-scoped until a matching successful attempt; never expire unresolved denials on a rolling timer. In `src/guardian-review.ts`, require exactly one literal attributable `tools.exec_command` invocation within `functions.exec` wrappers and reject ambiguous wrappers; preserve support for direct command calls. Preserve `swiz:guardian-git-add-denial`; exhausting the finite retry budget permits normal approval review, never bypasses it.
- **DO**: Repair incorrect Swiz prechecks with regression evidence when they block an authorized operation; do not transfer routine execution to the user. A zero exit from Husky does not override `could not lock config file ... Operation not permitted`; verify `core.hooksPath` and generated launchers. A failed user LaunchAgent bootstrap's error 5 is ambiguous and may reach normal approval review after plist/service inspection; it is not proof of a sandbox denial or permission to bypass review.

## Skill conversion

- Test `convertSkillContent()` in `src/utils/skill-conversion.ts` in both directions. Check literal tool names and hyphenated prose such as `Read-only` and `pre-Edit` separately from `remapAllowedToolsFrontmatter()`. Verify the individual output and byte-for-byte round trips on representative files in a disposable directory. An inverse conversion can hide a forward error.

## AI Generation

- **DO**: Keep `idea`, each `streamAutoReply` pass, and the entire `humaniseAutoSteerMessage` fallback chain at a 15,000ms default. Preserve explicit overrides; report cancellation cleanup separately from generation latency.
- **DO**: Enforce native CLI tool controls in `src/ai-providers.ts`. Claude uses `tools: []`, `settingSources: []`, and `strictMcpConfig: true`; Codex uses disabled native features plus `src/utils/codex-generation-cli.ts` with an isolated cwd and `--ignore-user-config --ephemeral`, retaining authentication. **DON'T** rely on AI SDK `toolChoice`/step limits or Codex `mcp_servers={}` to disable inherited native tools.
- **DO**: Preserve idea's bounded README context, low reasoning, and `structuredOutput: "prompt"` path; parse JSON and validate with Zod before printing. Native structured output remains the default elsewhere. **DON'T** increase timeouts to hide additional structured-output agent turns.
- **DO**: Compare providers sequentially with matching inputs, fresh caches, explicit provider selection, and no timeout overrides when verifying defaults. Preview without scheduling messages; confirm steering's model-response cache to distinguish AI output from local fallback. Treat individual timings as samples, not guarantees. See [AI providers](../docs/ai-providers.md).
