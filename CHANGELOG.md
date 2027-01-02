# Changelog

## 2026-09-07

### Features

- **Remote MCP servers** — Added HTTP and HTTPS endpoints with
  `swiz manage mcp add <name> --url <url>` for selected agents. (#878)
- **MCP synchronisation** — Added `--skip-non-portable` to synchronise
  compatible servers while preserving incompatible entries. Disabled servers
  stayed local, and each agent retained its enablement and startup-timeout
  settings. (#876, b6617240)
- **Related tasks** — Creating a task surfaced relevant work from other
  sessions in the same project, including recent completions. (#836)
- **Shared project state** — Hook guidance identified which session changed
  the project's workflow state, or reported an unknown source when attribution
  was unavailable. (#848)

### Fixes

- **Project settings** — Changing settings preserved unknown fields and
  stopped before overwriting invalid or unreadable configuration and backups.
  Project settings and their backups were also excluded from Git additions.
  (#898, bfcb8f26)
- **Numeric settings** — Rejected values outside each setting's supported
  range before saving. JSON confirmations preserved numeric values, including
  zero. (#895, #896)
- **Scripted settings changes** — Accepted the literal value `help` with
  `--json` instead of silently displaying help without saving it. (#897)
- **Issue discussions** — Refreshed changed and stale comments, including
  when explicitly requested with `swiz issue sync --force`. Failed refreshes
  preserved the last complete discussion. (#861)
- **Project quality checks** — Preserved the caller's directory and reported
  the package-manager selection source. npm ownership took precedence over
  conflicting pnpm configuration; requests without enough project context
  stopped with a corrective message. (#901)
- **Hook compatibility** — Accepted null values in optional event metadata
  without discarding the event, while preserving nested and extension data.
  (#822)
- **Git commands** — Stopped treating Git's background file monitor as an
  active index writer, avoiding unnecessary waits. (#845)
- **Task creation** — Prevented duplicate-detection records from one task
  store suppressing tasks in another store. (#830)
- **Dashboard transcripts** — Kept unchanged messages stable when only usage
  telemetry changed. (#818)
- **Transcript cleanup** — Included Antigravity's nested transcript logs
  when removing old entries and honoured the selected backup option. (#828)
- **Local CLI startup** — Restored `bun run start` for running Swiz from its
  checkout. (#817)
- **Push wrapper** — Fixed HTTPS pushes failing when the desktop app supplied
  Git's helper location. Repository and index overrides stayed isolated.
  (#892)
- **Branch settings** — Rejected conflicting trunk and strict modes before
  changing settings or backups. Project overrides were honoured, and forced
  changes warned about conflicts while retaining push protection. (#899)
- **Settings sources** — Reported whether each effective setting came from
  the project, user configuration or defaults. (#900)
- **Hook settings** — Rejected unsupported session scope instead of changing
  the global hook configuration. (#894)

## 2026-09-06

### Features

- **Stranded task recovery** — Added `swiz tasks recover` to inspect or
  update native tasks missing from task tools. Changes require an explicit
  session and existing task IDs, preserving normal task safeguards.
  (c55cc185)

### Fixes

- **Codex task tools** — Directed Codex sessions to configured Swiz MCP task
  tools, avoiding separate task lists. The CLI remained available when MCP
  task tools were not configured. (05b3ae43)
- **Project quality checks** — Fixed checks using another project's package
  manager when run through the daemon. Checks now use the selected project's
  package manager. (8af12361)
- **Bun lockfile checks** — Recognised `bun.lock` and `bun.lockb` and checked
  the selected package manager's lockfile. Changes to the package manager
  declaration alone no longer triggered a dependency drift warning.
- **Unstaging files** — Allowed `git restore --staged` and `-S` without
  requiring a trash backup. Restores that overwrite working files remained
  guarded. (#867)

## 2026-07-04

### Features

- **File edits never hard-blocked, skill mandates excepted** — outside an
  active skill, PreToolUse denies on file-edit tools now downgrade to
  advisory context regardless of task-governance state. The one exception is
  skill-enforcement gates (`/commit`, `/update-memory`, and other
  invoke-the-skill-first mandates), whose denies still block so skill
  patterns keep being applied. (b72472c8)
- **File edits never blocked while a skill is active** — the PreToolUse
  dispatch strategy now downgrades denies to advisory context when the tool
  call is a file edit (Edit/Write/NotebookEdit/apply_patch) and any skill was
  invoked within the session's recency window (default: last 30 turns and 20
  minutes). Skill-driven edit flows no longer hit gate catch-22s; the deny
  reason still surfaces as context, and non-edit tools keep full blocking
  behaviour. Covers every current and future edit-blocking hook at the
  dispatch layer, in both daemon and CLI paths. (1b467585)

## 2026-07-03

### Fixes

- **Edit tool governance relaxed in task-governance gates** — the canonical
  TaskList-sync staleness check no longer denies file-edit tools (Bash still
  gates), SKILL.md-only file edits skip preToolUse blockers entirely, and
  Codex `functions.apply_patch` is recognised across the EDIT/WRITE/NOTEBOOK
  tool sets. (776c113c)

## 2026-07-02

### Fixes

- **Concurrent test-suite state bleed (#680, targeted-scope wave)** — removed
  global CWD mutation from tasks/status commands by threading an explicit
  `cwd` parameter (080be0e5), replaced the process-global console spy and
  shared module-scoped tempDir in `status.test.ts` with dependency injection
  and per-test isolation (bf6095b3), and cleared `process.exitCode` leaked by
  in-process `runTasks` error branches so the pre-push suite exits 0 when all
  tests pass (ceea5d01).
- **Issue-sync repo/cwd invariant enforced** — `syncUpstreamState` now refuses
  to sync when the target repo does not match the origin slug of its `cwd`. The
  default gh client resolves the repo from `cwd`, so a mismatch stored one
  repo's data under another's key in the shared store and let
  `removeClosedIssues` purge the victim repo's cached rows. Injected
  slug-targeted clients bypass the guard. (#711)
- **Status-line CI state reports the newest run** — the SQLite-served branch-CI
  shape blanks `workflowName`/`createdAt`/`event`, so the summary collapsed
  every run under one key and reported the oldest by array order (could show
  "passing" while the newest run failed). Recency now falls back to
  `databaseId` and empty-name runs are keyed per-run. (#712)
- **Daemon ignores placeholder cwds in project registration** —
  `DaemonBackedIssueStore` posts `cwd: "."`, which the daemon registered as a
  project: consuming a watcher slot, watching `.git` relative to the daemon's
  own cwd, and spawning a duplicate upstream-sync loop that `restoreKnownRepos`
  resurrected each startup. Registration and the sync registry now require an
  absolute path via a shared `isRegisterableProjectCwd` guard. (#716)

## 2026-06-25

### Removals

- **`pretooluse-pr-changes-skill-gate` removed** — Committing and pushing to a
  branch whose open PR has `CHANGES_REQUESTED` reviews is now allowed. The gate
  previously blocked `git commit` and `git push` until `/pr-comments-address`
  was invoked, but that created a catch-22: the commits that _address_ the
  requested changes could not be pushed without first dismissing the review,
  the wrong kind of race condition. Reviewer feedback is still surfaced by the
  Stop-time PR-feedback hooks and `pretooluse-pr-changes-branch-guard` (which
  only blocks switching _away_ from such a branch). Hook total: 151 → 150.

## 2026-06-24

### Features

- **PostToolUseFailure lifecycle event mapped** — Claude's `PostToolUseFailure`
  event is now a first-class canonical event: mapped in the Claude `eventMap`
  and public allowlist, routed as a `context` dispatch strategy, and reserved
  as unsupported for agents without it (Cursor, Gemini, Codex, Antigravity). A
  new `posttoolusefailure-retry-advisor` hook consumes the failure signal
  directly — tracking consecutive same-tool failures per session and advising a
  change of approach over a blind retry — instead of inferring failures from
  transcript scans.

## 2026-06-14

### Features

- **REQUIREMENTS.md generation gate** — A new `pretooluse-requirements-generate-gate`
  hook requires the `/generate-requirements` skill to have been used in the
  current session before any Edit/Write to `REQUIREMENTS.md`, keeping the
  product-requirements spec routed through its canonical workflow. Skipped when
  the skill is not installed or no transcript is available.
- **Kotlin/Gradle migration gates** — New-file Kotlin gating for files matching
  neighbouring Java, and a `convert-to-kotlin` requirement for Java edits in
  Gradle+Kotlin projects, with Kotlin and Gradle project detection.

### Improvements

- **Guardrail rules refined** — Governance guardrails tightened and rule-based
  stalling is now blocked.

## 2026-06-11

### Features

- **Cross-agent skill conversion improvements** — Skill installation
  translates more agent-specific constructs when converting skills between
  Claude, Cursor, Gemini, and Codex formats.

### Improvements

- **Completion-evidence predicates consolidated** — Task completion evidence
  validation (commit/file/test/note markers, CI evidence) now lives in one
  canonical `task-evidence` module imported by the task service, the
  phantom-completion gate, and the stop completion auditor, replacing five
  scattered copies.

### Fixes

- **Task-state governance hardened against bypasses** — Closed gaps found in
  a task-state mutation audit, including `skipLastTaskGuard` inconsistencies
  in the CLI `tasks` status/complete subcommands, with new guards on
  tasks-dir access via Bash, Edit, Glob, and Read.

### Security

- **shell-quote patched to 1.8.4** — Resolves a critical dependabot alert via
  a workspace override.

### Documentation

- **Task-governance gate map** — `docs/task-governance.md` documents every
  verified enforcement gate in the task lifecycle.
- **Dispatch-and-daemon system map** — New architecture doc covering dispatch
  routing, daemon endpoints, and hook execution paths.

## 2026-06-06

### Features

- **Test/lint timing stats in status line** — Full-suite test and lint runs are
  timed via hook pairs and accumulated into per-project execution stats. The
  `swiz status` command and a new status-line "checks" segment surface average
  durations and run counts, flagging slow check suites at a glance.
- **Subagent session detection** — Orchestrated subagent sessions are detected
  at dispatch time and hook enforcement (task governance, skill gates) is
  relaxed for them, so workflow subagents are not blocked by parent-session
  requirements.

### Improvements

- **Seconds/minutes duration formatting in hook messages** — A new
  `formatDurationPrecise()` helper renders durations exactly in seconds or
  minutes (`45s`, `1.5s`, `2m`, `2m 10s`). The TaskOutput timeout gate,
  push-verification retry note, and MCP channel trace ages no longer mix raw
  millisecond values into prose, and the timeout gate's deny messages now end
  with an explicit retry instruction for correcting the blocked call.
- **Quieter healthy-task feedback** — Edit/update tool calls no longer receive
  governance commentary when the task queue is in a healthy state.
- **Centralised governance constants** — Task governance and cache constants
  consolidated into one module (and thresholds doubled) instead of being
  scattered per hook.
- **De-exported internal symbols (#676)** — Continued sweep dropping the
  redundant `export` keyword on internal-only symbols across utils, jsonl,
  and task modules.

### Fixes

- **TaskList requirements scoped to Claude** — Agents without native task
  tools are no longer blocked by TaskList-recency requirements.
- **Issue self-assignment gated** — GitHub issue self-assignment is now
  gated instead of automatic.
- **Factual dispatch prompt context** — Prompt context assembled by dispatch
  sticks to observed facts.
- **Auto task transitions removed** — Tasks are never silently completed or
  deleted; every transition must be explicit via task tools.

## 2026-05-29

### Features

- **Last user-message tracking + task-governance grace** — The daemon now
  keeps each session's most recent user-message time hot in memory (fed by the
  `userPromptSubmit` hook and the transcript) and exposes it via
  `/sessions/last-user-message`. Task-governance PreToolUse blocks
  (require-tasks, governance, phantom-completion) fully relax for 3 minutes
  after a user message, so a fresh instruction is never immediately gated.

### Improvements

- **hook-utils.ts decomposition (#677)** — Extracted the hook-response /
  output-helper cluster (`denyPreToolUse`, `allowPreToolUse*`, `blockStop*`,
  `filePathGuardHook`, `emitContext`, …) into `src/utils/hook-response.ts`,
  re-exported through the preserved barrel; `hook-utils.ts` drops from 1039 to
  749 lines with zero importer changes.
- **Smaller public API surface (#676)** — Dropped the redundant `export`
  keyword on 25 internal-only symbols across `state-machine.ts`,
  `git-identity.ts`, and `collaboration-policy.ts`.
- **Full command coverage in README** — Documented all swiz commands plus the
  daemon subsystem overview.

### Fixes

- **Sandbox allows reading session tool-results** — The sandbox guard no longer
  blocks shell reads of the harness's persisted tool-result files under
  `.claude/projects/**/tool-results/`; these are the agent's own session output
  and reading them back (including via compound commands) is now permitted.

## 2026-05-26

### Improvements

- **Clearer stop git context** — Stop blockers now include branch,
  upstream, uncommitted-file, and unpushed-commit context when
  repository work must be committed or pushed before the session ends.

### Fixes

- **Task auto-promotion removed** — Finished sessions no longer create
  automatic replacement tasks from issues or fallback prompts. Follow-up
  tasks must now be created explicitly when more work remains.

## 2026-05-24

### Features

- **Humanised auto-steer text** — Scheduled steer messages are now rewritten
  into a natural, single paragraph via the AI provider layer before delivery,
  so the terminal nudge reads like a teammate's note instead of terse hook
  copy. The rewrite always uses the OpenRouter provider (`openrouter/auto`),
  which returns in ~1–2s, and fails open to the raw text when OpenRouter is
  unavailable or the call errors. The `AutoSteerStore` gained a `dedup_key`
  column so dedup keys on the original text while the humanised text is what
  gets stored and delivered, preserving cross-session dedup despite
  non-deterministic rewrites.

- **`humaniseAutoSteer` setting** — A new global boolean (default on) gates the
  rewrite. Disable it to deliver raw steer text and skip the per-steer
  OpenRouter call for cost/latency-sensitive setups.

### Fixes

- **OpenRouter default model** — The default model was changed from the dead
  `stepfun/step-3.5-flash:free` (which returned "No endpoints found") to
  `openrouter/auto`, restoring the OpenRouter path for all callers, including
  `swiz continue` and the merge-conflict resolver.

## 2026-05-21

### Features

- **Dispatch `--agent` install wiring** — `swiz install` now injects
  `--agent <id>` into every generated dispatch hook command. Installed hooks
  pass the agent identity directly in the payload so the daemon can skip
  environment scanning entirely at runtime, and the doctor's `agent-config-sync`
  check now flags existing entries that lack the flag as outdated and directs
  the user to re-run `swiz install`. Closes #667.

- **Dispatch `--agent` fast path** — `swiz dispatch` accepts a new
  `--agent <id>` flag. When set, `detectCurrentAgentFromHookPayload` reads
  `payload._agent` first and skips the full environment scan, cutting dispatch
  latency for daemon-side hook invocations.

- **Inline-script write gate** — A new `pretooluse-inline-script-write-gate`
  hook blocks shell commands that pass file-write operations as inline
  eval strings (`node -e`, `bun -e`, `python -c`, `perl -e`, `ruby -e`,
  `deno eval`, `php -r`, `pwsh -Command`, `lua -e`). Covers `writeFile`,
  `fs.promises.write`, `open(…, "w")`, `File.write`, `IO.write`, and
  equivalent patterns across all supported runtimes.

- **RSC gate** — `pretooluse-apply-rsc-gate` blocks `apply_patch` and related
  tool calls when review-requested or changes-requested state is detected,
  surfacing PR feedback before implementation continues.

- **PR workflow skill gates** — `pretooluse-skill-invocation-gate` now
  requires `/pr-qa-and-merge` before `gh pr merge` and `/pr-comments-address`
  before `gh pr checkout`, ensuring the structured review workflow runs before
  merges and branch switches during active reviews.

- **Task-subject skill gate** — The issue-workflow PreToolUse hook now blocks
  tool calls when the active task subject matches an issue-workflow pattern
  (e.g. `work-on-issue`, `resolve #N`) but no issue-workflow skill has been
  invoked in the current session, directing the agent to run the correct skill
  before proceeding.

### Improvements

- **Status-line overflow caps** — Completed task tick marks are now capped at
  10 with a `+N` overflow suffix. The same cap applies to in-progress, pending,
  and active-skills segments so the status line stays readable during long
  sessions.

### Fixes

- **Daemon unknown-session null response** — `/sessions/tasks` now returns
  HTTP 404 with `{ tasks: null }` when the session ID is not recognised instead
  of an empty-array response, allowing callers to distinguish "no tasks yet"
  from "session not known to daemon".

- **Skill gates in daemon dispatch** — Skill-existence checks that ran inside
  daemon-dispatched hooks had no `_env` context and always resolved to the
  wrong agent, causing gates to silently pass. `skillExistsForHookPayload` now
  falls back to `skillFileExists()` when `_agent` is absent from the payload.

## 2026-05-20

### Features

- **Task governance compliance tracking** — The daemon now records per-session
  task governance compliance in memory, including task activity durations.
  Compliance history survives across hook invocations so the status line and
  stop checks can surface trends rather than just snapshot state.

- **Session commit tracking** — The issue store now records commits made during
  the session alongside PR and issue data, giving stop checks and CI evidence
  validators a durable list of landed SHAs to cross-reference.

- **MCP channels toggle** — A new `mcpChannels` boolean setting controls
  whether MCP-sourced context channels are active. Toggling it off suppresses
  the associated trace log entries without requiring a daemon restart.

- **Active skills status segment** — The status line now includes a
  deduplicated list of skills invoked in the current session window, surfacing
  which workflow tools have been used without requiring a transcript scan.

- **Uncommitted files in git context** — `userpromptsubmit-git-context` now
  includes the list of uncommitted files alongside branch and PR state, giving
  the agent immediate visibility into pending changes at the start of each turn.

- **Task state in task advisor** — `userpromptsubmit-task-advisor` now
  includes the full current task state in its context block so the agent enters
  each turn with an accurate view of in-progress and pending work.

### Improvements

- **Status-line health indicators** — The tasks segment now shows a governance
  health indicator whose emoji upgrades from cautionary to confident as the
  session maintains compliance over time. A stale-sync warning fires when the
  issue store has not refreshed in more than 10 minutes, and compliance-trace
  output is suppressed when governance has been healthy for 30 seconds or more.

- **REST cache hit surfacing** — Issue-store sync now reports ETag-matched
  cache hits alongside fresh fetches, making it easier to confirm that
  conditional HTTP requests are working as expected.

### Performance

- **ETag caching for issue-store list endpoints** — The issue-store sync path
  now sends `If-None-Match` headers for list endpoints and short-circuits on
  304 responses, reducing GitHub API usage during frequent syncs.

### Fixes

- **Truncation detection for `apply_patch`** — The file-truncation guard hook
  now detects `apply_patch` operations that leave files empty or near-empty and
  blocks the session with repair guidance before the data loss is committed.

- **Task governance hardening** — Shell commands now require a minimum task
  buffer (at least one pending task) before executing. `TaskCreate` advisory
  output is capped and `update_plan` minimum entry requirements are enforced
  to reduce spurious governance traces.

- **Skill `--convert` redirect** — Passing `--convert` to the agents skill now
  surfaces a clear message directing users to `--sync`, which superseded the
  convert flow.

## 2026-05-19

### Improvements

- **GitHub rate-limit bootstrap** — `src/gh-rate-limit.ts` now seeds per-process
  budget state from `gh api rate_limit` on cold start and when budget resets,
  using `X-RateLimit-*` response headers instead of file-based local estimation.
  `src/gh-rate-limit.test.ts` was rewritten for cold-start bootstrap,
  header propagation, and retry-after behavior. (#661)

### Fixes

- **Commit author safeguards** — `git commit` now blocks placeholder author
  identities and per-command identity overrides before the commit runs, then
  verifies the landed commit before push so incorrect metadata is caught
  immediately.

## 2026-05-18

### Features

- **File truncation guard** — Swiz now detects when a post-tool edit leaves
  a source file empty or almost empty, then stops the session with repair
  guidance before accidental data loss is missed.

- **PR feedback workflow gates** — Sessions now get stronger guidance around
  pull requests with unresolved change requests, including PR comment-read
  checks, checkout protection for branches under review, and clearer context
  before implementation continues.

- **Tasks directory write protection** — Edit, Write, and NotebookEdit calls
  targeting task-store files are now blocked, extending the existing read and
  shell protections so task state stays managed through the task tools.

### Improvements

- **Settings source visibility** — `swiz settings` now shows audit-strictness
  source labels alongside the rest of the effective settings, making project
  versus global policy easier to inspect.

- **Stop-flow CI escape hatch** — CI failure blockers can now point to a
  tracking issue when a failure needs follow-up outside the current session,
  keeping stop guidance explicit without hiding the unresolved work.

### Fixes

- **Git index lock cleanup** — Git lock recovery now uses the dispatching
  directory's actual git directory and retries stale lock cleanup for up to
  10 seconds before blocking, including worktree-safe handling.

- **Auto-memory hook compatibility** — Automatic memory writes are now exempt
  from sandboxed-edit and update-memory enforcement paths, avoiding false
  blocks when Swiz is applying its own memory updates.

## 2026-05-17

### Features

- **Configurable skill recency window** — `skillRecencyMaxTurns` and
  `skillRecencyMaxAgeMinutes` can now be set per-project or globally via
  `.swiz/config.json` or the global swiz config. Skill-invocation gates
  (`pretooluse-skill-invocation-gate`, `stop-required-skills`) resolve the
  window from project → global → default (30 turns / 20 minutes).

- **Tasks directory Glob blocking** — `pretooluse-block-tasks-dir-glob` now
  intercepts `Glob` calls targeting `~/.claude/tasks/**`. Covers absolute
  expanded paths, tilde shorthand, and `$HOME`/`${HOME}` variable forms.
  Joins the existing `Read` and `Bash` hooks for complete tasks-dir coverage.

### Fixes

- **Refine-issue gate scope narrowed** — `pretooluse-skill-invocation-gate`
  no longer requires `/refine-issue` before `gh issue edit --add-label` /
  `--remove-label` when every changed label is a readiness/scheduling label
  (`backlog`, `ready`, `blocked`, `upstream`, `needs-refinement`,
  `needs-breakdown`). Type and priority label changes (`bug`, `enhancement`,
  `priority-*`) still require the skill. `gh issue create` is excluded from
  the gate entirely. Closes #630.

- **Tasks directory Bash blocking** — Added `pretooluse-block-tasks-dir-bash`
  to intercept shell commands (`cat`, `ls`, `head`, etc.) reading task JSON
  files directly. Closes the gap left by the Read-only hook.

- **Dashboard 404** — `messageFromUnknownError` was imported across a
  server/client boundary in `dashboard-state.ts`; inlined the one-liner to
  eliminate the import and fix the 404 on the web dashboard.

### Refactoring

- **DOM hierarchy** — Removed two redundant wrapper `<div>` elements from the
  header and dashboard-stats components; deleted orphaned CSS rules.

- **Test constants** — Skill-window assertions in `transcript-utils.test.ts`
  now reference `CURRENT_SESSION_USAGE_MAX_TURNS` /
  `CURRENT_SESSION_USAGE_MAX_AGE_MS` instead of hardcoded literals, so the
  tests auto-adapt if defaults change.

## 2026-05-15

### Improvements

- **Issue workflow preflight gate** — New `pretooluse-issue-workflow-gate`
  hook enforces the `work-on-issue` sequence before implementation begins.
  Blocks file edits and mutating git commands until GitHub connectivity or
  `git fetch` evidence appears in the transcript. If a linked PR head branch
  is discovered, blocks until the worktree is on that branch or the workflow
  routes to `work-on-prs`. If a target branch is declared, blocks until
  the worktree matches it. Discovery commands, branch checkout/switch, and
  branch creation are always allowed.

- **Transcript user-turn rendering** — `swiz transcript` now humanizes
  Claude Code's injected markup in user turns. `<command-name>` /
  `<command-args>` collapse to `/model`, `<bash-input>` becomes
  `$ cmd`, `<bash-stdout>` becomes `↳ output`, skill-invocation
  preambles render as `/skill-name` with the SKILL.md body elided,
  and lone `<local-command-caveat>` turns are suppressed. Detection
  is anchored to the start of a turn so embedded tags inside
  user-typed prose are preserved verbatim.

### Fixes

- **Sandbox hooks: allow safe reads** — Read-only inspection paths
  inside the sandbox guard are now permitted while writes, in-place
  edits, and shell redirects remain blocked.

## 2026-05-13

### Fixes

- **MCP permission-policy diagnostics** — Malformed or unreadable
  `.swiz/permission-policy.json` files now report the affected path
  and failure reason while missing policy files stay quiet. (#599)
- **Safer command guard behaviour** — Read-only `sed` commands are now
  allowed for file inspection, while in-place edits, redirects, and
  `tee` writes remain blocked.
- **Gemini stop-event compatibility** — Gemini AfterAgent stop events
  now map through the unified hook schema path, preventing valid
  Gemini stop payloads from being rejected.

### Improvements

- **Permission-policy pattern safety** — Unsafe permission-policy
  regex rules are skipped with clear diagnostics instead of being
  compiled blindly.

## 2026-05-09

### New Features

- **Ceremony-aware session prompts and gates** — Added end-of-day,
  mid-session check-in, morning stand-up, weekly retro, and
  unblock-myself enforcement so long-running sessions get clearer
  recovery prompts before drift turns into repeated failed actions.
  (#565, #566, #567, #568)
- **Claude search-tool SessionStart suggestion** — Added a startup
  prompt that reminds Claude sessions to use the search tool for
  unfamiliar errors, version-specific behaviour, advisories, and
  public API checks. (#577)
- **Behaviour settings in hook guidance** — Surfaced effective
  workflow and automation settings in hook context so users can see
  why Swiz is steering towards direct push, PR flow, CI waiting, or
  ceremony prompts.

### Improvements

- **Codex hook and task compatibility** — Stopped translating Codex
  planning into TaskCreate/TaskUpdate, stripped task-only hooks from
  Codex installs, kept `swiz tasks` usable in Codex, and made prompt
  and post-tool task advisors self-exempt from Codex sessions. (#570,
  #571, #572, #573, #574, #575)
- **Codex-safe hook output** — Normalised Codex hook responses so
  advisory PreToolUse output no longer includes unsupported allow
  fields while preserving the useful guidance text.
- **Project-scoped CI controls** — Allowed `ignore-ci` and
  `github-ci-gate` to be configured at project scope, making local
  repository policy override global defaults where needed. (#562)
- **Less noisy task stop blockers** — Deferred follow-up tasks with
  `Future:`, `Consider`, or `Follow-up:` prefixes no longer block
  session stop as if they were current-session deliverables. (#563,
  #580)

### Fixes

- **Daemon dispatch agent isolation** — Hook dispatch now uses the
  caller payload environment instead of daemon process globals, so
  concurrent Claude and Codex requests do not inherit each other's
  agent identity. (#576)
- **Task governance wording and state handling** — Improved task gate
  messages and state transitions so recovery guidance is clearer when
  task subjects are duplicated, stale, or completed through Codex.

### Security

- **Dependency vulnerability updates** — Updated vulnerable Hono,
  Hono node-server, Vite, protobufjs, brace-expansion, and ip-address
  dependency paths to clear the recent Dependabot security alerts.
  (#538, #539, #540, #560, #561, #578)

## 2026-04-24

### Improvements

- **Gemini CLI hook payloads accepted by canonical dispatch router** —
  `DISPATCH_CANONICAL_INBOUND_SCHEMAS` now unions the Gemini CLI hook input
  schemas (`before/after tool`, `session start/end`, `before agent`,
  `pre-compress`, `notification`) alongside Claude and Codex variants, so
  Gemini agent payloads round-trip through `swiz dispatch` without falling
  back to the unknown-event object schema.

## 2026-04-23

### New Features

- **MCP task tools for non-native agents** — Added `TaskCreate`,
  `TaskUpdate`, and `TaskList` support through `swiz mcp` so agents
  without built-in task tools can manage Swiz tasks through the same
  task system.

### Fixes

- **Codex task session detection** — Fixed Codex sessions so direct
  `swiz tasks` usage and hook-based task governance no longer trip
  Claude-only task enforcement or lose Codex session context. (#557)

## 2026-04-13

### Improvements

- **Complex GitHub command pattern matching** — Enhanced regex patterns in
  `pretooluse-skill-invocation-gate` hook to handle multi-line shell commands,
  newlines, and complex quoted arguments. Patterns now use non-greedy matching
  with `[\s\S]*?` to catch commands spread across statement boundaries, with
  `stripQuotedShellStrings()` preprocessing to expose actual operations hidden
  in quoted strings. Improves detection for `gh pr review --dismiss`,
  `gh issue edit --add-label triaged`, and `gh issue edit --remove-label backlog`
  when invoked with complex arguments or shell chaining. Added 10 new test cases
  covering multi-line commands, newlines, and complex label operations.

## 2026-04-11

### New Features

- **Event-sourced issue sync** — Added an append-only `issue_events`
  SQLite log plus a per-repo `sync_cursors` KV table so the upstream
  sync path captures intermediate state transitions (open→closed→
  reopened, label churn, `review_requested`) that the snapshot-diff
  path silently drops. `syncUpstreamState` now advances a separate
  `issue_events` cursor after each successful page fetch; a null
  client response leaves the cursor untouched so the next sync
  retries the same window. Effect handlers, pagination beyond one
  page, and retention policy remain as follow-ups. Closes #521.
- **`swiz mcp` Model Context Protocol server** — Added a stdio MCP
  server that Claude Code (and other MCP clients) can spawn. Declares
  the `experimental["claude/channel"]` capability so swiz can push
  `<channel source="swiz">` events into a running agent session. Registers a
  single `noop` tool as a reachability probe and exports
  `pushChannelEvent()` as the producer-side hook for all future
  channel events. Implementation in `src/commands/mcp.ts`.
- **Channel-delivered auto-steers** — `swiz mcp` drains the existing
  SQLite auto-steer queue by `project_key` (cwd) on a 500 ms poll and
  pushes each `next_turn` message as a `notifications/claude/channel`
  frame with `{ trigger, session_id, created_at }` meta. Auto-steers
  produced from hooks now reach a running session through the MCP
  channel path in addition to the existing AppleScript terminal path;
  the atomic SQLite dequeue ensures only one path delivers each row.
  New `scheduleAutoSteerViaChannel()` helper enqueues without the
  AppleScript terminal prerequisite. Added
  `consumeOneByProjectKey(projectKey, trigger)` to `AutoSteerStore`.
- **Auto-install swiz as an MCP server** — `swiz install` now writes a
  `swiz` entry into every known agent's MCP config file (Cursor,
  Claude Code, Claude Desktop, Gemini CLI, Junie, AI) so fresh agents
  pick up the stdio server without manual configuration. `swiz install
  --uninstall` removes the entries. Idempotent upsert via
  `installSwizAsMcpServer` / `uninstallSwizAsMcpServer` re-exported
  from `src/commands/manage.ts`.
- **Pretooluse issue-sync before checkout** — New
  `pretooluse-issue-sync-before-checkout` hook that runs issue sync
  before a `git checkout` so the agent has fresh issue/PR/CI state
  before switching branches.
- **Pending-task overflow gate** — New pre-tool guard that blocks
  Bash/Edit when the pending-task count exceeds the configured
  ceiling, with trace context for observability.
- **Forward agent env vars to daemon hooks** — Dispatch now carries
  agent-specific env vars (e.g. `CLAUDECODE_*`, `CURSOR_*`) from the
  CLI process through to hooks running under the daemon.

### Performance

- **Cap CI poll wall-clock at 15s** — `pollUntilComplete` in
  `stop-ship-checklist` had `POLL_INTERVAL_MS` equal to `MAX_POLL_MS`
  (both 15000), causing a degenerate loop that slept the full budget
  between two fetches (~30s wall time). Reduced `POLL_INTERVAL_MS` to
  5000 so the loop runs up to 3 iterations inside the 15s budget,
  leaving 50+ seconds of headroom in the 65s hook timeout. Exports
  `CIRun`, `PollDeps`, `pollUntilComplete`, and the two constants for
  unit testing via a virtual-clock injection seam. Adds 9 unit tests
  pinning AC1–AC4 in `hooks/stop-ship-checklist/ci-workflow.test.ts`.
  Closes #509.
- **Dedupe `.gitattributes` read in `stop-large-files`** — Eliminated
  the duplicate `git show HEAD:.gitattributes` subprocess in
  team-mode evaluation. `evaluateStopLargeFiles` reads once and
  threads the value through `findLargeFiles` / `checkFileSizes`.
  Total git subprocess spawns per invocation now bounded at ≤ 4
  (log + show + ls-tree + cat-file --batch) regardless of file
  count. Adds 11 unit tests covering AC1–AC4 in
  `hooks/stop-large-files.test.ts`. Closes #510.

### Fixes

- **Use `buildContextHookOutput` for trace visibility** — Fixed hooks
  that were emitting raw context strings instead of structured
  `ContextHookOutput`, preventing trace context from being visible in
  the debug log pipeline.

### Tests

- **Serialize issue-sync tests for `--concurrent`** — Added gate
  serialization around issue-sync test modules that share mutable
  mock state, preventing races under `bun test --concurrent`.

### Chore

- **Sync `pnpm-lock.yaml` with MCP SDK add** — Added
  `@modelcontextprotocol/sdk@1.27.1` to the pnpm lockfile and
  upgraded the zod peer from 3.25.76 to 4.3.6 to match
  `package.json`.

## 2026-04-10

### Performance

- **Batch per-package git diffs in `stop-lockfile-drift`** — Replaced
  the serial per-package `git diff` loop with a single batched call
  plus parallel lockfile detection. Closes #512.

### Refactoring

- **Consolidate hook utilities and resolve type errors** — Merged
  duplicated hook-side helpers into canonical locations and resolved
  lingering type errors that were hiding behind `any` casts.
- **Replace `preToolUseAllow("")` with empty object in offensive-language**
  — The offensive-language hook now returns `{}` instead of
  `preToolUseAllow("")`, eliminating a no-op call and a misleading
  empty-string reason in trace logs.
- **Consolidate duplicated patterns in auto-steer** — Extracted shared
  helpers out of the auto-steer family of modules for readability.

### Fixes

- **Use `PreCompact` schema for `preCompact` validation** — Dispatch
  was validating `preCompact` events against the generic session
  schema, missing the `PreCompact`-specific fields. Added a dedicated
  `preCompactHookInputSchema` alias and wired it into the dispatch
  route.
- **Aggressively deny when lock cannot be removed** — The
  git-index-lock hook now denies the tool call when a stale lock file
  cannot be removed, rather than silently allowing the operation to
  proceed.

### Tests

- **Deterministic path in `stop-auto-continue` tests** — Updated tests
  to use a deterministic transcript path and fixed the lint cleanup.
- **Cross-platform immutability in git-index-lock test** — Replaced
  platform-specific chmod with a cross-platform immutable-file shim.
- **Unset `CLAUDECODE` env var in Codex sanitization test** — Isolated
  the Codex sanitization test from parent Claude Code env leakage.

## 2026-04-09

### Refactoring

- **Extract doctor checks runner module** — Moved `swiz doctor`
  check collection, report rendering, and summary/error assembly into
  `src/commands/doctor/check-runner.ts`, leaving `doctor.ts` to define
  checks and wire the command entrypoint.

- **Extract doctor cleanup module** — Moved the `swiz doctor clean`
  cleanup runner, session discovery, backup pruning, transcript
  truncation, and daemon stop/restart flow out of
  `src/commands/doctor.ts` into `src/commands/doctor/cleanup.ts`,
  leaving `doctor.ts` as a thinner diagnostics and command entrypoint.

### Fixes

- **Codex PreToolUse compatibility** — Sanitized Codex hook output so
  PreToolUse allow responses no longer emit unsupported `suppressOutput`
  or `permissionDecision: "allow"` fields while still preserving advisory
  context and rewritten tool input.

## 2026-04-07

### New Features

- **Transcript dispatch concurrency metrics** — Added `getActive()`,
  `getQueueDepth()`, `getMaxConcurrent()` accessors to
  `TranscriptDispatchConcurrencyGate`, integrated into daemon `/metrics`
  endpoint and `swiz daemon status` output.
- **Document transcriptMonitorMaxConcurrentDispatches** — Added setting
  documentation to README daemon settings table.

### Refactoring

- **Extract doctor skill and plugin fix helpers** — Moved the
  skill-conflict, invalid-skill, and plugin-cache check/fix pipeline out
  of `src/commands/doctor.ts` into `src/commands/doctor/fix.ts`, reducing
  the command file size while preserving `swiz doctor` and
  `swiz doctor --fix` behavior.
- **Discriminated kinds for doctor skill dispatch** — Replaced
  string-matching `reason` dispatch with `InvalidSkillKind` union
  and `switch(entry.kind)` in `fixInvalidSkillEntries`.
- **Register inline doctor checks** — Extracted all inline checks from
  `collectDoctorChecks` into `DiagnosticCheck` objects registered via
  `ALL_CHECKS` array. Extended `DiagnosticContext` with `store` for
  side-data.
- **Extract task list reconciliation** — Moved parsing, normalization,
  and reconciliation functions from `posttooluse-task-sync.ts` into
  canonical `src/tasks/task-list-reconciliation.ts` module. Enables
  reuse beyond hook context.

### Fixes

- **Respect project-level memory-word-threshold** — Fixed
  `pretooluse-claude-md-word-limit` hook to use `resolveNumericSetting()`
  for reading project-level configuration instead of relying on
  dispatch payload injection. Now respects `swiz settings set
  memory-word-threshold <N> --project` overrides.
- **Type-enrich dispatch payload** — Introduced `EnrichedDispatchPayload`
  interface with typed `_effectiveSettings` and `_projectState` fields,
  eliminating unsafe `Record<string, any>` casts in dispatch execution.

## 2026-04-06

### New Features

- **Field-level sync diffs** — GitHub sync logging now shows
  specific field changes (e.g., "title: old → new") instead of
  generic "data changed" messages. Includes array deltas and
  human-friendly field labels.
- **Agent-hook-schemas 0.2.0** — Upgraded to v0.2.0 with
  bundling fix and JsonLike type replacing `unknown`.

### Refactoring

- **Extract changelog staleness to submodule** — Moved
  `checkChangelogStaleness` from `stop-auto-continue.ts` into
  `hooks/stop-auto-continue/changelog-staleness.ts`.
- **Remove orphaned hook scripts check** — Removed
  `findOrphanedHookScripts` and related fix logic from
  `swiz doctor`.
- **Remove prPoll infrastructure** — Removed prPoll hook,
  manifest entry, and LaunchAgent infrastructure.
- **Replace unknown with JsonLike** — Replaced
  `Record<string, unknown>` casts with typed `JsonLike` across
  schemas and NFKC normalization.
- **Merge task hooks** — Consolidated task sync and task
  governance into single merged modules.

### Fixes

- **README hook counts** — Updated hook counts and fixed time
  format test regex for date-fns PPpp format.
- **Schema optionality** — Made `shellHookToolInputSchema`
  command field optional.
- **Task visibility** — Hidden total count from task display;
  enhanced time context in hooks.
- **Dispatch validation** — Accept MCP tool responses in
  postToolUse validation.

## 2026-04-05

### Refactoring

- **Phase 2.2.2.1: stop-pr-description extraction** — Extracted
  into canonical 6-module architecture (types, context,
  format-validator, completeness-validator, action-plan,
  evaluate, wrapper). Reduced from 142 to 26 lines in wrapper.
  Added 12 comprehensive tests covering all validators and
  output formatting.
- **Phase 2.2.2.2: stop-pr-changes-requested extraction** —
  Extracted into canonical 6-module architecture (types,
  context, review-validators, review-data-fetcher,
  action-plan, evaluate, wrapper). Reduced from 262 to 23 lines
  in wrapper. Added 10 comprehensive tests covering review
  state detection and blocking message formatting.

### Phase 3.0 Planning

- **Hook extraction roadmap established** — Identified 32+
  remaining non-modular hooks as Phase 3.0 candidates.
  Planned 4-phase pipeline: verification, execution (5-6
  extractions per batch), Phase 4.0 consolidation. Canonical
  6-module pattern proven across 4 hooks.

## 2026-04-04

### New Features

- **Task repair command** — Added `swiz tasks repair`
  to reconstruct task files from the audit trail, fixing
  missing or status-inconsistent tasks. Supports `--dry-run`
  to preview changes without modifying files, and `--json`
  for structured output with typed repair actions.
- **Automatic task recovery** — When a task file is corrupt
  or partially written, task reads now automatically
  reconstruct from the audit log instead of silently
  dropping the task.
- **In-memory task state** — Task counts now update
  instantly after TaskCreate/TaskUpdate without waiting
  for disk writes, eliminating stale count displays
  (closes [#506](https://github.com/mherod/swiz/issues/506)).
- **Completion rate limiter** — Task completions are now
  throttled to prevent rapid-fire batch completions from
  bypassing governance checks (max 2 per 5-second window).
- **Audit log verification module** — Added `readAuditLog`,
  `getLastAuditEntry`, `verifyAuditEntry`, and
  `appendAuditEntry` APIs for structured audit log access.

### Bug Fixes

- **Task loss during push events** — A single corrupt or
  partially-written task file no longer causes all tasks in
  the session to disappear. Each file is now read
  independently with per-file error isolation.
- **Session cleanup race condition** — Fixed concurrent test
  failures caused by global event state cleanup interfering
  with other sessions. Cleanup is now scoped per-session.
- **Last-task completion gate** — Completing the final task
  is now permitted when the git working tree is clean,
  removing unnecessary friction at session end.
- **Hook self-heal** — Session start now verifies dispatch
  entries are present in settings even when the manifest
  hash hasn't changed, catching cases where settings were
  overwritten externally.
- **Hook self-repair** — Broken PreToolUse hooks no longer
  block edits to their own source file, preventing
  unrecoverable deadlocks.

### Improvements

- **Faster task lookups** — The require-tasks hook now uses
  cached reads via the daemon's TaskStateCache when
  available, reducing disk I/O on every tool call.
- **Session fs.watch coverage** — Active sessions
  automatically get filesystem watch coverage for native
  task writes when dispatched through the daemon.
- **Task count guidance** — After task operations, context
  now suggests creating two pending tasks: a verification
  step and a broader next-step task.

## 2026-04-03

### Performance Analysis: `stop-personal-repo-issues`

Audited `hooks/stop-personal-repo-issues` and surrounding utilities for performance
inefficiencies. Filed 7 issues:

- **perf(git): cache `getRepoSlug` per-cwd** — `git remote get-url origin` spawned 4 times
  per hook invocation for the same cwd; module-level cache eliminates 3 redundant subprocesses
  ([#499](https://github.com/mherod/swiz/issues/499), priority-high).
- **perf(stop): parallelize independent awaits in evaluate** — `readProjectState` and settings
  import have no dependency on PR/issue fetches but are awaited sequentially
  ([#500](https://github.com/mherod/swiz/issues/500)).
- **perf(stop-auditor): parallelize sibling session CI evidence scan** — `findCiEvidenceInSiblings`
  and `findCiEvidenceInAllSessions` loop sequentially over sessions with `readSessionTasks`
  ([#501](https://github.com/mherod/swiz/issues/501)).
- **perf(git): cache `getDefaultBranch`** — up to 5 sequential git subprocesses per call with
  no caching ([#502](https://github.com/mherod/swiz/issues/502)).
- **fix(stop): add `--limit` to `gh issue list` fallback** — CLI fallback path has no explicit
  bound ([#503](https://github.com/mherod/swiz/issues/503)).
- **refactor(stop): extract shared `feedbackPrCount`** — identical function defined in both
  `context.ts` and `action-plan.ts`
  ([#504](https://github.com/mherod/swiz/issues/504)).
- **fix(cooldown): remove dead `|| false` conditions** — redundant `|| false` in `isInCooldown`
  and `updateCooldown` ([#505](https://github.com/mherod/swiz/issues/505)).

## 2026-04-02

### Fixes

- **Daemon transcript monitor cooldown** — The worker-thread `TranscriptMonitor` stub for
  `CooldownRegistry.checkAndMark` always returned `false`, so hook cooldown never blocked
  daemon-triggered `postToolUse` / `notification` dispatches. Worker IPC now correlates
  `requestId` + `hookId` and awaits `cooldownCheckResponse` from the parent; the monitor
  awaits `checkAndMark` (sync or async). Added `transcript-monitor.test.ts` coverage
  (closes [#467](https://github.com/mherod/swiz/issues/467), commit `3d1b925`).

## 2026-03-29

### Improvements

- **Three-layer task dedup** — `subjectsOverlap` in `src/subject-fingerprint.ts` now
  uses phrase synonyms, stemmed+synonymized canonical word overlap, and semantic domain
  classification with workflow pipeline detection. Catches duplicates like
  "Run Collaboration Guard" / "Execute Task Preflight" and "Verify working tree is clean" /
  "Stage all uncommitted changes" that previously slipped through.
- Extracted `canonicalWords`, `wordOverlapRatio`, `domainOverlap`, and `hasSharedActionVerb`
  helpers to reduce `subjectsOverlap` cyclomatic complexity from 20 to under 10.

## 2026-03-28

### New Features

- **In-process task creation** — `createTaskInProcess()` in `src/tasks/task-service.ts`
  provides a core task creation utility with no console side-effects, usable from hooks
  and services without subprocess overhead. `createSessionTask()` in hook-utils now calls
  it directly instead of shelling out to `swiz tasks create`.
- **Shell string stripping** — `stripQuotedShellStrings()` in `hooks/utils/shell-patterns.ts`
  for safe command token matching after removing quoted content.

### Refactors

- Extracted issue-store replay logic into `src/issue-store-replay.ts` (net -426 lines).
- Reduced `createSessionTask` cyclomatic complexity from 14 to under 10 by extracting
  `writeSentinel`, `buildTaskCreateArgs`, and `createTaskViaSubprocess` helpers.
- `PromptAgentOptions` now extends `PromptOptions` for signal/timeout instead of duplicating fields.
- Simplified hook test files by reducing boilerplate across 6 test suites.

### Fixes

- Removed task recovery hooks that spawned ghost tasks.
- Staleness check now skips when an `in_progress` task exists.

## 2026-03-27

### New Features

- **Audit strictness control** — Added a new `audit-strictness` setting for
  governance enforcement, with `strict`, `relaxed`, and `local-dev` modes
  available in settings output and the web settings panel (#402).

- **Multi-layer Codex hooks discovery** — Codex CLI now discovers hooks from both
  global (`~/.codex/hooks.json`) and per-project (`<cwd>/.codex/hooks.json`) layers,
  matching the behavior of Claude Code, Cursor, and Gemini. `swiz hooks`, `swiz status`,
  and `swiz doctor` now aggregate and report all active hook layers (#405).

### Fixes

- Fixed daemon session API drift by adding a compat shim that remaps legacy field names
  (`selectedProject`, `selectedSession`, `limits`) to current API contract names
  (`selectedProjectCwd`, `selectedSessionId`, `limitProjects`). Old clients continue to
  work without requiring updates (#404).

## 2026-03-25

### Fixes

- Fixed `stop-quality-checks` hook running unconditionally — it now
  exits early unless `_effectiveSettings.qualityChecksGate` is
  explicitly `true`, making the hook opt-in by default.
- Fixed JSON extraction in hook output parser — replaced
  `lastIndexOf("{")` with reverse-line scanning so hooks that emit
  non-JSON lines after their JSON object are parsed correctly,
  eliminating `invalid-json` dispatch failures (closes #374).
- Fixed opaque malformed-input failures in `stop-auto-continue` —
  schema parse errors now log structured details; added hint for
  "Requested entity was not found" model errors.
- Fixed web mascot not updating when `src` prop changes — `<img>` is
  now force-remounted via `key` prop on source change.

### Refactors

- Extracted `isQualityChecksEnabled` helper from `stop-quality-checks`
  `main()`, reducing cyclomatic complexity from 11 to 10. Helper is
  exported and covered by unit tests.

## 2026-03-24

### New Features

- **Session-start self-heal pause** — full uninstall (`swiz uninstall`)
  now pauses the session-start self-heal hook so manifest drift does
  not silently re-add hooks after removal (#353).
- **CI completion notifications** — the daemon now notifies when
  watched CI runs complete (#334).
- **Dispatch timing logs** — structured phase-level timing is now
  logged per dispatch for diagnosing latency.
- **Quality checks gate** — new `qualityChecksGate` setting controls
  whether lint and typecheck run on session stop. Configurable at
  both global and project scope.
- **Project-scoped auto-continue** — `autoContinue` can now be
  overridden per-project, not just globally (#345).
- **Terminal and shell detection** — improved detection of terminal
  emulator and shell environment for hook behaviour.
- **Dismissive session-deferral detection** — the offensive language
  hook now catches "requires its own dedicated session" and similar
  premature-completion patterns.
- **Manifest `requiredSettings` filtering** — hooks can declare
  required settings; the dispatcher skips them at zero cost when
  those settings are disabled (#348).
- **"Stop hook" reframing detection** — the offensive-language hook
  now blocks agents that reframe user feedback as coming from a
  mechanical stop hook rather than authoritative instruction.
- **Auto-steer deferred for chat apps** — auto-steer is now skipped
  when the active application is a chat interface, avoiding phantom
  keystrokes in non-terminal windows.

### Fixes

- Fixed `swiz settings` CLI and web panel showing toggles in
  different orders — both now follow the registry canonical
  order (#352, #353).
- Fixed `swiz settings` label padding inconsistency — labels now
  align dynamically to the longest entry (#352).
- Fixed `swiz dispatch` subprocess hanging indefinitely after
  writing its result — open SQLite handles kept the event loop
  alive in CLI mode.
- Fixed `hasGitPushForceFlag` treating `--force` after `--` as a
  flag instead of a refspec — the end-of-flags sentinel is now
  handled correctly.
- Fixed session `autoContinue` unconditionally overriding project
  settings — now optional with nullish coalescing (#350).
- Fixed dollar-sign interpolation in `computeProjectedContent`
  inflating projected content when replacement strings contain
  shell examples (#354).
- Fixed stop-memory-size hook re-triggering repeatedly — added
  1-hour cooldown and 5-minute CLAUDE.md recency skip.
- Fixed reflection filler suggestion re-triggering after reflection
  was already completed — now checks CLAUDE.md mtime.
- Fixed `personalRepoIssuesGate` missing from CLI settings
  display (#346).
- Fixed worker pool deadlock and error recovery in daemon dispatch.
- Fixed `Bun.Transpiler` eagerly initialising at module load —
  deferred to first use so model-related tests don't fail when the
  transpiler is unavailable.
- Extended pre-push test timeout from 60 s to 600 s to prevent
  false-positive CI failures on slower machines.

## 2026-03-21

### New Features

- **Anthropomorphic fatigue detection** — the offensive language hook now
  catches 7 new patterns where agents claim time pressure, fatigue, or
  "fresh session" needs to justify stopping work. Covers fake duration
  claims, "not going to rush" reframing, "dedicated attention" stalling,
  sunk-cost commit counting, and fabricated time-cost claims.

### Changed

- **Offensive language hook now runs first** — moved `stop-offensive-language`
  to position 1 in the stop hook chain, ahead of `stop-completion-auditor`
  and all other stop hooks. Lazy language patterns are now caught before
  task completion or git status checks can fire.

### Fixes

- Fixed file permission mode on `posttooluse-task-audit-sync.ts` (644 → 755).

## 2026-03-20

### New Features

- **Idle project eviction** — the daemon now automatically frees
  memory for projects with no activity for one hour. Caches, file
  watchers, and sync timers are torn down and transparently
  re-registered on the next dispatch.
- **Backlog-deferral detection** — the offensive language hook now
  catches agents dismissing open issues as "backlog for future
  work", preventing premature session completion.

### Bug Fixes

- Settings changes now take effect in the daemon immediately
  instead of waiting for the cache TTL to expire. (#330)
- Projects can now configure `largeFileAllowPatterns` in
  `.swiz/config.json` to exempt known large files (e.g. test
  fixtures) from the large-file stop hook. (#329)
- Hook dispatches now receive the correct project working
  directory via `SWIZ_PROJECT_CWD`, fixing package-manager
  detection in multi-project daemon setups. (#328)

## 2026-03-17

### New Features

- **Skill-aware hook routing** — hooks now detect installed skills and
  route agents to the appropriate skill when problems are detected. (#324)
  - `stop-branch-conflicts.ts` → routes to `/pr-salvage` when branch
    is 50+ commits behind main
  - `posttooluse-pr-create-refine.ts` — new PostToolUse hook suggests
    `/refine-pr` after `gh pr create` with thin description
  - `stop-gdpr-data-models.ts` — new Stop hook suggests `/gdpr-analysis`
    when uncommitted changes touch user-data model files
- **Task auto-transition** — `pending` tasks automatically transition
  to `in_progress` when completed via `swiz tasks complete`.
- **Hook dispatch logs view** in the web dashboard.
- **Agent SDK integration** for `swiz continue` — uses in-process SDK
  instead of spawning CLI, with auto-approval, streaming, and message
  stream logging.
- **Progress spinner** for `swiz continue`.
- **Lefthook config validator** script.
- **OpenRouter AI provider** support.
- **Nested step hierarchies** in action plans.
- Structured tool rendering with category icons in dashboard.
- Dock navigation with project selector in dashboard.
- Motion tab indicator and view transitions in dashboard.
- NumberTicker animated stats and AnimatedBeam data-flow component.
- Parse task notifications and bash/interruption tags in transcript view.

### Bug Fixes

- Error handling in skill-routing hooks (safeParse, merge-tree guard).
- Allow edits to any markdown file without task gate.
- Forward stop hook block output to stdout in dispatch engine.
- Guard settings panel against stale defaults.
- Trigger issue sync on `git pull` and `git fetch`.
- Detect `gh api` REST PATCH closes for daemon sync.

### Improvements

- Flattened DOM hierarchy across dashboard views (session-nav,
  settings-panel, SessionMessages, transcript).
- Pre-prepared SQLite statements and batch deletes in issue store.
- Extracted view tabs, sub-components, and comprehensive design system
  with tokens.
- Added Agent SDK in-process usage rule to CLAUDE.md.

## 2026-03-15

### New Features

- Added animated number tickers to header stats and dashboard
  performance metrics — counters now spring-animate when
  values change.
- Added animated beam component for illustrating data flows
  between UI elements, powered by motion/react.
- Added sliding tab indicator with spring physics to the
  dashboard view toggle.
- Added staggered entrance animations to header stat chips.
- Added crossfade view transitions when switching between
  dashboard tabs.
- Added Issues, Tasks, and Transcript as dedicated full-page
  views in the dashboard navigation.

### Improvements

- Established a comprehensive design token system with
  standardised spacing scale, colour palette, shadow depths,
  and border radius variables.
- Aligned task and issue card styling to share consistent
  spacing, font sizes, border radius, and colour tokens.
- Reduced visual density across dashboard panels with
  tighter, more consistent spacing.

## 2026-03-14

### New Features

- Added REST API fallback for issue, PR, release, label,
  milestone, repo, workflow, secret, variable, and environment
  list commands — data fetches now degrade gracefully when
  GraphQL is rate-limited. (#294)
- Added session search and filter input to the dashboard.
- Added `--since`, `--until`, and `--hours` flags to
  `swiz transcript` for time-window filtering. (#288)
- Added `swiz issue cache-bust` subcommand to actively
  invalidate the issue store cache.
- Added native task-tool hints when listing incomplete tasks
  from a prior session — shows the correct tool name for the
  current agent (e.g. TodoWrite for Cursor). (#290)
- Added configurable dirty-worktree threshold setting to
  control when the commit gate fires.
- Added Tailwind CSS support to the daemon web UI.

### Bug Fixes

- Fixed REST fallback returning empty results for workflow
  runs due to mismatched response shape normalisation.
- Fixed status line showing empty data on API failure —
  now serves stale cached data with a 1-hour TTL instead.
- Fixed `ci_green:` evidence requiring a traceable commit SHA
  or run ID to prevent unverifiable CI claims.
- Fixed task evidence validation rejecting valid prefixes
  (`conclusion:`, `run:`, `no_ci:`). (#300)
- Fixed pre-existing dismissal hook missing cross-session
  patterns by scanning the full transcript. (#293)
- Fixed false task-gate exemptions when quoted argument
  values contained diagnostic keywords.
- Fixed concurrent auto-save conflicts in the settings panel
  by queuing retries instead of overlapping requests.
- Fixed push-wait cooldown reads returning zero due to
  synchronous file API race condition.

### Improvements

- Improved daemon performance by coalescing concurrent
  fetches and snapshot recomputations per project.
- Improved status line fetch reporting with discriminated
  error/stale/ok status indicators. Dashboard now surfaces
  fetch errors with red indicators.
- Improved hook deadlock recovery by exempting `ps`, `lsof`,
  `trash`, and `wc` from the task gate. (#297)
- Improved git index lock hook with more aggressive retry
  and graceful handling of missing `lsof`.

## 2026-03-13

### New Features

- Added live agent process tracking to the dashboard — sessions now
  show "Active now" based on verified running processes rather than
  message recency alone. (#274)
- Added global settings configuration to the dashboard, allowing
  management of Ambition mode, auto-continue, PR merge mode, and
  memory thresholds directly from the web UI.
- Added project settings page with collaboration mode, PR merge
  mode, and strict main-branch controls.
- Added project status dashboard with Vercel configuration at
  swiz.dev.
- Added GitHub CI status display to the status line, showing
  per-workflow run summaries with caching.
- Added session process controls and inline delete confirmation
  to the dashboard.
- Added task timing metadata with elapsed duration tracking.

### Bug Fixes

- Fixed stop-hook cooldown being too long (5 minutes instead of
  30 seconds), causing the hook to appear non-functional. (#277)
- Fixed daemon LaunchAgent restart behaviour — now auto-restarts
  on crashes without requiring manual intervention.
- Fixed dashboard rendering performance by memoising expensive
  computations and reducing redundant array operations. (#279)
- Fixed zero-value metrics being shown in dashboard stats.
- Fixed repeated transcript messages not being grouped correctly.

### Improvements

- Refactored `src/commands/tasks.ts` — extracted `EvidenceValidator`
  and `TaskService` into `src/tasks/` modules, reducing the command
  file from 1029 to 330 lines of pure CLI parsing. (#282)
- Improved `swiz tasks` and `swiz status` latency by using the
  session metadata index for O(1) lookups instead of scanning
  transcript files. (#276)
- Improved issue mutation replay performance by parallelising
  pending mutations with per-issue ordering. (#280)
- Improved daemon cache efficiency by bounding caches with LRU
  eviction and exposing cache hit/miss metrics.
- Improved framework and provider detection speed by converting
  blocking file I/O to async operations.
- Added swiz-buzz brand logo to the dashboard header.

## 2026-03-11

### New Features

- Added a live daemon dashboard with project activity, session timelines,
  dispatch counts, and per-session tool usage insights.
- Added CI watch integration in push workflows, including daemon-backed
  notifications when runs complete.
- Added daemon status and metrics visibility for quicker runtime checks of
  hook dispatch behaviour.

### Bug Fixes

- Fixed daemon web module loading by serving browser modules with the correct
  MIME type and handling favicon requests without noisy 404s.
- Fixed dashboard UX issues including panel layout stability, reduced flicker,
  and prioritised display of active sessions.

### Improvements

- Improved dashboard responsiveness by moving web asset routing into Bun's
  route table for more direct request handling.
- Improved stop-flow guidance by surfacing clearer human-required actions when
  maintenance or release steps are still pending.
- Consolidated LaunchAgent management into `src/launch-agents.ts` so daemon
  install/uninstall, prPoll installation, and cleanup daemon stop/restart all
  share one implementation for plist path resolution and `launchctl` actions.

## 2026-03-09

### Bug Fixes

- Fixed stop-flow behaviour when transcript analysis is unavailable: swiz now
  prints a ready-to-run continuation prompt instead of leaving the session
  blocked without actionable guidance. (#57)
- Fixed commit workflow behaviour in collaborative repositories by preventing
  direct commits to the default branch and guiding users to the safer path.
  (#226)
- Fixed state transition behaviour after commits on branches without valid
  upstream tracking, reducing incorrect review-state carryover. (#224)

### Improvements

- Improved task lifecycle reliability by applying strict shared session ID
  validation across task hooks before reading or writing task files.

### New Features

- Added `posttooluse-task-notify.ts`: async PostToolUse hook that delivers native
  macOS notifications for task lifecycle events — a `+` bell on `TaskCreate` and
  a status glyph (`▶`/`✓`/`✗`) on status-changing `TaskUpdate` calls. Resolves
  the task subject via `getSessionTaskPath()` for update events. Registered in
  the manifest with matcher `TaskUpdate|TaskCreate` and `async: true`.
- Added PR poll LaunchAgent (`swiz install --pr-poll`): polls GitHub notifications
  every 5 minutes for new PR activity (reviews, comments, mentions) and delivers
  a native macOS notification per item via `swiz-notify`.
  - `src/pr-notify.ts`: fetches `gh api /notifications` filtered to
    `subject.type === "PullRequest"` since `lastPolledAt`; persists state to
    `~/.swiz/pr-poll-state.json`.
  - `hooks/prpoll-notify.ts`: resolves the `swiz-notify` binary, maps notification
    reasons (`review_requested` → "Review requested", `comment` → "New comment",
    etc.) and delivers one notification per item.
  - `src/commands/install.ts` `installPrPoll()`: writes
    `~/Library/LaunchAgents/com.swiz.prpoll.plist` with `StartInterval: 300`
    and loads it with `launchctl load`.
- Added `HookGroup.scheduled?: boolean` to `src/manifest.ts`: marks events
  dispatched by external schedulers (LaunchAgent). `swiz install` skips scheduled
  groups when writing agent configs; `validateDispatchRoutes` skips them in the
  agent `eventMap` completeness check. `DISPATCH_ROUTES` in
  `src/dispatch/index.ts` includes `prPoll: "blocking"` so
  `swiz dispatch prPoll` routes correctly.
- README: 80 → 81 hooks, 10 → 11 event types; added `### PrPoll (1)` section
  documenting the scheduled dispatch model and `swiz install --pr-poll` usage.

### Fixes

- Committed file-mode change on `hooks/prpoll-notify.ts` (100644 → 100755)
  applied by the Biome formatter during the pre-push linting pass.

## 2026-03-08

### Fixes

- Reverted `subagentError` canonical event (`DISPATCH_ROUTES`, agent `eventMap`
  entries, manifest, CHANGELOG). `SubagentError` is not a real Claude Code hook
  event — the official list includes `SubagentStart` and `SubagentStop` but not
  `SubagentError`. The incorrect addition caused `~/.claude/settings.json` to
  emit an "Invalid key in record" validation error that silently skipped all hook
  configuration. Fixed the trailing comma in `settings.json` that prevented
  `swiz install` from parsing the file.

## 2026-03-07

### New Features

- `emitContext` in `hook-utils.ts` now automatically appends the current
  project state and allowed transitions (`State: <state> → [<next>, ...]`)
  to every PostToolUse `additionalContext`. The state line is injected only
  for PostToolUse events; SessionStart hooks manage their own state context
  to avoid breaking size budgets.
- `sessionstart-health-snapshot.ts` now injects the current project state
  and allowed transitions into the session context at startup, giving the
  agent immediate awareness of the current work phase.
- All 10 PostToolUse hooks now use the shared `emitContext` helper for
  their `additionalContext` output instead of inline `console.log(JSON.stringify(…))`.
  This consolidates state injection into a single code path.
- Added `sessionSwizSettingsSchema`, `projectSettingsSchema`, and
  `swizSettingsSchema` Zod schemas to `src/settings.ts` with explicit
  min/max constraints on all numeric fields (e.g. `narratorSpeed: min(0)/max(600)`,
  `memoryLineThreshold: int().min(1)`, `prAgeGateMinutes: int().min(0)`).
  `stateHistoryEntrySchema.timestamp` now enforces `.min(1)`.
- Added `--state <state>` as a required flag for `swiz tasks create`,
  `swiz tasks complete`, and `swiz tasks status` subcommands, ensuring
  every task operation records the current project work phase.

## 2026-03-06

### New Features

- Expanded `swiz dispatch` event coverage to include `notification`,
  `subagentStart`, `subagentStop`, and `sessionEnd` canonical events.
  Dispatch routing table, agent `eventMap` entries, and test fixtures
  updated in sync. (#137 test fixtures fixed in e4057fc.)

  Example: inject context on subagent start via `.swiz/config.json`:

  ```json
  {
    "hooks": [
      {
        "event": "subagentStart",
        "hooks": [{ "file": "hooks/my-subagent-init.ts" }]
      },
      {
        "event": "sessionEnd",
        "hooks": [{ "file": "hooks/my-session-cleanup.ts", "async": true }]
      }
    ]
  }
  ```

  Invoke manually: `swiz dispatch subagentStart < payload.json`
- Added slow-hook performance logging to `swiz dispatch`: when a hook
  takes longer than a configurable threshold, a warning is emitted with
  the hook name and elapsed time for easier diagnosis of sluggish hooks.
- Extended `swiz doctor` with an installed-config-scripts check that
  walks all configured agent settings files and verifies every script
  path referenced in hook command strings exists on disk and has execute
  permission. Uses a recursive command extractor (`collectCommandStrings`)
  that handles arbitrary JSON nesting depth and recognises `command`,
  `scripts`, `run`, and `args` keys. Quoted paths (double- and
  single-quoted) and `~/`/`$HOME/` expansions are handled correctly.
- Added source attribution to `swiz doctor` installed-config-scripts
  errors: each missing or non-executable path is labelled `(manifest)`
  or `(config)` so users can locate the definition without guessing.
- Implemented `swiz doctor --fix` repair mode for orphaned hook scripts
  (renames to `.disabled-by-swiz-{timestamp}`) and for missing
  config-referenced scripts (creates a minimal `#!/usr/bin/env bun`
  stub with `chmod 0o755`). The runner pre-computes the orphaned list
  and passes it to both the check and the fix to avoid redundant scans.
- Added `swiz doctor` manifest handler path validation check: verifies
  that every `file` field in the manifest resolves to an existing path
  under `hooks/`, catching regressions when hook files are renamed or
  deleted without updating the manifest.
- Added cross-agent skill conversion to `swiz skill` with tool
  remapping: translates agent-specific tool names (e.g. `Shell` ↔
  `Bash`) when converting skills between Claude Code and Cursor formats.
- Added cap of 4 in-progress tasks to `pretooluse-require-tasks` hook,
  preventing task-list bloat that could mask completed work.

### Refactors

- Replaced the two-level hardcoded hook-command walker in `swiz doctor`
  with a fully recursive `collectCommandStrings` function. The new
  implementation handles JSON values at any nesting depth and is shared
  between the existence/permission check and the dispatch-event extractor.
- Extracted `collectInstalledConfigScriptPaths` as a shared helper used
  by both `checkInstalledConfigScripts` and `collectExecutableScriptPaths`,
  eliminating duplicated config-walking logic.
- Refactored `checkOrphanedHookScripts` into `findOrphanedHookScripts`
  (returns raw `string[]`) + `buildOrphanedResult` (formats `CheckResult`),
  following the existing skill-conflicts `find/build/fix` pattern.
- Derived the doctor test fixture for dispatch entries dynamically from
  `manifest` and the Claude agent `eventMap` instead of a hardcoded JSON
  blob, so adding new events to the manifest automatically updates the
  expected fixture. (#137)

### Bug Fixes

- Fixed orphaned hook script detection to exclude library files (e.g.
  `hook-utils.ts`) that lack a `#!/usr/bin/env bun` shebang on their
  first line. Previously, any `.ts` file in `hooks/` not referenced by
  the manifest was flagged; now only entry-point scripts are considered.
- Fixed bun shebang detection to split on newlines and check the first
  line explicitly, rather than checking a fixed-byte prefix that could
  span the boundary between the shebang and the first import line.
- Fixed `checkInstalledConfigScripts` validation scope: the check now
  uses `collectExecutableScriptPaths` (manifest scripts + config scripts)
  instead of only config scripts, so manifest-referenced scripts are also
  covered by the existence and permission checks.
- Fixed orphaned script detection to exclude scripts referenced by agent
  config files (in addition to manifest-referenced scripts), preventing
  valid dispatcher scripts from being incorrectly flagged as orphaned.

- Added `--include-debug` flag to `swiz transcript`. When enabled,
  the command reads `~/.claude/debug/<sessionId>.txt` and interleaves
  debug log events inline with conversation turns, ordered by ISO
  timestamp. Debug lines render with a `│ HH:MM` prefix. The flag is
  a no-op when no debug file exists for the resolved session. (#121)

### Bug Fixes

- Hardened `parseDebugEvents` in the transcript command through eight
  successive fixes: NaN-timestamp events are preserved rather than
  dropped; leading continuation lines (no ISO prefix) are attached to
  a synthetic event so no input text is lost; a two-pass merge
  algorithm places malformed events at their original file position
  relative to sorted valid events; a three-key sort comparator
  (`_idx` → `iso` → `_seq`) guarantees a total order across all
  malformed records; a pre-sort normalisation pass guards against
  non-string `iso` and non-finite `_idx`/`_seq` values.
- Added a result-validation layer to `posttooluse-task-output` that
  prevents fabricated test-count claims. The hook now checks for
  Bun's completion marker (`Ran N test(s) across M file(s).`) before
  reporting an exact failure count; absent the marker (truncated
  output), the message uses "unknown number of" instead. Handles
  singular/plural variants (`1 test`, `1 file`) and strips ANSI
  escape sequences before matching so bold/dim-coloured summary lines
  are recognised correctly.
- Fixed `renderDebugLine` in `swiz transcript --include-debug` to strip
  ANSI escape sequences from debug log content before word-wrapping.
  Real Claude debug files embed colour codes inside log entries
  (e.g. `ESC[33mpendingESC[0m`); without stripping, `wordWrap`
  over-counted visual width (byte count vs. display columns), causing
  lines to wrap earlier than necessary and embedded resets to
  prematurely cancel the enclosing `DIM` style.

## 2026-03-05

### New Features

- Enhanced `swiz dispatch` command with improved hook tracing and event
  replay capabilities, making it easier to diagnose and debug hook
  behaviour across different event types.
- Expanded `swiz doctor` command diagnostics with deeper validation
  checks for agent configuration and hook installation status.
- Added collaboration policy module to refine branch scope gating
  validation, improving accuracy of push permission checks on feature
  branches and personal repositories.

### Bug Fixes

- Fixed session context compaction to enforce strict size budgets,
  preventing overly long task lists from inflating session context
  during continuation. Truncates task subjects and enforces hard
  context-size caps to keep resumed sessions responsive. (#118)

## 2026-03-04

### New Features

- Added per-stack hook filtering. Hooks in the manifest can now
  declare a `stacks` field (e.g. `["bun", "node"]`) so they only
  run in matching projects. Projects with no indicator files run
  all hooks unchanged — fully backwards compatible. (#67)
- Added framework-based hook conditions. Hook definitions can use
  `condition: "framework:nextjs"` (or any supported framework) to
  skip the hook in projects that don't use that framework. (#66)
- Added `swiz settings disable-hook` / `enable-hook` subcommands
  so individual hooks can be opted out without editing config
  files directly. Disabled hooks are shown with a `(disabled)`
  marker in `swiz settings show`. (#63)
- `swiz settings show` now displays detected project stacks (e.g.
  `bun`, `go`) alongside other project-level settings, making it
  easy to verify which stack-filtered hooks will run. (#67)

### Known Issues

- The narrator hook fires even when speak is disabled at the
  session level via `swiz settings --session disable speak`. The
  hook reads global settings before consuming stdin, so it never
  sees the session-level override. Fix tracked in
  [#78](https://github.com/mherod/swiz/issues/78).

## 2026-03-03

### Bug Fixes

- Fixed the main-branch scope gate failing in detached-HEAD state
  (common during CI checkouts) by extracting the target branch from
  the push command rather than relying on `--show-current`.
- Fixed the scope gate producing incorrect diffs in shallow clones
  by unshallowing the repository before resolving the diff range.
- Added a local-history fallback when `git fetch --unshallow` fails
  (e.g. no network or unavailable origin), so the scope gate no
  longer blocks pushes in offline shallow clones.

### Improvements

- The scope gate now tries three progressively weaker strategies to
  resolve the diff range: remote ref, merge-base, and single-commit
  fallback. Previously only the remote ref was attempted, causing
  false blocks on rebased or diverged branches.

## 2026-03-02

### New Features

- Added `swiz ci-wait <SHA>` command for timeout-based CI polling.
  Replaces manual `gh run watch`/`gh run view` loops with a single
  command that polls until completion or timeout.
- Added `swiz issue` command with `close`, `comment`, and `resolve`
  subcommands. Validates issue state before acting (e.g. prevents
  closing an already-closed issue).
- Added a main-branch scope gate that validates push size, file
  count, and contributor scope before allowing pushes directly to
  `main`. Prevents accidentally pushing large multi-contributor
  work without a pull request.
- Added a sandboxed-edits hook that restricts file writes to the
  current repository, preventing accidental edits to files outside
  the project directory.
- Added a commit-checks gate that enforces branch verification
  before `git commit`, complementing the existing push-checks gate.
- Added automatic task recovery after context compaction — if tasks
  are lost due to conversation compression, they are transparently
  recreated from the session task directory.
- Added a hook that normalises invalid `bun test --reporter` values
  to `dots` (the only supported reporter), preventing silent test
  failures from typos like `--reporter=dot`.

### Bug Fixes

- Fixed `createSessionTask` in `hook-utils.ts` writing its sentinel file
  even when the underlying `tasks-list.ts` subprocess failed. A non-zero
  exit no longer leaves an orphaned sentinel, so a failed task-creation
  attempt is retried on the next stop rather than silently skipped.
  **Upgrade impact:** sessions where task creation previously failed
  silently (disk-full, missing binary, corrupt task dir) will now retry
  on the next stop attempt instead of permanently losing the task prompt.
  ([#15](https://github.com/mherod/swiz/issues/15))
- Fixed `stop-auto-continue` path encoding so project directories with
  dots in their names (e.g. `/Users/jane.doe/project`) are found
  correctly. The encoding now replaces both `/` and `.` with `-`,
  matching Claude Code's own project-directory scheme.
  **Upgrade impact:** users whose home directory or project path contains
  a dot (common with dotted usernames or paths like `~/work/v2.0`) were
  silently receiving no task context in auto-continue suggestions; this
  is now resolved.
  ([#16](https://github.com/mherod/swiz/issues/16))
- Fixed `swiz dispatch` routing `subagentStart` and `subagentStop` events
  through `runBlocking` instead of `runContext`. Context output emitted by
  hooks on those events is now forwarded to the agent instead of being
  discarded.
  **Upgrade impact:** any hooks registered for `subagentStart` or
  `subagentStop` that use `emitContext()` were previously no-ops; they
  now inject their context as intended.
  ([#17](https://github.com/mherod/swiz/issues/17))
- Fixed a potential deadlock in `agent.ts` where large stderr output could
  fill the OS pipe buffer and stall the subprocess before it exited. Both
  stdout and stderr are now drained concurrently via `Promise.all`.
  **Upgrade impact:** `swiz continue` and other commands using the agent
  backend could hang indefinitely when the underlying CLI wrote more than
  ~64 KB to stderr (e.g. verbose error traces); they now complete
  normally.
  ([#18](https://github.com/mherod/swiz/issues/18))
- Fixed debug-statement detection producing false positives on ESLint
  `no-debugger` rule configuration lines.
- Fixed task and memory enforcement hooks deadlocking outside git
  repositories — they now skip enforcement gracefully when no
  project context is available.

## 2026-03-01

### New Features

- Added a hook that blocks `git push` unless the required branch and
  open-PR checks have already been run in the current session. Before
  any push, `git branch --show-current` and
  `gh pr list --state open --head <branch>` must have been executed.
  This prevents accidentally pushing large work directly to a shared
  branch or creating duplicate pull requests, by enforcing the
  verification steps as a mandatory gate rather than an optional
  reminder. (#13)
- Added a hook that blocks `git push` when the conversation transcript
  contains an explicit "do not push" instruction from the user,
  with an override when the user subsequently approves the push.
- `swiz transcript` now includes tool outputs alongside tool calls,
  giving a more complete picture of what happened in a session.
- Added a configurable push-gate setting (`swiz settings`) that can
  be enabled or disabled per project.

## 2026-02-28

### New Features

- Added a hook that blocks `@ts-ignore` and `@ts-nocheck` comments
  in TypeScript files. The TypeScript compiler's type errors must be
  fixed rather than silenced. If suppression is genuinely unavoidable
  (e.g. broken third-party types), `@ts-expect-error` is permitted
  as a last resort — but only when accompanied by a description
  explaining why. Bare `@ts-expect-error` with no reason is also
  rejected.
- Added heuristic approval/rejection scoring for PR review sentiment,
  allowing hooks to detect whether a review is broadly positive or
  negative without relying solely on GitHub's formal review state.
- `swiz status` now detects the current agent environment
  automatically — Claude Code, Cursor, Codex, and Gemini CLI are
  all identified via environment variables or parent-process
  inspection.
- Issue-priority stop hook now ranks issues by label heuristics
  (e.g. `bug` > `enhancement` > `question`) and supports a broader
  set of real-world label conventions.
- Auto-continue suggestions now include a session critique that
  highlights blind spots and missed opportunities, encouraging more
  thorough autonomous work.

### Bug Fixes

- Fixed CI-status stop hook incorrectly blocking on `main`/`master`
  branches where no PR-based CI run exists.
- Fixed `as any` cast detection producing false positives on casts
  inside string literals and comments.

## 2026-02-27

### New Features

- Added per-option help text to all CLI commands — running
  `swiz <command> --help` now describes each flag individually.
- `swiz cleanup` now decodes project paths in its output, shows
  kept session sizes, supports hour/day units for `--older-than`,
  and marks stale projects (where the original path no longer
  exists) as eligible for cleanup.
- Added a hook that automatically completes Commit and Push tasks
  after the corresponding git operations succeed, and creates a
  CI-watch task after `git push` to track the pipeline.
- Stop hook now includes issue titles (not just numbers) in its
  message, and prioritises PRs with `CHANGES_REQUESTED` status
  over open issues.
- Issue-checking stop hook now works for organisation repos,
  filtering to self-authored or self-assigned issues.
- Added session-level settings overrides via `swiz settings`.
- Added a plugin catalogue (`swiz marketplace`) for discovering
  and managing swiz plugins.
- Added command wrapper skills for common plugin operations.
- Read-only git commands (`git log`, `git status`, `git diff`,
  etc.) and `ls`/`grep` are now exempt from the task-creation
  requirement, so quick inspections no longer force a task to be
  created first.
- `swiz install` now shows a spinner with status messages during
  hook installation.

### Bug Fixes

- Fixed ESLint config-strength hook to recognise the modern flat config
  format (`eslint.config.js`). Projects using ESLint 9's flat config now
  have their rule-strength correctly enforced.
- Fixed Ruby debug-statement detection producing false positives on
  identifiers that contain "byebug" as a substring (e.g. helper method
  names). Only bare `byebug` and `binding.pry` calls are now flagged.
- Fixed Prettier hook running even when Prettier was not installed in
  the project. (#6)
- Fixed dispatch not enforcing per-hook timeouts from the manifest.
  (#5)

### Improvements

- Auto-continue suggestions now reference whichever skills are actually
  installed (e.g. `/changelog`, `/update-memory`) rather than showing
  generic advice, making autonomous next-step hints more actionable.
- Auto-continue analysis now incorporates changelog staleness awareness,
  prompting agents to update `CHANGELOG.md` when it has fallen behind.
- Session learnings are now written to persistent memory as part of the
  auto-continue workflow, so useful patterns are retained across sessions.
- Memory-updater directive patterns are now broader, catching more
  variations of update-memory instructions. (#7)

## 2026-02-26

### New Features

- Added cross-agent compatibility — `swiz install` now generates
  configuration for Claude Code, Cursor, Gemini CLI, and Codex,
  with automatic tool-name and event-name translation per agent.
- Added `swiz dispatch` command for runtime hook fan-out, allowing
  hooks to be invoked programmatically outside of agent events.
- Added `swiz transcript` command to view chat history with
  `--head`/`--tail` turn-count options and `--auto-reply` for
  AI-suggested user continuations.
- Added `swiz continue` command to resume sessions with an
  AI-generated next step, using the available agent backend.
- Added `swiz cleanup` command for managing and pruning session
  data.
- Added `swiz session` command to inspect the current session.
- Added a stop-auto-continue hook that generates autonomous
  next-step suggestions when a session ends, encouraging
  continuous productive work.
- Added a stop-memory-updater hook that prompts agents to persist
  session learnings to long-term memory. (closes #4)
- Added a shell shim for agent-agnostic command interception,
  allowing hooks to intercept CLI commands regardless of agent.
- Merge-based install now preserves user hooks alongside swiz
  hooks, so custom configurations are not overwritten.
- Added Bun availability checks at install time and runtime, with
  clear error messages when Bun is not found.
- Package manager and runtime enforcement is now project-aware,
  only enforcing Bun in projects that use it.
- `grep` and `find` command restrictions are now gentle nudges
  (suggesting `rg` and `Glob` alternatives) rather than hard
  blocks.
- `swiz skill` now supports `--no-front-matter` to strip YAML
  headers from skill output.
- Added session-start hook that checks plugin environment
  variables and warns about missing configuration.

### Bug Fixes

- Fixed dispatch not passing the agent event name correctly, so
  `hookEventName` now matches the agent's configuration format.
- Fixed async hooks not firing when a blocking hook short-circuited
  the dispatch — async hooks now always run.
- Fixed issue-checking stop hook incorrectly showing issues labelled
  `blocked`, `upstream`, `wontfix`, `duplicate`, or `backlog`.

## 2026-02-25

### New Features

- Initial release of the swiz CLI.
- Added `swiz skill` command to read and expand skill files with
  inline command expansion.
- Added `swiz hooks` command to inspect installed hooks across
  agents.
- Added `swiz install` command to install swiz hooks into the
  current agent's configuration.
- Added `swiz tasks` command for session-scoped task management,
  allowing agents to create, list, and update tasks per session.
