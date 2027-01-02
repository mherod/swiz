# Dispatch & Daemon: System Map

How a hook event travels from an agent (Claude Code, Cursor, Gemini, Codex, Antigravity) through swiz and back. This is the end-to-end map; for engine internals (hook matching, per-hook execution, strategy merge semantics) see [`dispatch-engine.md`](./dispatch-engine.md).

---

## Big Picture

```
┌─────────────┐  hook event   ┌──────────────────┐  HTTP POST /dispatch   ┌─────────────────┐
│ Agent       │ ────────────▶ │ swiz dispatch    │ ─────────────────────▶ │ Daemon          │
│ (Claude,    │  JSON stdin   │ (CLI, short-     │   (preferred path)     │ Bun.serve :7943 │
│  Cursor, …) │               │  lived process)  │ ◀───────────────────── │ warm caches     │
└─────────────┘ ◀──────────── └──────────────────┘   JSON response        └─────────────────┘
                JSON stdout          │                                            │
                                     │ fallback when daemon                       │
                                     │ is down / times out                        ▼
                                     ▼                                   executeDispatch()
                              executeDispatch()                          (same shared core)
                              (in-process, cold)
┌─────────────┐  git hook
│ lefthook    │ ────────────▶  SWIZ_DIRECT=1 swiz dispatch preCommit|commitMsg|prePush
└─────────────┘
```

Three entry points converge on one shared execution core, `executeDispatch()` in `src/dispatch/execute.ts`:

1. **Agent hooks** — `swiz install` writes `swiz dispatch --agent <id> <canonicalEvent> <agentEventName>` into each agent's settings file. The agent pipes its hook payload to that command's stdin.
2. **Scheduled (git) hooks** — `lefthook.yml` pipes a synthetic payload into `SWIZ_DIRECT=1 swiz dispatch preCommit|commitMsg|prePush`. These events are marked `scheduled: true` in the manifest and are _excluded_ from agent settings, so they never double-fire.
3. **Daemon-internal** — the daemon's transcript/session monitor can emit pseudo-hook dispatches (`postToolUse`, `notification`) for agents without native hook support (gated by the `swizNotifyHooks` setting).

`SWIZ_DIRECT=1` does **not** change dispatch behaviour — it only bypasses the interactive global-link guard in `index.ts` so a checkout copy can be invoked directly.

---

## CLI Path: `swiz dispatch` (`src/commands/dispatch.ts`)

The CLI process is intentionally thin and short-lived:

1. **Read stdin** — JSON payload, 2s timeout.
2. **Normalize** — `normalizeAgentHookPayload()` (`src/dispatch/payload-normalize.ts`) maps agent-specific shapes to the canonical one (Cursor `conversation_id` → `session_id`, `workspace_roots` → `cwd`, Cursor shell events → Claude-style `{tool_name: "Bash", tool_input: {command}}`).
3. **Backfill** — `backfillPayloadDefaults()` (`src/dispatch/payload-backfill.ts`) fills missing `cwd` (payload → `$GEMINI_CWD`/`$GEMINI_PROJECT_DIR`/`$CLAUDE_PROJECT_DIR` → `process.cwd()`) and `session_id` (payload → `$GEMINI_SESSION_ID` → newest transcript `.jsonl` mtime → `"unknown-session"`). Inferred fields are recorded in `payload._inferredFields`.
4. **Enrich** — the CLI injects context the daemon cannot see:
   - `_env` carries selected session values such as `PATH`, `HOME`, `TERM`, `SWIZ_*` and agent identifiers. The CLI, worker and inline execution paths filter these values. Proxy addresses, broker metadata, GitHub tokens and TLS trust settings stay with the process making the request.
   - `_terminal` — detected terminal app. The daemon must read this from the payload, never call `detectTerminal()` itself. It remembers the name from each session's latest event, in memory, and the dashboard shows it on running sessions. Events with a guessed `session_id` are ignored for this.
   - `_agent` — agent id baked in at install time via the `--agent` flag.
5. **Fast paths** — before any network hop: stop/subagentStop events check the task list in-process (`tryStopFastPath`), and non-git directories skip hooks entirely (`tryNonGitFastPath`).
6. **Capture** — sanitized capture envelopes are scheduled without blocking daemon forwarding; the daemon owns the single per-event content-free JSONL summary append. Nested credentials are redacted, `_env` values become key names, and normalization is stored as a delta rather than a second payload copy. Exact wire bytes are disabled by default and require `SWIZ_CAPTURE_INCOMING_RAW=1`. Disable all capture with `SWIZ_CAPTURE_INCOMING=0`; tune age, total bytes, and JSONL segment bytes with `SWIZ_INCOMING_RETENTION_MS`, `SWIZ_INCOMING_MAX_BYTES`, and `SWIZ_INCOMING_JSONL_MAX_BYTES`.
7. **Try daemon** — POST to `http://127.0.0.1:<port>/dispatch?event=…&hookEventName=…`. Port is `SWIZ_DAEMON_PORT` or `7943` (`src/commands/daemon/daemon-admin.ts`).
8. **Fallback** — when the transport policy selects local execution, run `executeDispatch()` in-process with GitHub-related hooks omitted. During the 30s backoff, an identity-sensitive retry can probe `HEAD /health` for up to 500ms. If the daemon responds with its PID, the client sends the original dispatch once using the remaining deadline. A failed probe blocks the command and leaves the breaker open.
9. **Respond** — write a single JSON object to stdout and `process.exit(0)`.

---

## Shared Core: `executeDispatch()` (`src/dispatch/execute.ts`)

Both CLI fallback and daemon call the same function with a `DispatchRequest`:

```ts
{
  canonicalEvent, hookEventName, payloadStr,
  daemonContext: boolean,        // true in daemon: no process.env mutation
  signal?: AbortSignal,          // request-level timeout propagation
  manifestProvider?, currentSessionToolUsageProvider?,
  lastUserMessageAtProvider?,    // daemon-supplied warm caches
  onDispatchLifecycle?,          // daemon metrics callback
}
```

Sequence:

1. **Build context** — parse/normalize/backfill payload, detect agent, resolve tool name and trigger.
2. **Resolve hook groups** — load manifest (daemon: cached; CLI: fresh), match groups by event + tool/trigger, then apply execution-context and setting filters (disabled hooks, PR-merge mode, stacks, project state, required settings — see [`dispatch-engine.md`](./dispatch-engine.md#hook-filtering)). GitHub-related hooks in `src/dispatch/github-hooks.ts` run only with the trusted `DispatchRequest.daemonContext: true` flag. Local fallback and local replay omit them, including synchronous and asynchronous hooks; payload fields and caller environment cannot opt in. Pending GitHub mutation replay also runs only in daemon context. Generic local Git, quality, and command-safety hooks remain eligible.
3. **Short-circuits** — non-git cwd, MCP tools when `ignoreMcpTools` is on, and **subagent sessions**: when the payload carries `agent_type`/`agent_id` (`src/dispatch/subagent-detect.ts`) and `relaxSubagentHooks` is not disabled (default on), dispatch is skipped entirely — except `preCommit`/`commitMsg`/`prePush`, which form the safety floor and always run.
4. **Inject settings** — merged global + project + session settings land on the payload as `_effectiveSettings`; project state as `_projectState`.
5. **Enrich for hooks** — transcript summary, current-session tool/skill usage, last-user-message timestamp (drives the humanisation grace window), Codex `update_plan` sync.
6. **Run strategy with timeout** — `DISPATCH_TIMEOUTS[event] + 5s` grace; on expiry the dispatch `AbortController` fires and all in-flight hooks receive SIGTERM.
7. **Validate + translate response** — strategies produce canonical output, then the agent adapter validates and emits that host's native fields. `src/dispatch/stop-response.ts` normalizes canonical stop feedback before translation. `codex-output.ts`, `cursor-output.ts`, `gemini-output.ts`, and `antigravity-output.ts` own the native contracts; `recovery-output.ts` applies the same boundary to CLI error and timeout responses. See [agent compatibility](./agent-hook-compatibility.md).

### Routing and strategies

`DISPATCH_ROUTES` in [routes.ts](../src/dispatch/routes.ts) maps each canonical event to a strategy. The CLI uses the same table to identify context events on timeout. `validateDispatchRoutes()` checks that manifest events, routes and agent `eventMap`s stay in sync.

| Strategy     | Events                                                                                                                                                                      | Semantics                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `preToolUse` | `preToolUse`                                                                                                                                                                | Concurrent fan-out; first deny short-circuits; allow-hints merged and deduplicated                                                            |
| `blocking`   | `stop`, `postToolUse`, `subagentStop`, `sessionEnd`, `preCommit`, `commitMsg`, `prePush`                                                                                    | Stop runs _all_ hooks within a 10s collection window and aggregates every block into one checklist; other events short-circuit on first block |
| `context`    | `sessionStart`, `userPromptSubmit`, `preCompact`, `postCompact`, `permissionRequest`, `postToolUseFailure`, `notification`, `subagentStart`, `taskCreated`, `taskCompleted` | Runs all hooks, merges `additionalContext`                                                                                                    |

All strategies share `runStrategyPipeline()` (`src/dispatch/strategy-base.ts`): async (`fire-and-forget`) hooks launch unawaited, sync hooks fan out concurrently, abort signals propagate, and a per-strategy `processResults()` merges output. Stop and context output may be humanised via LLM, skipped within `USER_MESSAGE_GRACE_MS` of the last user message. On session stop, queued auto-steer messages are delivered instead of normal hook output.

Inline async hooks stay in-process and do not initialize the worker pool. Eligible file hooks lazily initialize a fixed two-worker pool; `SWIZ_WORKER_POOL_SIZE` can override it from 1 to 8. `/metrics` reports pool size, initialization state and RSS cost, active workers, queue depth/delay, dispatched jobs, and worker replacements. `scripts/benchmark-worker-pool.ts` compares isolated file-hook throughput and p95 latency across the supported pool sizes.

The reference 24-job benchmark selected two workers as the default: it delivered 45.46 hooks/s at 521.36ms p95 with a 113.1MB RSS increase, versus 21.97 hooks/s at 1044.22ms and 68.5MB for one worker. Four and eight workers improved throughput but raised RSS to 195.2MB and 349.6MB. An inline-only dispatch requested no pool and added 128KB RSS, keeping the common path well below the 100MB budget.

Per-hook execution (subprocess spawn, inline `SwizHook`s, worker pool, timeouts, cooldowns, output classification via `hookOutputSchema`) is covered in [`dispatch-engine.md`](./dispatch-engine.md).

### Dispatch timeouts (`src/dispatch/timeouts.ts`)

The canonical execution budget is 8 seconds, with 3 seconds reserved for optional context rewriting. `dispatchTimeoutSeconds()` supplies the installed 11-second envelope. Gemini settings express that timeout in milliseconds. Codex `SessionEnd` handlers are capped at 3 seconds when installed; an empty route has no handler to install. Host deadlines and transport cancellation still bound the work.

When the client reaches its deadline or receives HTTP 504, it writes one `daemon-client-timeout` JSON line to its dispatch log. The line records the event, actual budget in milliseconds, working directory and UTC timestamp. If the circuit breaker skips a request, the client leaves the count unchanged. When context is missing, the CLI sends a one-line notice at most once every five minutes per daemon port, on events whose agent format supports it.

Run `swiz daemon status` or read `clientTimeouts` in the global `GET /metrics` response. Each event's total persists across daemon restarts in `~/.cache/swiz/dispatch-timeouts.db`. The daemon counts its own timeouts separately in `byEvent`. A client can give up before the daemon finishes. If the shared cache is unavailable, the client still attempts to log the timeout and preserves the event's fallback policy.

---

## The Daemon (`src/commands/daemon.ts`, `src/commands/daemon/`)

A long-lived `Bun.serve` process on port 7943. Its job is to make dispatch fast: warm manifest/settings/git/transcript caches replace the CLI's cold start. It is **multi-project** — all state is scoped by `cwd`, with at most 2 actively-watched projects (LRU eviction by last-seen, idle eviction after 3 min).

### Daemon-side dispatch (`src/commands/daemon/web-server.ts`)

`POST /dispatch` parses the payload once via `buildSpawnContext()` (cwd + merged `_env`), seeds the task state cache (`watchSession()` + disk seed on first sight of a session), schedules payload capture, then calls `executeDispatch()` with `daemonContext: true` and daemon-provided cache callbacks. Key differences from the CLI path:

- **No `process.env` mutation** — hooks get the caller's environment from `payload._env` / spawn env only (`applyDispatchEnv()` is CLI-only).
- **Request timeout** — `DISPATCH_TIMEOUTS[event] + 10s` grace (60s fallback); expiry returns HTTP 504 and aborts in-flight hooks.
- **Metrics** — every dispatch updates global and per-project counters, session activity, and captured tool calls.
- **Allow-message dedup** — repeated identical allow/permission hints for the same `(event, cwd, session, tool)` are suppressed.

### Endpoint surface

| Area             | Endpoints                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dispatch         | `POST /dispatch`, `GET /dispatch/active`                                                                                                                                |
| Health/metrics   | `GET /health`, `GET /metrics`, `GET /cache/status`, `GET /api/hook-logs`, `GET /api/gh-rate-limit`                                                                      |
| Caches for hooks | `POST /gh-query`, `/hooks/eligible`, `/hooks/cooldown`, `/hooks/cooldown/mark`, `/transcript/index`, `/git/state`, `/sessions/last-user-message`, `/session-edits/list` |
| CI watching      | `POST /ci-watch`, `POST /ci-watch/webhook` (HMAC-verified), `GET /ci-watches`                                                                                           |
| Issues/PRs       | `POST /projects/issues`, `/projects/prs`, `/projects/sync-now`                                                                                                          |
| Sessions/tasks   | `POST /sessions/projects`, `/sessions/messages`, `/sessions/tasks`, `/projects/tasks`, `/tasks/create`, `/sessions/delete`                                              |
| Settings         | `GET /settings/global`, `POST /settings/global/update`, `/settings/project`, `/settings/project/update`                                                                 |
| Status line      | `POST /status-line/snapshot`, `POST /compliance/record`, `GET /compliance/current`                                                                                      |
| Processes        | `GET /process/agents`, `POST /process/agents/kill` (needs `pid` and `sessionId`, refuses with 409 unless that process is running that session)                          |
| Web UI           | `GET /`, `/web/*` (transpiled on demand from `src/web/**` — browser-resolvable imports only), `/public/*`                                                               |

Hooks should consume these via the helpers in `src/utils/daemon-git-state.ts` (`fetchGitStatusFromDaemon`, `fetchLastUserMessageFromDaemon`, `fetchSessionTasksFromDaemon`) rather than raw fetches; all return `null` quickly when the daemon is down so callers fall back to direct computation.

### Hook-log retention

The daemon owns a maintenance tick for `~/.swiz/hook-logs.jsonl`. Appenders and compaction share a cross-process lock, and compaction atomically preserves the newest valid records without adding work to the dispatch response path. The file is pruned to the newest 2,000 records on a five-minute maintenance interval, and sooner whenever appends overshoot that ceiling by 25%. Override with `SWIZ_HOOK_LOG_MAX_RECORDS` and `SWIZ_HOOK_LOG_MAINTENANCE_INTERVAL_MS`; `SWIZ_HOOK_LOG_MAX_BYTES` (32MB) and `SWIZ_HOOK_LOG_MAX_AGE_DAYS` (30) only bite when the record ceiling is raised above 10,000. `/metrics` exposes current bytes, retained records, append errors, and the latest maintenance result and duration.

### Daemon-resident state and caches

Created once at startup (`createDaemonState` / `createDaemonCaches` in `daemon.ts`); all bounded (`CappedMap`/LRU) and pruned on timers:

- **Metrics** — global + per-project dispatch counts/durations, memory sampled every 30s.
- **Session state** — activity, captured tool calls (persisted to `~/.swiz/projects/<projectKey>/sessions/<id>/.tool-calls.jsonl`), tool/skill usage (hydrated from the transcript index on startup), compliance state machine.
- **`FileWatcherRegistry`** — watches `src/manifest.ts`, `hooks/`, global and per-project settings, `.git/`, transcript paths; invalidates the manifest cache and status-line snapshots on change.
- **`GhQueryCache`** keys successful reads by checkout, arguments and verified GitHub identity. `POST /gh-query` defaults to 20 seconds and accepts a caller-supplied `ttlMs`. Hook and issue-store clients normally request five minutes. The route rejects writes before execution. API fields imply a write unless the command explicitly selects GET.
- **`GitStateCache`** — branch/staged/unstaged/untracked/upstream/ahead/behind per cwd, served from `POST /git/state`.
- **`UpstreamSyncRegistry`** — syncs GitHub issue/PR/CI state into the **IssueStore** (`~/.swiz/issues.db`, 5 min TTL) every 2 min per active registered repo, tied to active project lifecycle. `posttooluse-upstream-sync-on-push` POSTs `/projects/sync-now` after mutating `git push`/`gh` commands so the store never serves stale state after a write.
- **`PrReviewMonitor`** — inspects sync results and schedules auto-steer messages (e.g. "review arrived") for active sessions.
- **`CiWatchRegistry`** — active CI watches, 30s poll, 1h timeout.
- **Snapshot resolver** — status-line snapshots, LRU 200, invalidated by fingerprint (manifest, branch, issue/PR counts, review state); coalesces concurrent requests.

### GitHub requests on managed networks

On a cache miss, the daemon uses the same native client as `swiz gh` for supported `api` GETs and JSON reads of repositories, issues and pull requests. The latter use generated GraphQL queries. Unsupported reads such as complex `--jq` filters go to the verified `gh` CLI from the start. A native failure never triggers a second attempt through the CLI. The hook client can run a read locally if the daemon refuses the loopback connection. A timeout or an error response ends that attempt.

Check `caches.ghQuery` in `GET /metrics` to compare hits, misses and `nativeReads`. The last counter counts queries selected for native execution, including failures. Pagination adds HTTP requests without incrementing that counter again.

When a command works in a shell but its identity check fails in a hook, check which process made each request. The macOS LaunchAgent uses Bun's [system CA support](https://bun.com/docs/runtime/environment-variables) to include certificates trusted by macOS. After upgrading an existing installation, review `swiz install --daemon --dry-run`, then run `swiz install --daemon` to update the service. A restart alone reuses the installed arguments. Keep certificate verification enabled.

Git starts the credential helper and the signature verifier separately. For these and other native GitHub requests on macOS, Swiz includes system roots alongside Bun's defaults when the process has no explicit CA selection. A supplied certificate bundle, CA directory or trust-store flag takes precedence. Swiz chooses the trust settings before the first request and leaves Git's configured helpers and the system keychain unchanged.

| Evidence                                                                                 | Swiz behaviour                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A proxy reports a policy block, requests authentication (407), or TLS verification fails | Required identity verification stops. Optional lookups can defer. The query cache reports the category without forwarding the response body, repeating the request directly or returning stale data. |
| A proxy connection drops                                                                 | The request fails. A scheduled CI watch can poll again.                                                                                                                                              |
| GitHub returns a permission error or a rate limit                                        | GitHub's permission and quota handling still applies. A plain 403 alone does not identify a proxy refusal.                                                                                           |
| A managed network error interrupts issue sync or queued writes                           | The previous snapshot keeps its sync time. Replay stops for this batch and preserves pending work.                                                                                                   |

Network policy failures do not enable offline signing or start a shared GitHub outage cooldown. An independent permitted request can proceed immediately, subject to the usual call budget.

### Lifecycle

- **Run**: `swiz daemon [--port 7943]`. **Status**: `swiz daemon status` (fetches `/metrics`). **Restart** after editing loaded `src/` modules with `swiz daemon restart`. When the LaunchAgent is installed, this uses launchd and verifies that the replacement PID owns the service and health endpoint.
- **LaunchAgent** installation via `swiz daemon --install` backs up the previous `~/Library/LaunchAgents/com.swiz.daemon.plist` and writes the configuration from `src/commands/install/daemon-helpers.ts`. It starts `bun --use-system-ca run index.ts daemon --port 7943` with `RunAtLoad`, `KeepAlive`, interactive process priority and logs at `/tmp/swiz-daemon.log`. It does not watch source files, so edits take effect after `swiz daemon restart`, which this repository's pre-commit hook also runs. `swiz doctor` warns when an older installation still has a watcher; run `swiz daemon --install` to replace it. `--uninstall` removes it. Keep the installed service as the daemon owner when restarting.
- **Shutdown** cleanly closes watchers, the transcript monitor, CI watches, upstream sync, the worker runtime, and the task state cache.
- **If the daemon is down** — CLI dispatch can fall back to local checks, but GitHub-related hooks and pending GitHub mutation replay wait for daemon execution. Other consumers, such as the status line, retain their own fallback policies.

---

## Agent Integration Layer

### The manifest (`src/manifest.ts`)

`bundledHookManifest: HookGroup[]` is the canonical hook registry. Each group: `{ event, matcher?, hooks[], scheduled? }`; each hook is either a `FileHookDef` (`file`, `timeout`, `async`, `asyncMode`, `condition`, `cooldownSeconds`, `cooldownMode`, `stacks`, `requiredSettings`) or an `InlineHookDef` (`{ hook: SwizHook }`) that runs in-process. `buildManifest()` strips the `TASK_HOOK_IDENTIFIERS` set and `Task*`/`TodoWrite` matchers for agents with `tasksEnabled: false`.

### Agent definitions (`src/agents.ts`)

`AGENTS` declares per-agent metadata: settings path, config style, tool/event aliases, env-var fingerprints, and capability flags.

| Agent       | Settings                      | Config style                              | Tasks | Event names (sample)       |
| ----------- | ----------------------------- | ----------------------------------------- | ----- | -------------------------- |
| claude      | `~/.claude/settings.json`     | nested matcher groups                     | ✓     | `Stop`, `PreToolUse`       |
| cursor      | `~/.cursor/hooks.json`        | flat list, wrapped `{version: 1, hooks}`  | ✗     | `stop`, `preToolUse`       |
| gemini      | `~/.gemini/settings.json`     | nested; timeouts in **ms** (×1000)        | ✗     | `AfterAgent`, `BeforeTool` |
| codex       | `~/.codex/hooks.json`         | nested; public lifecycle and tool events  | ✗     | `Stop`, `PreToolUse`       |
| antigravity | `~/.gemini/config/hooks.json` | named group; nested tools, flat lifecycle | ✗     | `Stop`, `PreInvocation`    |

Tool and event translation is metadata-driven (`translateEvent`, `translateMatcher`, `toolNameForCurrentAgent`). Explicit response adapters implement each agent's native wire fields. Runtime agent detection (`src/agent-paths.ts`, re-exported by `src/detect.ts`) resolves in precedence order: explicit `--agent`/`_agent` field → env vars (`detectCurrentAgentFromEnv`) → parent `processPattern` → Codex payload fingerprinting. Daemon dispatch preserves the caller's agent identity rather than selecting its response format from the daemon's environment.

### Installation (`src/commands/install/`)

`swiz install` reads each agent's settings file, preserves user-defined entries, replaces swiz-managed entries, and writes one dispatch entry per supported, populated, non-scheduled manifest event:

```json
{
  "type": "command",
  "command": "command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch --agent claude stop Stop",
  "timeout": 11
}
```

The `command -v` guard makes hooks no-ops if swiz is uninstalled. Writes are verified after a 1.5s delay to detect agents reverting the file. `sessionstart-self-heal` re-installs missing entries; `swiz doctor` verifies sync, callability, and permissions. `installProjectHooks` keeps `.swiz/config.json` carrying the scheduled (`preCommit`/`commitMsg`/`prePush`) groups wired through `lefthook.yml`.

---

## Debugging

- **Captures**: `/tmp/swiz-incoming/` — recent sanitized envelopes and rotated per-event JSONL segments, stored in a `0700` directory with `0600` files. Parse-error envelopes contain only byte count and SHA-256 metadata. Exact `.raw.json` companions appear only with `SWIZ_CAPTURE_INCOMING_RAW=1`. Throttled cleanup runs outside request handling and compacts active JSONL records by `_capturedAt`; defaults are a 10-minute age window, 64 MiB total, and 4 MiB per JSONL segment. Inspect with `bun src/dispatch/incoming-inspect.ts list-events --json`.
- **Dispatch log** — Look for `swiz-dispatch.log` in the process's temporary directory. The CLI and a launchd daemon may use different directories. Compare the client timeout timestamp with the daemon's per-hook durations.
- **Daemon log**: `/tmp/swiz-daemon.log`.
- **Replay**: `swiz dispatch <event> --replay [--json]` runs the chain without emitting a live response ([details](./dispatch-engine.md#replay-mode--swiz-dispatch-event---replay)).
- **Diagnosing dispatch failures**: first determine which path ran (daemon vs CLI fallback — check the dispatch log and daemon health); the two paths differ in env handling, caching, and timeout budgets.

## See also

- [`dispatch-engine.md`](./dispatch-engine.md) — engine internals: matching, execution, strategies, filtering, output contract
- [`commands.md`](./commands.md) — CLI command reference
- [`auto-steer-cases.md`](./auto-steer-cases.md) — auto-steer message queue behaviour
- [`humanisation.md`](./humanisation.md) — LLM rewriting of hook output
