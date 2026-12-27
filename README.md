# swiz

AI coding agents are capable of impressive things. They're also capable of forgetting to commit, shipping debug statements, ignoring failing CI, losing track of what they were supposed to do, and declaring "task complete" the moment they want to stop. **swiz** is a hook framework that doesn't let them get away with any of it.

One manifest of TypeScript hook scripts gets installed across Claude Code, Cursor, Gemini CLI, Codex CLI, and Antigravity, translating tool names, event names, config formats, and responses. Shared policies run through each agent's supported hook surface: before tools run, after they complete, and when the agent tries to stop.

When `swiz idea` and `swiz continue` are used together, the system can enter a **self-directed loop** — a closed-loop state where the agent's own outputs become the next inputs, expanding the project without external prompts. See [docs/ai-providers.md](docs/ai-providers.md#self-directed-loop) for the canonical terminology.

**185 hooks. 19 event routes. Every agent. Zero compromises.**

## Install

Requirements: [Bun](https://bun.sh/) and Git. GitHub-backed features (`issue`, `ci-wait`, PR/issue hooks) also require an authenticated `gh` CLI. Install only the coding agents you actually use; swiz detects the available providers.

```bash
bun install --registry=https://registry.npmjs.org/
bun link
swiz help
```

Run these commands from a checkout. `bun link` installs the `swiz` executable from that checkout. `swiz help` should print the command list; `swiz status` then shows which supported agents are installed and whether their hook configuration is current.

### Git hooks in this checkout

`bun run prepare` registers [Swiz's hooks](scripts/git-hooks.sh) in the repository's [local Git config](scripts/install-git-hooks.ts) on Git clients that support `git hook list`. Git runs these hooks alongside other registered hooks and any executable in the configured hook directory. Swiz leaves `core.hooksPath` and managed files untouched. A missing managed directory still needs attention from its owner, but Swiz's config hooks work independently.

Check `git hook list --show-scope pre-commit` for `local swiz-pre-commit`. Repeat with `commit-msg` and `pre-push` to check the other events. Running prepare again preserves existing registrations. A conflicting hook name stops installation. Swiz respects disabled events and hooks and skips installation for an empty hook path or `/dev/null`.

Older Git clients with a managed hook path report that installation was skipped. Older clients using Git's default hook directory and checkouts with existing default launchers use file hooks. In that directory only, prepare saves unmodified Lefthook 2.1.3 launchers with a `.before-swiz` suffix before replacing them. A custom hook or a conflicting backup stops installation before any launcher changes.

- **Pre-commit** runs the local `lint-staged` fixers, lint and typecheck for matching staged paths, then checks similarity, memory and the index before restarting the daemon. The fixers run without stashing or hiding changes.
- **Commit-msg** passes the message file to Swiz before running commitlint.
- **Pre-push** reads the outgoing refs and runs the affected tests. An unknown base triggers the broader test selection. Use `swiz push-ci` for a push that waits for CI.

## How It Works

Every agent exposes hook events at key moments in the loop. swiz intercepts those moments:

```
User prompt submitted  →  userpromptsubmit-* hooks inject context (git state, active tasks)
                                        ↓
Agent calls a tool     →  pretooluse-* hooks can block the call before it executes
                                        ↓
Tool completes         →  posttooluse-* hooks validate results, remind about tests
                                        ↓
Agent tries to stop    →  stop-* hooks audit the full session state and block if anything is unresolved
```

Hook scripts return a **canonical JSON response**. At the dispatch boundary, swiz translates it into the calling agent's native response format. Permission decisions, rewritten arguments, context, and stop behaviour differ between hosts; the [hook compatibility guide](docs/agent-hook-compatibility.md) records those differences.

For example, a hook can return this internal denial:

```json
{
  "decision": "block",
  "reason": "Uncommitted changes detected: 2 modified (3 file(s))...",
  "hookSpecificOutput": { "permissionDecision": "deny" }
}
```

## The Agent Ecosystem

swiz supports the following agents, translating tool names, event names, and responses from a single canonical manifest:

| Agent | Global config path | Integration |
|-------|--------------------|-------------|
| Claude Code | `~/.claude/settings.json` | Nested matcher groups; tool, session, compaction, permission, and task lifecycle routes. |
| Cursor IDE / CLI | `~/.cursor/hooks.json` | Flat lists (`version: 1`); native tool/failure/context responses and shell-specific registrations. Event availability depends on host and version. |
| Gemini CLI | `~/.gemini/settings.json` | Nested matcher groups; native `BeforeTool`, `AfterTool`, `BeforeAgent`, and `AfterAgent` responses. |
| Codex CLI | `~/.codex/hooks.json` | Nested matcher groups; public tool, session, compaction, permission, and subagent routes. Only populated routes are installed. |
| Antigravity | `~/.gemini/config/hooks.json` | Named `swiz` group with nested tool matchers and flat lifecycle handlers: `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, and `PreInvocation`. Tasks use brain checklists, so Task* governance hooks are skipped. |

### Cross-Agent Translation

The canonical manifest uses neutral names. At install time, `agents.ts` translates everything per-agent so hook scripts never need to know which agent ran them:

**Tool Names**

| Concept  | Claude Code    | Cursor         | Gemini CLI          | Codex CLI                        |
|----------|----------------|----------------|---------------------|----------------------------------|
| Shell    | `Bash`         | `Shell`        | `run_shell_command` | `shell_command` / `exec_command` |
| Edit     | `Edit`         | `StrReplace`   | `replace`           | `apply_patch` / `functions.apply_patch` |
| Write    | `Write`        | `Write`        | `write_file`        | `apply_patch` / `functions.apply_patch` |
| Read     | `Read`         | `Read`         | `read_file`         | `read_file`                      |
| Grep     | `Grep`         | `Grep`         | `grep_search`       | `grep_files`                     |
| Glob     | `Glob`         | `Glob`         | `glob`              | `list_dir`                       |
| Notebook | `NotebookEdit` | `EditNotebook` | —                   | `apply_patch` / `functions.apply_patch` |
| Tasks    | `TaskCreate`   | `TodoWrite`    | `write_todos`       | `spawn_agent`                    |

**Event Names**

| Event             | Claude Code        | Cursor               | Gemini CLI     | Codex CLI                  |
|-------------------|--------------------|----------------------|----------------|----------------------------|
| Before tool use   | `PreToolUse`       | `preToolUse`         | `BeforeTool`   | `PreToolUse`              |
| After tool use    | `PostToolUse`      | `postToolUse`        | `AfterTool`    | `PostToolUse`             |
| Stop / completion | `Stop`             | `stop`               | `AfterAgent`   | `Stop`                     |
| Session start     | `SessionStart`     | `sessionStart`       | `SessionStart` | `SessionStart`             |
| User prompt       | `UserPromptSubmit` | `beforeSubmitPrompt` | `BeforeAgent`  | `UserPromptSubmit`         |

Hook scripts use equivalence sets from `hook-utils.ts` (`isShellTool("run_shell_command")` returns `true`) so they work regardless of which agent's name lands in the payload.

#### Stable aliases and active capabilities

Tool aliases are stable agent-wide translations such as `Bash` → `shell_command` for Codex, alongside retained emitted names such as `exec_command`. Optional tools supplied by a desktop host, plugin, MCP server, app connector, collaboration mode, or workspace are environment-scoped capabilities instead. Swiz assumes only the conservative built-in set and uses an invocation inventory before suppressing unavailable-tool warnings or retaining optional `allowed-tools` entries.

Programmatic callers pass an `AgentToolCapabilityInventory`. CLI invocations can provide the same ephemeral metadata through `SWIZ_AGENT_TOOL_CAPABILITIES`; it is not persisted as project policy:

```bash
SWIZ_AGENT_TOOL_CAPABILITIES='{"agentId":"codex","toolNames":["web.run","image_gen__imagegen","list_mcp_resources"]}' swiz skill --convert --from claude --to codex
```

The JSON must name a supported agent and contain only valid tool-name strings. Missing or invalid metadata fails closed: optional tools are reported unavailable while the stable alias table remains unchanged.

## Bundled Hooks

Swiz defines 19 event routes. Hook scripts are all TypeScript.

`pretooluse-banned-commands.ts` also blocks Chrome DevTools, Playwright, and Puppeteer MCP tool families, directly and through literal Codex `exec` tool calls. Direct browser calls remain checked when MCP skipping or subagent relaxation is enabled. It directs browser automation to `cua_repl`; unrelated tools, textual mentions, and ordinary Playwright test commands remain allowed.

`swiz install --codex` also disables configured MCP servers from these families in Codex's user configuration. This prevents Codex from registering those tools in new sessions even when Codex skips `PreToolUse`. Restart existing Codex sessions after installation. `--dry-run` previews the changes and `--hooks-only` leaves MCP settings untouched. For deployments where project or launch configuration can re-enable these servers, enforce an MCP allowlist through Codex's managed requirements.

The bundled hooks cover tool outcomes, prompts, session startup, compaction, permission requests, notifications, and stopping. **SubagentStart**, **SubagentStop**, **TaskCreated**, **TaskCompleted**, and **SessionEnd** also have canonical dispatch routes. Installation includes only supported routes with handlers; a mapped event with an empty hook list produces no settings entry. Task lifecycle events update a daemon-owned registry and feed unfinished background work into a non-blocking Stop advisory. See [Claude lifecycle coverage](docs/lifecycle-event-coverage.md) and [cross-agent compatibility](docs/agent-hook-compatibility.md) for mapped and reserved events.

### Stop (29)

Stop hooks run before the agent is allowed to end a session. They're the last line of defense — and the most powerful. A blocking stop hook keeps the agent working until the problem is resolved.

With `autoContinue` off, the agent starts no new work, but it still has to finish delivering its own. If this session last edited a file in the latest commit or in an unpushed one, stop is blocked until the commit is pushed and its CI has settled. The check is lifted while the agent reports a running background task, when `pushGate` is on, or when you told it not to push. Uncommitted files block stop as before.

| Hook                             | What it does                                                                                                                                                                                                                                                                                                                                                                                             |
|----------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `stop-secret-scanner.ts`         | Scans staged diffs for API keys, tokens, and credentials. Blocks stop if any are found — because secrets in git history are permanent.                                                                                                                                                                                                                                                                   |
| `stop-offensive-language.ts`     | Defense-in-depth backstop for the PreToolUse offensive-language hook. Scans the last assistant message for lazy behavior patterns (hedging, deferral, compliance gaming, etc.) and blocks stop if the agent's final message contains avoidance language. Shares detection logic with `pretooluse-offensive-language.ts`.                                                                                 |
| `stop-workflow-permissions.ts`   | Defense-in-depth backstop for workflow permission changes. Scans committed diffs on non-default branches for `permissions:` additions in `.github/workflows/*.yml` files. Catches changes that bypass the PreToolUse gate (shell edits, amends, cherry-picks). Allows permission changes on the default branch where they are intentional.                                                               |
| `stop-suppression-patterns.ts`   | Defense-in-depth backstop for type and lint suppression patterns. Scans committed diffs on non-default branches for newly added `@ts-ignore`, `@ts-nocheck`, bare `@ts-expect-error`, lint-disable comments, and `as any` casts in TypeScript/JavaScript files. Catches suppressions that bypass the PreToolUse gates via shell edits, amends, or cherry-picks.                                          |
| `stop-large-files.ts`            | Blocks stop if any uncommitted file exceeds the size threshold — preventing accidental binary or generated-file commits.                                                                                                                                                                                                                                                                                 |
| `stop-ship-checklist.ts`         | **Unified ship gate** — modular orchestration of three independent workflows: git sync (commit/pull/push), GitHub CI on feature branches (polls up to 30s), and actionable issues/PRs. Each concern is isolated in its own module (git-workflow, ci-workflow, issues-workflow) for testability and reusability. Respects `gitStatusGate`, `ci`, `personalRepoIssuesGate` independently. Emits one preamble and one ordered action plan (git → CI → issues) so the agent sees a single checklist, not three separate blocks. See [hook-extraction-pattern.md](docs/hook-extraction-pattern.md) for modular architecture details. |
| `stop-lockfile-drift.ts`         | Detects when `package.json` has been modified but the lockfile hasn't been updated. Agents forget to run `bun install` — this doesn't let them forget.                                                                                                                                                                                                                                                   |
| `stop-lint-staged.ts`            | Runs lint-staged on the current working tree before allowing stop. Catches lint and format issues that would block CI.                                                                                                                                                                                                                                                                                   |
| `stop-quality-checks.ts`         | Discovers and runs the project's lint and typecheck scripts from `package.json` (e.g. `lint`, `typecheck`) before allowing stop. Covers issues in already-committed code that lint-staged misses.                                                                                                                                                                                                        |
| `stop-branch-conflicts.ts`       | Checks for potential merge conflicts with the base branch before the session ends, while there's still time to resolve them cleanly.                                                                                                                                                                                                                                                                     |
| `stop-pr-description.ts`         | Validates that open PRs have a real description, not an empty template. Forces the agent to document what it built.                                                                                                                                                                                                                                                                                      |
| `stop-pr-feedback.ts`            | Blocks stop if open PRs have pending feedback (CHANGES_REQUESTED or REVIEW_REQUIRED) or merge conflicts. Separates PR feedback handling from issue triage, focusing on review feedback and conflict resolution.                                                                                          |
| `stop-pr-changes-requested.ts`   | Blocks stop if the current PR has unresolved change requests from reviewers. The agent doesn't get to declare done while reviewers are waiting.                                                                                                                                                                                                                                                          |
| `stop-todo-tracker.ts`           | Scans git diffs for newly introduced `TODO`, `FIXME`, or `HACK` comments. Technical debt accumulates fast — this keeps the bar high.                                                                                                                                                                                                                                                                     |
| `stop-non-default-branch.ts` | Blocks stop on unfinished non-default branches. When every dirty file is positively owned by peers, an observing session may stop with an advisory to preserve the current branch and peer files. Mixed or unknown ownership retains the hold; other delivery checks still apply. While a background subagent or workflow is running, the branch block is postponed until it ends. |
| `stop-incomplete-tasks.ts`       | Blocks stop when any session task is still pending or in-progress. Deduplicates stale tasks against completed ones first, then blocks with a task list if any remain incomplete. Fast, focused, and first in line. Task files are always read from `~/.claude/tasks/<session_id>/` regardless of which agent is active — see [Codex and Task Storage](docs/ai-providers.md#codex-and-task-storage) for troubleshooting details. |
| `stop-lifecycle-tasks.ts`        | Advises when Claude background lifecycle tasks remain active. Reads the daemon-injected project/session snapshot, lists task IDs and subjects, and always allows Stop to continue. Lifecycle state stays separate from planning/TODO tasks. |
| `stop-completion-auditor.ts`     | Verifies task creation thresholds and CI evidence after all tasks are complete. If a push happened but no task carries CI-green evidence, blocks until the agent proves CI passed.                                                                                                                                                                                                                       |
| `stop-upstream-branch-count.ts`  | Blocks stop when the remote has more than 40 branches. Stale branches accumulate silently — this surfaces the cleanup work before it becomes unmanageable. Runs with a 2-hour cooldown so it doesn't interrupt every session.                                                                                                                                                                            |
| `stop-memory-size.ts`            | Checks the nearest project guide and applicable memory notes against the line and word limits. Blocks with each physical file listed once. A recently edited guide has a five-minute grace period that does not hide other violations.                                                                                                                                                                   |
| `stop-dependabot-prs.ts`         | Surfaces open Dependabot PRs and blocks stop when any are older than 7 days. Lists PR numbers, titles, ages, and provides next steps for merging, closing, or inspecting each PR. Uses `isAutomationLogin()` from `collaboration-policy.ts` for bot detection. Runs with a 1-hour cooldown.                                                                                                              |
| `stop-gdpr-data-models.ts`       | When uncommitted changes touch files matching user-data model patterns (user, account, profile, PII, consent, erasure), suggests the /gdpr-analysis skill via `additionalContext`. Non-blocking advisory — conservative file-name heuristics to minimize false positives.                                                                                                                                |
| `stop-required-skills.ts`        | Consolidated ordered gate for stop-time required skills. Evaluates configured skills in priority order and blocks on the first installed and applicable skill that has not been invoked in the current session. Currently enforces `/end-of-day`, then `/continue-with-tasks`, and is designed to be extended by adding new rules to the ordered list in the hook. |
| `stop-memory-update-reminder.ts` | Prompts for reflection and `/update-memory` if neither the selected project guide nor a repository note was updated in the last 30 minutes.                                                                                                                                                                                                                                                              |
| `stop-auto-continue.ts`          | Blocks stop with an AI-generated "what should you do next?" suggestion. Instead of ending, the agent gets a concrete next step. Combined with `swiz continue`, this creates an autonomous work loop.                                                                                                                                                                                                     |
| `speak-narrator.ts`  | Speaks new assistant text aloud using platform-native TTS (macOS `say`, Linux `espeak-ng`/`espeak`/`spd-say`, Windows PowerShell). Tracks position per session so only incremental text is spoken. Uses PID-aware file locking with heartbeats to queue speech in order. Runs async so it never blocks the session.                                                                                      |
| `stop-unowned-changes.ts` | Blocks stop while uncommitted files in the project have no owning session (no recorded edit or FileOwnership lease). The agent must `claim` each file it wrote and `disown` each it did not; disowned files are then left uncommitted for their owner by `stop-git-status`. Fails open when ownership discovery is unavailable. |
| `stop-git-status.ts` | Modular git workflow validation — detects uncommitted changes, unpushed commits, branch divergence. Blocks stop until git state is clean. Separated into independent validators (context, uncommitted-changes, remote-state, push-cooldown, background-push-detector, action-plan, evaluate) for testability and reusability. See [hook-extraction-pattern.md](docs/hook-extraction-pattern.md) for modular architecture details. |
| `stop-personal-repo-issues.ts` | Blocks stop if there are unassigned issues on a personal repository. |

### PreToolUse (93)

PreToolUse hooks intercept tool calls *before* they execute. A blocking hook here prevents the action entirely — the agent has to find another way.

| Hook                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `pretooluse-active-skills.ts`                  | Injects the skills invoked within the configured recency window before every tool call, keeping the active workflows present in tool context. |
| `pretooluse-process-memory.ts` | Advises when a process exceeds 24 GiB of resident RAM on macOS or Linux. Lists up to ten processes by PID, executable name and RSS. The one-minute advisory cooldown per session and project never delays the separate launch check. |
| `pretooluse-apply-dashboard-polish-gate.ts` | Requires `/apply-dashboard-polish` before editing `.tsx` files at any depth beneath an `admin/` or `dashboard/` directory. Handles multi-file patches and recent Codex `SKILL.md` reads. Skipped when the skill or transcript is unavailable. |
| `pretooluse-no-mixed-tool-calls.ts`            | Blocks Bash commands that are actually tool invocations (e.g. `TaskCreate ...` or `WebFetch ...` in a shell). These are agent tool names, not executables — they must be called as tools, not shell commands.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pretooluse-guardian-awareness.ts` | Uses command-specific transcript evidence before Codex escalation and recovers older receipts across compaction. Successful sandboxed operations stay non-escalated; confirmed restrictions and explicitly uncertain histories reach ordinary platform review with scoped guidance. Bounded history never proves an older attempt absent. Unresolved `git add` denials are counted per command, with a maximum of three before review; a matching success resets the count. Peer ownership holds remain enforced. |
| `pretooluse-banned-commands.ts`                | Blocks `playwright-cli` and `playwriter`, including versioned package runners, package `--call` forms, nested shells, and literal shell calls inside Codex `exec`/`functions.exec`. Ordinary Playwright test commands and textual mentions remain allowed. Blocks `grep` (use `rg`), file-writing `sed`/`awk` (use Edit; read-only usage and stderr suppression are allowed), `rm` (use trash), `cd`, raw `python`, and raw mutating `git stash` commands. Requires Git to be invoked directly as `git` at a shell command boundary; binary paths, command/environment wrappers, nested shells, and shell substitutions are blocked so Git profile rules cannot be bypassed. Enforces Git/GitHub safety by blocking `--no-verify`, unsafe force pushes, commit attribution, `gh --admin`, and `gh --skip-status-check`; lease-based force pushes remain allowed. A stash already proven disposable by `/prune-branches` can be removed through the OID-bound `swiz stash retire <full-oid>` workflow. The hook also blocks shell redirects and heredocs that write files (use the Write/Edit tool instead), and blocks `gh issue create`/`gh issue edit --body` with shell-sensitive inline content (backticks, `$()`, `<...>`). For long or complex bodies, write to a temp file and pass `--body-file /tmp/issue-body.md`; delete the file after the `gh` call. |
| `pretooluse-inline-script-write-gate.ts`       | Blocks inline eval scripts across multiple runtimes that contain file-write API calls. Covered runtimes: `node`/`bun -e`/`--eval` (`writeFile`, `appendFile`, `createWriteStream`, `Bun.write`, and sync variants); `python`/`python3 -c` (`open` write/append modes, `Path.write_text/write_bytes`); `perl -e` (`open >, >>`); `ruby -e` (`File.write`, `IO.write`, `File.open` write mode); `deno eval` (`Deno.writeTextFile/Sync`, `Deno.writeFile/Sync`). Inline eval scripts bypass the native Write/Edit tool review path — use the Write or Edit tools instead. Node, Bun and Deno scripts may still generate other file types (`.json`, `.html`, `.txt`) when the script names the path. |
| `pretooluse-scripted-source-edits.ts`          | Steers agents to Edit and Write instead of scripts that change JS/TS files (`.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`). Warns when a script whose Node, Bun or Deno write calls target those files is saved, and denies running it through `bun`, `node`, `deno`, `tsx`, `ts-node`, a heredoc on standard input, or a save-then-run command. Follows paths through constants, loops, helper parameters, globs and script arguments, and into other modules, so a patch tool that loads its edit list with `import(process.argv[2])` is caught too. Scripts that generate other file types are allowed, as are writes to temporary, build and generated folders, and scripts already committed without changes. |
| `pretooluse-no-merge-conflict-comments.ts`     | Blocks `gh pr comment` and `gh pr review --comment` calls whose body consists only of merge-conflict or rebase-request noise. The project already has local remediation paths (stop-branch-conflicts, /rebase-onto-main) — low-signal public comments add notification noise without value.                                                                                                                                                                                                                                                                                                                        |
| `pretooluse-no-cp.ts`                          | Blocks `cp` usage and redirects to `ditto` for reliable file and directory copying with metadata preservation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pretooluse-git-index-lock.ts`                 | Blocks git commands when `.git/index.lock` exists. Prevents wasting turns on operations that will fail because another git process is running or a stale lock was left behind.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pretooluse-no-npm.ts`                         | Intercepts `npm` and `yarn` commands and redirects to the project's actual package manager. No more lock file corruption from the wrong tool.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pretooluse-low-battery.ts` | Blocks builds, lint and typechecks below **10% battery**, including while charging. Stop and SubagentStop can finish without prompting for retries. |
| `pretooluse-low-disk-space.ts` | Requires **5 GiB free disk space and 2 GiB available RAM** before a launch. Checks shell, terminal, skill and permission requests before daemon dispatch. If either reading is low or unavailable, Swiz blocks work including opaque scripts and Git commands that can run hooks. Recognized inspection and cleanup commands stay available. Low disk warnings suggest up to four ignored worktree outputs on the affected volume, or one for Codex. Swiz leaves worktree files and running processes alone. On macOS a low disk denial also starts `mo clean` in the background when Mole is installed. |
| `pretooluse-no-git-checks.ts`                  | Blocks `--no-git-checks` (and the `npm_config_no_git_checks=1` env-var equivalent) when used with `npm` or `pnpm`. These flags suppress the dirty-worktree / branch-sync checks around `publish` — fix the underlying state instead of bypassing the guard.                                                                                                                                                                                                                                                                                                                                                       |
| `pretooluse-no-home-paths.ts`                  | Blocks `git commit` when any staged file snapshot contains the current user's absolute home-directory path. Reports affected files and requires portable paths plus re-staging. Also separates index mutations (`git add`/`rm`/`mv`) from commits; the scheduled pre-commit validation repeats the same staged-snapshot check so `git commit -a` cannot bypass it. |
| `pretooluse-bun-test-concurrent.ts`            | Requires bounded file-level workers (`--parallel=<1-8>`) for multi-file `bun test` runs and blocks `--concurrent`, which marks every test concurrent. Single-file runs stay focused without worker flags.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pretooluse-protect-sandbox.ts`                | Blocks Bash commands that attempt to disable the sandboxed-edits setting. The sandbox can only be disabled by the user at the terminal — agents cannot opt out.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pretooluse-protect-strict-main.ts`            | Blocks Bash commands that attempt to disable the strict-no-direct-main setting. The feature-branch enforcement can only be disabled by the user at the terminal — agents cannot opt out.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pretooluse-long-sleep.ts`                     | Blocks `sleep` commands over a threshold. Agents shouldn't be waiting in loops — if they are, something is wrong.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pretooluse-ts-quality.ts`                     | Blocks edits that weaken TypeScript quality: `as any` casts, `eslint-disable` comments, and `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck` directives. The type system and linter are authority.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pretooluse-ts-edit-state-gate.ts`             | Blocks edits to `.ts` / `.tsx` files unless project state is `developing`, `reviewing`, or `addressing-feedback`. In `planning`, use triage and design work first — transition state before writing TypeScript.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pretooluse-no-node-modules-edit.ts`           | Blocks any edit to files inside `node_modules/`. Manual edits there are overwritten on the next install — use version upgrades, upstream PRs, or patch-package instead.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pretooluse-no-lockfile-edit.ts`               | Blocks direct edits to lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, etc.). Lockfiles are machine-generated — use the package manager command to regenerate them.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pretooluse-eslint-config-strength.ts`         | Prevents weakening ESLint configs — rules can only be added or escalated, never removed or downgraded. Enforces a quality ratchet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pretooluse-json-validation.ts`                | Validates JSON syntax before any write to a `.json` file. Catches malformed JSON before it breaks the project.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pretooluse-no-direct-deps.ts`                 | Blocks direct edits to dependency blocks in `package.json`. Dependencies must go through the package manager, not hand-edited.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pretooluse-update-memory-enforcement.ts`      | If a prior hook explicitly told the agent to record an `/update-memory` DO/DON'T rule, blocks normal work until the agent reads that skill and writes the rule into a markdown file.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `pretooluse-state-gate.ts`                     | Blocks disallowed tool categories based on current project state. In `released` state, code-change and shell tools are blocked — the project is done.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pretooluse-task-governance.ts`                | Comprehensive task lifecycle enforcement — blocks tools when tasks are missing, stale, exceed the in-progress cap, or violate governance thresholds. Block paths cover no-task, stale-task, over-cap, missing-pending, and deletion-guard scenarios. Uses `STOP.` prefix and `formatActionPlan()` for all denial messages.                                                                                                                                                                                                                                                                                           |
| `pretooluse-require-tasks.ts`                  | Blocks Edit, Write, and Shell tools unless the agent has active tasks. No more undisciplined free-form editing — work must be tracked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pretooluse-no-task-delegation.ts`             | Prevents agents from creating sub-tasks to delegate work instead of doing it. Task creation is for tracking, not avoidance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pretooluse-task-subject-validation.ts`        | Validates task subjects meet quality standards before they're created — no vague "fix stuff" tasks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pretooluse-stale-approval-gate.ts`            | Warns before `git commit` would invalidate an existing PR approval when branch protection dismisses stale reviews. Fires once per 5 minutes (cooldown), then allows subsequent commits. Fails open when `gh` is unavailable or branch is unprotected.                                                                                                                                                                                                                                                                                                                                                              |
| `pretooluse-push-checks-gate.ts` | Checks local tracking refs for remote commits, temporary subjects, potential secrets and large files across outgoing commits. Branch and open-PR reminders use session history and are advisory. |
| `pretooluse-push-cooldown.ts` | Checks the time since the last successful push to this repository. A positive `pushCooldownMinutes` sets the interval. Zero uses 60 seconds. Dry runs and force options are exempt from pacing. |
| `pretooluse-main-branch-scope-gate.ts`         | Enforces scope-based push policy for main branch: trivial changes (≤3 files, ≤20 lines, docs-only) can push to main in solo repos; non-trivial work (features, refactors, multi-file changes) in collaborative repos must use feature branch + PR. Blocks push with actionable guidance.                                                                                                                                                                                                                                                                                                                           |
| `pretooluse-block-commit-to-main.ts`           | Blocks `git commit` when on the default branch in a collaborative repository. Solo repos are allowed to commit directly to main; collaborative repos must use a feature branch and PR workflow.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pretooluse-pr-changes-branch-guard.ts`        | Blocks `git checkout` and `git switch` when the current branch has an open PR with CHANGES_REQUESTED reviews. Forces the agent to address all reviewer feedback before moving to other work.
| `pretooluse-pr-comment-read-gate.ts`           | Blocks `gh api .../pulls/N/comments` and `.../pulls/N/reviews` calls unless `/pr-comments-address` has been recently invoked — but only when on the PR's own branch (non-default branch with an open PR). Prevents fetching reviewer feedback and acting on it without running the full comment-address workflow first. |
| `pretooluse-pr-head-checkout-gate.ts`          | In `work-on-prs` workflows, blocks PR feedback inspection (`gh pr view --comments`), file edits, commits, rebases, and merges when the current branch does not match the selected PR head branch declared in the transcript. Allows PR selection, branch discovery, remote-ref refresh, and checkout or switch to the PR head branch. Fail-open when no PR head branch has been declared yet.                                                                                                                                                                                                                      |
| `pretooluse-issue-workflow-gate.ts`            | In `work-on-issue` workflows, enforces the implementation preflight sequence: blocks file edits and mutating git commands until GitHub connectivity or remote-ref sync evidence (`git fetch`) appears in the transcript. If a linked PR head branch is discovered, blocks edits and commits until the worktree is on that branch or the workflow routes to `work-on-prs`. If a target branch is declared, blocks edits and commits until the worktree matches it. Discovery commands, checkout/switch for alignment, and branch creation are always allowed. Also enforces a task-subject skill gate: if the active in-progress task matches a workflow pattern (e.g. "Work on issue #N" or "Push #N"), all file edits and shell commands are blocked until the corresponding skill (`/work-on-issue` or `/push`) has been invoked in the current or a recent project session. |
| `pretooluse-trunk-mode-branch-gate.ts` | When project trunk mode is enabled, allows checkout/switch to existing branches but blocks branch creation (including implicit remote tracking), reset, orphan, copy and rename operations. Also blocks `gh pr create` and `gh pr checkout` outside the active-review exception. |
| `pretooluse-trunk-mode-worktree-creation.ts` | Requires project opt-in for `git worktree add` and a verified existing ref in trunk mode. Checks direct `git worktree remove` commands for safe cleanup regardless of creation policy, including `git -C` targets. Listing remains available. |
| `pretooluse-branch-intent-gate.ts`             | In work-on-issue and work-on-prs workflows, blocks code edits and branch-creating commands until the transcript explicitly declares both the target branch and integration base. Discovery commands (gh issue/pr lookups, read-only git, checkout/switch to align) are always allowed. Clears once the session names both branches, ensuring implementation begins on the correct branch from the correct base.                                                                                                                                                                                                       |
| `pretooluse-gitflow-integration-base-gate.ts`  | In git-flow repositories (those with origin/dev or origin/develop branches), blocks creating feature branches from or syncing with main. Enforces git-flow discipline: ordinary feature work must use the integration base (dev/develop), not main. Allows explicit hotfix, release, production, backport, and emergency workflows when declared in the transcript.                                                                                                                                                                                                                       |
| `pretooluse-trunk-mode-worktree.ts` | Denies `EnterWorktree` and `Agent` or `Task` with worktree isolation by default. Trunk mode always blocks these implicit branch creations. |
| `pretooluse-issue-sync-before-checkout.ts`     | Runs `swiz issue sync` before any branch-switching git command (`checkout`, `switch`). Ensures the local issue store has fresh upstream data before work begins on a new branch. Async, non-blocking — sync failures are swallowed silently.                                                                                                                                                                                                                                                                                                                                                                        |
| `pretooluse-skill-invocation-gate.ts`          | Blocks `git commit`, `git push`, `gh pr create`, `gh pr merge`, `gh pr checkout`, and `gh pr review --dismiss` unless the corresponding skill has been invoked recently. Trunk mode permits PR merges without `/pr-qa-and-merge` or reviewer approval, leaving mergeability, checks, and branch protection to GitHub. `gh pr checkout` accepts any of `/pr-qa-and-merge`, `/pr-comments-address`, or `/work-on-issue`; other commands require their single paired skill (`/commit`, `/push`, `/pr-open`, `/pr-qa-and-merge`, `/pr-comments-address`). Also gates issue label changes on `/triage-issues` or `/refine-issue`, and self-assignment (`gh issue edit ... --add-assignee @me`) on `/work-on-issue`. Only enforced when the skill is installed on the machine.                                                                         |
| `pretooluse-no-push-when-instructed.ts`        | Blocks `git push` when the transcript contains an explicit "do not push" instruction (e.g. from the `/commit` skill) without a subsequent push-approval signal. Push requires explicit user authorisation.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pretooluse-taskupdate-schema.ts`              | Blocks TaskUpdate calls that include unsupported fields (e.g. `notes`). Lists the allowed schema fields; use only those keys (e.g. put completion evidence in `description`).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pretooluse-dirty-worktree-gate.ts`            | Reports dirty-worktree context during task updates, including when the configured dirty-file threshold is exceeded, without blocking task planning. Covers Claude `TaskUpdate`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pretooluse-no-phantom-task-completion.ts`     | Blocks `TaskUpdate` with `status=completed` when the transcript shows zero non-task tool calls after the task's last `in_progress` transition. Phantom task completion — creating tasks solely to satisfy enforcement gates and immediately marking them done without doing the work — produces this exact signature. Fail-open: if no `in_progress` transition is found in the session transcript the completion is allowed because the hook cannot mechanically audit it. Bypassed when the completion description contains traceable evidence prefixes (`commit:`, `pr:`, `file:`, `test:`, `ci_green:`).          |
| `pretooluse-taskoutput-timeout.ts`             | Blocks TaskOutput calls that are missing a `timeout` parameter or have a timeout exceeding 120 seconds. Missing timeouts block the session indefinitely; excessive timeouts waste time.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pretooluse-pr-age-gate.ts`                    | Blocks `gh pr merge` if the PR has been open for less than the configured grace period (default: 10 minutes; configurable via `swiz settings set pr-age-gate <minutes>`; set to 0 to disable). Enforces a minimum visibility period so team members have time to review. Redirects the agent to other work instead of waiting.                                                                                                                                                                                                                                                                                     |
| `pretooluse-no-ready-to-backlog.ts`            | Blocks `gh issue edit` commands that demote issues from `ready` to `backlog`. Prevents agents from gaming readiness hooks by downgrading triaged work they want to avoid.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pretooluse-no-issue-close.ts`                 | Blocks closing issues via CLI (`gh issue close`, `swiz issue close`, `swiz issue resolve`, `gh api ... state=closed`). Issues must only be closed by pushing commits with `Fixes #N` in the message, ensuring every closure is backed by a code change.                                                                                                                                                                                                                                                                                                                                                            |
| `pretooluse-repeated-lint-test.ts`             | Blocks consecutive same-kind `bun test` / `bun run lint` / `bun run build` calls when no file edit (Edit, Write, or NotebookEdit) occurred between them. Also handles parallel tool-call dispatch correctly by tracking the JSONL source line. Prevents the wasteful pattern of re-running the same command with different output filters instead of reading the full output. When blocking, the denial message includes a concrete transcript file reference (path and source line index) so agents can locate the prior output directly; if the output could not be extracted, guidance is softened accordingly. |
| `pretooluse-stuck-state.ts`                    | Emits advisory context when the transcript shows a silent retry loop: the same file edited too many times without a commit, the same Bash command failing repeatedly, or more than 20 minutes without forward progress. It no longer blocks the next Edit, Write, or Bash call.                                                                                                                                                                                                                                                                   |
| `pretooluse-infraction-escalation.ts`          | A GTA-style wanted level (0–3) for retry-after-block: re-issuing an Edit, Write, or Bash call that a PreToolUse hook already denied, instead of doing what the block asked. The first retry gets a yellow-card advisory (★1); a second-or-later retry is hard-blocked (★2, red card) and directed to the originally-required action or `/re-assess`; immediately after a red card the next event — any tool — is held for one beat with a cooldown block (★3), then the session continues. De-escalates to clear on good behaviour (a successful action or switching away) and as denials age out of the 20-minute window. It never fires on the first block or on healthy-but-improvable advisory state. Pure transcript scan, no state files. |
| `pretooluse-block-tasks-dir-read.ts`           | Blocks `Read` tool calls targeting the tasks directory (`~/.claude/tasks/**`). Direct filesystem reads bypass task state tracking — use `TaskList` or `TaskGet` instead.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pretooluse-block-tasks-dir-bash.ts`           | Blocks `Bash` commands that access the tasks directory (`~/.claude/tasks/**`) via shell reads (`cat`, `ls`, `head`, etc.). Covers the literal expanded path, tilde shorthand, and `$HOME`/`${HOME}` variable forms — use `TaskList` or `TaskGet` instead.                                                                                                                                                                                                                                                      |
| `pretooluse-block-tasks-dir-glob.ts`           | Blocks `Glob` patterns targeting the tasks directory (`~/.claude/tasks/**`). Covers the literal expanded path, tilde shorthand, and `$HOME`/`${HOME}` variable forms — use `TaskList` or `TaskGet` instead.                                                                                                                                                                                                                                                                                                    |
| `pretooluse-block-tasks-dir-edit.ts`           | Blocks `Edit`, `Write`, and `NotebookEdit` tool calls targeting the tasks directory (`~/.claude/tasks/**`). Direct file edits bypass task state tracking — use `TaskCreate`, `TaskUpdate`, or `TaskGet` instead.                                                                                                                                                                                                                                                                                                |
| `pretooluse-block-preexisting-dismissals.ts`   | Blocks follow-up work when the assistant dismisses lint/test/typecheck/build warnings as "pre-existing" or "unrelated" without proving the claim. Scans the transcript for dismissal language after diagnostic-bearing output, and blocks unless the agent has fixed the issues, run a scoped verification, or provided baseline evidence (e.g. git diff) that the diagnostics predate the current changes.                                                                                                                                                                                                        |
| `pretooluse-no-secrets.ts`                     | Blocks Edit/Write/NotebookEdit operations when the proposed content contains likely secret material — private keys, API tokens (AWS, GitHub, Slack, OpenAI, Stripe), or generic credential assignments. Eager counterpart to `stop-secret-scanner.ts`: prevents secrets from landing on disk rather than catching them at commit time. Test files are excluded to allow fixture credentials.                                                                                                                                                                                                                       |
| `pretooluse-bun-api-enforce.ts`                | Blocks Node.js sync file operations (`readFileSync`, `writeFileSync`, `appendFileSync`, `unlinkSync`, `rmSync`) and sync child_process operations (`execSync`, `spawnSync`, `execFileSync`) when the file already uses Bun APIs or has a bun shebang. Enforces Bun-native replacements (`Bun.file()`, `Bun.write()`, `Bun.spawn()`, `Bun.$\`\``). Directory operations (`mkdir`,`readdir`,`stat`) and async spawn/exec remain allowed.                                                                                                                                                                             |
| `pretooluse-todo-tracker.ts`                   | Blocks Edit/Write/NotebookEdit when the write introduces net-new TODO/FIXME/HACK/XXX/WORKAROUND debt markers in comment contexts. Uses a delta check (new count vs old count) to avoid false positives when editing files that already contain such markers. Excludes regex literals, non-comment contexts, hook source files, test files, and generated files — mirroring `stop-todo-tracker.ts` semantics. The stop hook remains as a backstop for bypassed paths.                                                                                                                                               |
| `pretooluse-large-files.ts`                    | Blocks Edit/Write operations that would create or update a file exceeding the configured large-file size threshold (default 500KB) when the path is not covered by a Git LFS rule in `.gitattributes`. Reads `.gitattributes` from disk so uncommitted LFS rules added in the same session are respected. For Edit, projects the result of old→new replacement before measuring. For NotebookEdit, size is not determinable pre-write and is skipped. Threshold is configurable via `swiz settings set large-file-size-kb <value>` at global or project scope.                                                     |
| `pretooluse-workflow-permissions-gate.ts`      | Blocks changes to `permissions:` blocks in `.github/workflows/*.yml` files on non-default branches. GitHub Actions permission changes don't take effect until merged — this prevents accidental privilege escalation that silently activates upon merge.                                                                                                                                                                                                                                                                                                                                                           |
| `pretooluse-manifest-order-validation.ts`      | Blocks edits to `src/manifest.ts` that change stop hook order without updating `src/manifest.test.ts`. Compares projected manifest order against test expectations and shows divergences, preventing failed pre-push test cycles.                                                                                                                                                                                                                                                                                                                                                                                  |
| `pretooluse-apply-rsc-gate.ts`                 | Requires the `/apply-rsc` skill to be invoked before editing Next.js App Router page (`**/app/**/page.tsx`), layout (`**/layout.tsx`), error boundary (`**/app/**/error.tsx`), loading boundary (`**/app/**/loading.tsx`), or colocated client component (`**/app/**/*-client.tsx`) files. Skipped when the skill is not installed. Enforces correct Server/Client Component boundaries and import conventions.                                                                                                                                                                                                                                                                                                                                               |
| `pretooluse-require-convert-to-kotlin.ts`     | Requires the `/convert-to-kotlin` skill to be invoked before editing Java (`*.java`) files in projects where both Gradle and Kotlin have been detected. Enforces migrating Java files to Kotlin to maintain codebase consistency. Skipped when the skill is not installed. |
| `pretooluse-peer-staged-path-deletion.ts`       | Blocks `trash <path>` and `git rm [--cached] <path>` on two tiers. Staged (`A`/`AD`/`M`/`R`/`C`): someone put it in the index deliberately, and in a shared checkout that may be another live session. Untracked (`??`) **and** recorded as edited by another session: the unrecoverable tier — a staged file survives deletion via its blob in the object store, an untracked one has no git object at all. Single-path scoping is not evidence of safety, which is why the wildcard guards miss this shape. Positive ownership evidence only, so a session's own scratch files stay deletable; fails open outside a repository or when Git cannot answer. |
| `pretooluse-collaborate-skill-gate.ts`          | Requires the `/collaborate-with-another-agent` skill to be invoked before `SendMessage` reaches a peer agent session, so peer discovery, lane claims, and collision recovery happen before two sessions start writing the same files. Skipped when the skill is not installed.                                                                                                                                                                                                                                                                                                                                       |
| `pretooluse-concurrent-session-edits.ts`       | Advisory, never blocking. Before an Edit or Write, checks whether another agent session working in the same project touched that exact file within the last two hours (recorded by `posttooluse-session-edits.ts`) and, if so, asks for a re-read first and reminds the agent to stay inside its own change. Goes quiet once this session has written the file after them, so it fires on genuinely stale working copies rather than on every edit.                                                                                                                                                                       |
| `pretooluse-sandboxed-edits.ts`                | Blocks Edit, Write, and NotebookEdit calls targeting paths outside the session's working directory and temporary directories. Enabled by default; disable with `swiz settings disable sandboxed-edits`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pretooluse-sandbox-guidance-consolidation.ts` | Blocks edits that introduce inline issue-guidance patterns. Enforces the use of `buildIssueGuidance()` from hook-utils.ts instead, keeping issue-guidance messages consistent and preventing duplicate patterns across hooks.                                                                                                                                                                                                                                                                                                                                                                                      |
| `pretooluse-claude-md-update-memory-gate.ts`   | Requires a recent `/update-memory` invocation before edits to `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` or `.cursorrules`. Skips this gate when the skill or session transcript is unavailable.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pretooluse-requirements-generate-gate.ts`     | Mandates that the `/generate-requirements` skill was invoked in the current session before any Edit/Write to REQUIREMENTS.md. Blocks the edit until the skill has been used, keeping the requirements spec routed through the canonical workflow. Skipped when the skill is not installed (e.g. agents without the Skill tool) or no transcript is available.                                                                                                                                                                                                                                                        |
| `pretooluse-claude-md-word-limit.ts`           | Checks the projected word count of an explicit `AGENTS.md` or `CLAUDE.md` edit against the configured limit. A sibling symlink resolves to the physical file.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pretooluse-claude-word-limit.ts`              | Blocks a push when the guide nearest the Git invocation directory exceeds the configured word limit. Reports the physical path and overage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pretooluse-offensive-language.ts`             | Scans the last assistant message for two categories of bad behavior: (1) **hedging/deferring** — asking permission instead of acting ("Would you like me to…", "Shall I proceed?", "Let me know if you'd like…"), and (2) **dismissing responsibility** — deflecting issues as "pre-existing", "unrelated to our changes", or "safely ignored". Each pattern triggers a tailored scolding. The agent must produce a new message acknowledging the feedback before the hook allows tool calls to proceed.                                                                                                           |
| `pretooluse-read-grep-stall-guard.ts`          | Blocks Read/Grep/Glob when 15+ consecutive read/search tool calls have occurred without any Edit or Write. Detects stall patterns where the model endlessly reads files without producing output. After any Edit or Write, the counter resets and reads are unblocked.                                                                                                                                                                                                                                                                                                                                             |
| `pretooluse-enforce-taskupdate.ts`             | Blocks all `swiz tasks` CLI usage in Claude Code. Requires native task tools (TaskCreate, TaskUpdate, TaskGet, TaskList) for every task operation.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `speak-narrator.ts`                | Catches up on unspoken assistant text before each tool call. Shares the same incremental position tracker as the PostToolUse and Stop narrator hooks — ensures no text is missed between tool calls. Runs async.                                                                                                                                                                                                                                                                                                                                                                    |
| `pretooluse-measure-test-time.ts`              | Identifies full test suite runs and writes start times to temporary sentinel files. Excludes single file or limited directory test runs to focus on complete suite evaluations. |
| `pretooluse-measure-lint-time.ts`              | Identifies full lint suite runs and writes start times to temporary sentinel files. Excludes single file or limited directory lint runs to focus on complete suite evaluations. |

| `pretooluse-session-edits.ts` | Captures file fingerprints before edit, shell and Codex code-mode calls; correlates observations by session and tool call. |
| `pretooluse-detached-head.ts` | Before an explicit detach or work in a detached checkout, reminds the agent to preserve commits and local changes. Leaves tool permissions unchanged. |
| `pretooluse-install-registry.ts` | Blocks npm, yarn, pnpm, and bun dependency installs unless each invocation specifies a registry or explicitly runs offline. Accepts registry flags and command-scoped registry environment variables, rejects cache preferences as an offline guarantee, and suggests `ditto` from a compatible worktree checkout. |
| `pretooluse-github-identity.ts` | Checks repository access for the target operation and configures a repository-local HTTPS Git credential helper. Before a commit it verifies the effective committer’s email and OpenPGP signing key separately. |
| `pretooluse-dependency-setup.ts` | Checks literal `ditto` dependency-directory copies for readable lockfile and dependency-manifest mismatches before they overwrite a checkout; guides compatible copies through link checks and normal offline setup. Advises LFS-tracked pushes and direct LFS writes about shared Git-directory permissions. |

### PreSkillShellCommand (1)

Claude Code 2.1.332+ checks commands injected while a skill loads through this separate event. Swiz applies command and sandbox rules without task or skill-loading prerequisites, including outside Git repositories and in subagents. Denials block the command; `continue: false` stops the skill. Failed checks block, and this event never grants permission or rewrites arguments.

| Hook | What it does |
|------|-------------|
| `preskillshellcommand-command-policy.ts` | Checks injected Bash and PowerShell commands against the shared command/sandbox policy; blocks PowerShell deletion and defers stash retirement until an ordinary tool call can verify its workflow. |

### PostToolUse (41)

PostToolUse hooks run after a tool completes. They can feed error context back to the agent or inject advisory information.

On Macs with `santactl`, a shell kill or exit 137 can prompt a Santa check. A kill alone cannot identify the cause. Match the alert or denial log to the exact helper, then check its signature and Santa decision separately. Some hosts omit the exit status, so startup also includes a brief reminder. Explicit Santa reports and inconclusive `santactl fileinfo` results get targeted guidance even when the command exits successfully.

The advisory points to `/fix-santa` when available and takes precedence over dependency retry advice. Check PATH, tool managers and caches offline for an already approved installed version. Exclude copies of the suspect build by hash. Verify the signature and Santa rule at the actual path the wrapper selects. For example, Lefthook can resolve a locked platform helper even when a global executable is on PATH.

Use a compatible version for the current invocation only. Preserve project pins, wrappers and managed Git hooks. An explicit policy block ends recovery. If no approved version qualifies, report the local blocker and which checks remain unverified. Swiz never launches a replacement, prompts for approval, drafts messages or contacts anyone.

Dependency setup checks inspect literal `ditto` copies between `node_modules` directories before execution. Readable lockfiles and dependency-related manifest fields must match; unavailable or dynamic inputs remain unverified. Recovery diagnostics inspect package/build/prepare command output, including lifecycle errors hidden by exit code 0. They remain active during skills and suggest bounded repairs without executing installs, rewriting configuration, weakening TLS, or replacing managed Git hooks.

Git LFS diagnostics distinguish shared-cache filesystem denials, missing executables, authentication failures and missing objects. An unsupported locking-API warning alone is not treated as a failed transfer. Recovery preserves lock verification, LFS filters and normal Git hooks; a denied shared `.git/lfs` write calls for the exact required permission and an unchanged normal retry.

| Hook | What it does |
|------|-------------|
| `posttooluse-active-skills.ts` | Refreshes the configured recently active skill context after every tool call so it remains available for the next action. |
| `posttooluse-santa.ts` | Flags possible Santa denials and unresolved policy checks, including during skills. Gives read-only diagnostic steps before any retry. |
| `posttooluse-dependency-setup.ts` | Diagnoses registry TLS, incomplete offline caches, copied workspace layouts, native cache permissions, pnpm lockfile writes, failed Git-hook preparation and Git LFS failures; supplies scoped repair and verification steps. |
| `posttooluse-process-memory.ts` | Reports the same excess-RAM context after tools complete, with an independent one-minute cooldown per session and project. Process-inspection failures remain silent. |
| `posttooluse-detached-head.ts` | Checks the target worktree after edits and shell commands, even during a skill or the Git summary cooldown. Identifies the detached commit and explains how to preserve it. During a rebase or bisect, advises finishing the operation in place. |
| `posttooluse-git-context.ts` | Summarises Git status at most once per minute. After Git commands on a dirty branch, includes active Swiz settings and synced branch protection rules. Detached checkouts get preservation advice. |
| `posttooluse-last-commit-age.ts` | Injects how long ago the current HEAD commit was made after tool use, refreshing at most once per minute so prolonged periods without committed progress stay visible. |
| `posttooluse-commit-author-verification.ts` | After `git commit`, verifies the exact created SHA against the command's effective author and committer identity, including Git directory/config and environment overrides. Preserves explicitly reused authors and rejects placeholder identities. |
| `posttooluse-github-identity.ts` | Rechecks repository access on Git identity changes. Verifies the exact created commit’s signature against the committer’s uploaded keys, including during skills. |
| `posttooluse-unanswered-peer-message.ts` | Reminds the session when a peer agent's message has gone unanswered for three or more tool calls, naming the peer and the address to reply to. Scans the transcript for delivered `from-name` peer messages and later `SendMessage` calls addressed to that name, socket, or `[ref]` form. Context only; non-blocking, two-minute cooldown. |
| `posttooluse-mcp-channel-trace.ts` | Injects a compact auto-steer transport trace after every tool use: terminal transport, MCP channel availability, heartbeat/status age, watcher state, and delivery count. Debug context only; non-blocking. |
| `posttooluse-git-task-autocomplete.ts` | After a successful `git commit` or `git push`, automatically marks any matching "Commit" or "Push" tasks as completed. After a push, reminds the agent to create a CI-wait task. |
| `posttooluse-json-validation.ts` | Re-validates JSON files after any edit or write. Catches any JSON that got corrupted during a tool call. |
| `posttooluse-test-pairing.ts` | Detects when source files were edited without corresponding test updates and reminds the agent. Tests aren't optional. |
| `posttooluse-task-advisor.ts` | Advises at 15 weighted calls and steers at 30 using complete task-divergence evidence; existing hard gates stay unchanged. |
| `posttooluse-pr-context.ts` | Injects PR context (description, review status, CI state) when the agent checks out a branch. Instant situational awareness. |
| `posttooluse-pr-changes-context.ts` | After switching to a branch with an open PR that has CHANGES_REQUESTED reviews, injects urgent guidance directing the agent to run `/pr-comments-address` before committing or pushing. Surfaces the reviewer names and comment previews. |
| `posttooluse-pr-create-refine.ts` | After `gh pr create`, checks if the new PR has a thin or empty description and suggests the /refine-pr skill via `additionalContext`. Non-blocking — advisory only. |
| `posttooluse-prettier-ts.ts` | Auto-formats TypeScript files after edits. Runs async so it never slows the agent down. |
| `posttooluse-task-subject-validation.ts` | Validates task subjects after creation, catching issues that the pre-creation hook might have missed. |
| `posttooluse-task-list-sync.ts` | After TaskList, synchronizes the internal task model (tool_response) into the file-based task store. Idempotent — only writes when subject or status have changed. Emits a sync summary when tasks are created or updated. |
| `speak-narrator.ts` | Speaks new assistant text aloud using platform-native TTS. Incremental — only speaks text added since the last invocation. Runs async so it never slows the agent down. |
| `posttooluse-memory-size.ts` | Advises `/compact-memory` when an edited guide or memory note exceeds either threshold. Reports each physical file once. |
| `posttooluse-file-truncation-guard.ts` | After any Edit or Write, compares the resulting file line count against the git HEAD version. If the file lost ≥50 lines and ≥50% of its content, injects a warning so the agent can recover before committing silently-truncated work. |
| `posttooluse-task-output.ts` | Parses TaskOutput results: blocks on non-zero exits with actionable error context; on successful git push, injects the CI run ID and watch commands so the agent can verify CI without extra plumbing. |
| `posttooluse-push-autosteer-issue.ts` | After a `git push` lands (local HEAD matches the remote tracking branch), schedules an auto-steer message to pick up a ready issue from the issue store — but only when the session has no incomplete tasks and a refined issue is available. Keeps the agent moving between units of work without manual prompting. |
| `posttooluse-push-cooldown.ts` | Records successful foreground pushes for the repository cooldown. Rejected pushes and dry runs leave the previous timestamp intact. |
| `posttooluse-verify-push.ts` | After any `git push`, verifies the local HEAD SHA matches the remote tracking branch SHA. Blocks with a hard error if they diverge — prevents the agent from declaring push success when the commit didn't land on the remote. |
| `posttooluse-state-transition.ts` | Auto-transitions project state based on PR lifecycle: `gh pr create` moves `in-development` → `awaiting-feedback`; `gh pr merge` moves `awaiting-feedback` → `in-development`. |
| `posttooluse-task-audit-sync.ts` | After TaskCreate or TaskUpdate, writes the task subject and status to the swiz audit log. Ensures `recoverSubjectFromAuditLogs` can recover original task subjects after context compaction orphans the native task files. |
| `posttooluse-task-count-context.ts` | After TaskCreate or TaskUpdate, reads session task state and injects compact task-state guidance. Warns urgently when pending tasks drop to ≤1 without repeating raw counts every time. |
| `posttooluse-upstream-sync-on-push.ts` | After `git push` or any `gh pr`/`gh issue` mutation command, fires a non-blocking sync request to the daemon so the IssueStore reflects the new GitHub state immediately — without waiting for the next 2-minute sync interval. |
| `posttooluse-skill-steps.ts` | After a Skill tool call, extracts numbered steps from the skill's `## Steps` section and creates pending tasks for each step that doesn't already exist as a pending/in_progress task. Uses subject fingerprinting and overlap detection to avoid duplicates. |
| `posttooluse-auto-steer.ts` | Consumes any scheduled steer message and types it into the agent's own iTerm2 pane after a tool call, or into the active terminal session when the pane is unknown. Uses [iterm-ax](https://github.com/mherod/iterm-ax-plugin) for Claude Code when installed, so it never types over a draft, and AppleScript otherwise. Scheduled steers are humanised into a natural paragraph at enqueue (falling back to the raw text, e.g. "Continue"). Supports iTerm2 (`write text`) and Terminal.app (`do script`). Runs async. |
| `posttooluse-mid-session-prompt.ts` | After 3+ hours of session activity, checks for drift signals (>10 uncommitted files, stale last commit with dirty tree, new review-requested PRs) and softly suggests /mid-session-checkin via additionalContext. Opt-in via `enforceMidSessionCheckin` setting (default off). Cooldown: 30 minutes. |
| `posttooluse-session-edits.ts` | Records observed file changes from edit, shell and Codex code-mode calls in IssueStore; overlapping sessions produce an ownership warning instead of guessed attribution. |
| `posttooluse-read-claims.ts` | Advises when a read touches uncommitted files with no recorded owner. Reading never creates a lease or establishes authorship; an agent taking responsibility must claim ownership explicitly. Existing claims, recorded edits and disowned files remain unchanged. |
| `posttooluse-jbcontext-reindex.ts` | After git commit, merge, rebase, or pull, triggers background indexing via `jbcontext index --silent`. Keeps semantic search synchronized with recent changes without blocking agent execution. |
| `posttooluse-measure-test-time.ts`            | Matches a finished call to the start marker written by the preToolUse hook, records the test run duration in `.swiz/test-execution-stats.json`, and reports the median of recent runs via systemMessage. |
| `posttooluse-measure-lint-time.ts`            | Matches a finished call to the start marker written by the preToolUse hook, records the lint run duration in `.swiz/lint-execution-stats.json`, and reports the median of recent runs via systemMessage. |
| `posttooluse-agent-message-graph.ts` | Records inter-agent `SendMessage` sends to `~/.swiz/agent-messages.jsonl` so sessions and projects that collaborate can be associated. Stores sender session and cwd, the recipient address as written, and the body size — never the body. Recipient addresses are resolved to projects lazily by the reader, keeping the hook a cheap append. |

### SessionStart (11)

Swiz matches the session trigger first, then the host's native `source` field. A Codex startup receives the Santa reminder on a managed Mac. Resuming or compacting a session does not repeat it.

| Hook | What it does |
|------|-------------|
| `sessionstart-self-heal.ts` | Detects manifest drift by hashing `src/manifest.ts` and comparing to a stored hash. Automatically runs `swiz install` if they differ, keeping agent configs in sync after `git pull`. After a **full** `swiz install --uninstall` or `swiz uninstall` (all agents), self-heal pauses until you run `swiz install` again so manifest drift cannot undo an intentional removal. |
| `sessionstart-environment-detects.ts` | Injects a structured snapshot of swiz detections at session start: process-level agent guess, SessionStart payload fields (`agent_type`, `model`, `source`, …), project stacks, frameworks/ecosystems, CI config signals, terminal/shell, and `isRunningInAgent()`. |
| `sessionstart-santa.ts` | On macOS with `santactl` on PATH, reminds the agent to prefer approved installed tools and investigate a kill before retrying. |
| `sessionstart-health-snapshot.ts` | Captures a baseline of project health (lint state, test state, git state) at session start so the agent knows what it's walking into. |
| `sessionstart-jbcontext-warmup.ts` | Probes jbcontext configuration at session start. If unindexed, triggers background semantic index warmup; if indexed, emits active index status context into the session. |
| `sessionstart-state-context.ts` | Injects the current project state (e.g., `in-development`, `awaiting-feedback`) and allowed transitions into the session context so the agent always knows its lifecycle position. |
| `sessionstart-websearch-suggester.ts` | Reminds the agent that WebSearch is available for unfamiliar errors, framework version-specific behaviours, and security/best-practice validation. Claude-only — no-ops for agents without a WebSearch surface. |
| `sessionstart-morning-standup-prompt.ts` | Suggests `/morning-standup` once per cwd per calendar day so the day's shortlist gets lined up before work begins. Soft suggestion only. Opt-in via `enforceMorningStandup` setting (default off). |
| `sessionstart-weekly-retro-prompt.ts` | Suggests `/weekly-retro` on the first session of each ISO week, gated on the last 7 days having ≥3 merged PRs. Surfaces drift the daily standup cannot see. Soft suggestion only. Opt-in via `enforceWeeklyRetro` setting (default off). |
| `speak-narrator.ts` | Speaks any assistant text generated during session startup. Catches up on the transcript before the first tool call. Runs async. |
| `sessionstart-compact-context.ts` | Re-injects core project conventions after context compaction events. The agent keeps its bearings even in long sessions. |

### PreCompact (2)

| Hook                          | What it does                                                                                                                                                                                                                      |
|-------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `precompact-task-snapshot.ts` | Snapshots all current-session task IDs and statuses to disk before context compaction rewrites the transcript. The sessionstart-compact-context hook reads this snapshot on resume to verify and recreate any missing task files. |
| `precompact-speak.ts`         | Speaks "Just a moment while I gather my thoughts" before context compaction begins, giving audible feedback that the agent is about to pause for compaction.                                                                      |

### PostCompact (1)

PostCompact fires immediately after the transcript is compacted, giving hooks a deterministic recovery point that no longer depends on SessionStart firing.

| Hook | What it does |
|------|-------------|
| `postcompact-task-restore.ts` | Reads the pre-compaction task snapshot after compaction, recreates any task files lost in the rewrite, and injects recovery guidance (run TaskList, close stale tasks) directly — without relying on the SessionStart compact heuristic. |

### PermissionRequest (1)

PermissionRequest fires when a tool call needs a permission decision, giving the infraction layer visibility into permission-gated attempts it never used to see.

| Hook | What it does |
|------|-------------|
| `permissionrequest-infraction-record.ts` | Records each permission request per session, keyed the same way the infraction scanner keys blocked attempts, and escalates an advisory when the same action repeatedly needs permission instead of being re-attempted blindly. |

### UserPromptSubmit (6)

| Hook | What it does |
|------|-------------|
| `userpromptsubmit-git-context.ts` | Injects current git branch and status into every prompt. The agent always knows where it is in the repo. |
| `userpromptsubmit-santa.ts` | Routes Santa reports and explicit `/fix-santa` invocations to local checks for an already approved, compatible version. |
| `userpromptsubmit-task-advisor.ts` | Surfaces active tasks before each prompt so the agent stays focused on what it was supposed to be doing. |
| `userpromptsubmit-skill-steps.ts` | When the user's message starts with a `/skill-name` invocation, extracts steps from the skill's SKILL.md and creates pending tasks. Renders content before extraction and applies quality filtering. |
| `userpromptsubmit-jbcontext-search.ts` | Performs semantic code search via jbcontext using the user's prompt and injects the top relevant code snippets into prompt context. |
| `speak-narrator.ts` | Catches up on any unspoken assistant text when the user submits a prompt. Ensures narration stays current even during idle periods. Runs async. |

### Notification (1)

Notification hooks are triggered by the daemon when it detects events such as new assistant messages in watched sessions.

| Hook | What it does |
|------|-------------|
| `notification-speak.ts` | Speaks daemon-detected assistant messages via platform-native TTS when `speak` is enabled. Triggered by the daemon's monitoring loop; fire-and-forget so it never blocks the notification path. |

### PostToolUseFailure (4)

PostToolUseFailure fires when a Claude tool call fails, giving hooks the failure signal directly instead of inferring it from transcript scans.

| Hook | What it does |
|------|-------------|
| `posttoolusefailure-retry-advisor.ts` | Tracks consecutive same-tool failures per session in memory and, once a tool fails repeatedly, advises stopping to read the error and change approach rather than retrying blindly. |

The shared `posttooluse-session-edits.ts` observer also records partial mutations
from failed tools using the matching pre-tool observation.

The shared `posttooluse-dependency-setup.ts` hook also reads failure-event errors and provides the same dependency recovery guidance.

The shared `posttooluse-santa.ts` hook checks shell failures from the first error, before the repeated-failure threshold.

## Plugin Marketplace

The `swiz-core` package supports Claude Code and Codex with shared skills,
the Swiz MCP task server, and separate hook configurations generated from the
canonical manifest. It requires Bun and a linked `swiz` CLI on the host's PATH.
Claude Code plugin hooks require version 2.1.332 or newer for injected-command protection; verify the version of the client loading the plugin.

```bash
# In Claude Code
/plugin marketplace add mherod/swiz
/plugin install swiz-core@swiz-marketplace
```

```bash
# In a terminal for Codex; then install swiz-core from /plugins
codex plugin marketplace add mherod/swiz
```

Restart the session after installation. In Codex, review and trust the plugin
definitions in `/hooks`. For Codex, preview overlapping registrations with
`swiz install --codex --hooks-only --dry-run`, then omit `--dry-run` to
remove the standalone entries covered by matching, trusted plugin commands.
Run the same installer after disabling the plugin to restore standalone coverage.
Use `swiz-install` for setup and migration,
`swiz-plugin-doctor` to diagnose missing capabilities, and
`swiz-plugin-update` to refresh an existing install.

Use `swiz-manage-mcp` to review or change saved MCP registrations across
agent harnesses.

See the [plugin guide](plugins/swiz-core/README.md) for prerequisites, local
development, host limitations, migration, verification, and removal.

## Commands

### `swiz install`

Deploy all bundled hooks to agent settings from the canonical manifest. **Merge-based** — swiz hooks are added alongside your existing hooks, never replacing them.

```bash
swiz install              # all agents with configurable hooks
swiz install --claude     # Claude Code only
swiz install --cursor     # Cursor only
swiz install --gemini     # Gemini CLI only
swiz install --codex      # Codex CLI only (~/.codex/hooks.json)
swiz install --antigravity # Antigravity CLI only (~/.gemini/config/hooks.json)
swiz install --dry-run    # line-by-line unified diff, no writes
```

- **Codex hook settings and trust** — `swiz install --codex` writes `~/.codex/hooks.json`. Current clients use `features.hooks`; older versions may use `features.codex_hooks`. Check the running client's settings and review the hook definitions in `/hooks` where supported.
- **Merge, not replace** — user-defined hooks (sound effects, agent hooks, inline scripts, etc.) are preserved. Only swiz-managed hooks are touched.
- **Claude injected commands** — standalone installation checks `claude --version` and adds `PreSkillShellCommand` only on 2.1.332+. An unknown version preserves existing entries and warns; an older version removes only Swiz-managed entries for this event. After upgrading, re-run installation and verify the client actually loading the settings.
- **Permission denies** — for Claude Code, install also adds a small set of `permissions.deny` entries (currently `Bash(cd:*)`), a backstop that holds even when the swiz hooks are not running. Existing deny entries are kept, and `swiz uninstall` removes only the entries swiz manages. The set stays deliberately narrow: only safety and sandboxing bans that the `pretooluse-banned-commands` hook already enforces unconditionally, with an obvious safer alternative. A settings deny cannot be overridden by an allow rule and shows the agent no guidance.
- **Legacy replacement** — if you previously had hooks at `~/.claude/hooks/`, swiz detects and replaces them with the portable versions from the swiz project.
- **Idempotent** — running install twice produces the same result. Old swiz hooks are stripped before new ones are added.
- Dry run shows an LCS-based unified diff of exactly what would change, plus counts of hooks added/replaced/preserved.
- Creates a `.bak` backup before writing.
- If a running agent process (e.g. Claude Code) reverts the write within 1.5s, swiz detects and warns you to close sessions first.

### `swiz uninstall`

Remove only swiz-managed hooks and permission-deny entries from agent settings while preserving any user-defined hooks and denies.

```bash
swiz uninstall              # all agents
swiz uninstall --cursor     # Cursor only
swiz uninstall --dry-run    # preview removals
```

### `swiz status`

Show installation state for every agent — binary location, settings file, hook counts (swiz vs other), and active event names.

```bash
swiz status
swiz status --no-health      # skip project health checks
```

### `swiz settings [show | enable | disable | set]`

View and modify effective settings. Global values live in `~/.swiz/settings.json`, project overrides in `<repo>/.swiz/config.json`, and supported session overrides are keyed by session ID. Resolution is session → project → global → default for settings available at those scopes.

```bash
swiz settings show --json                              # inspect effective settings
swiz settings enable quality-checks-gate --project     # project override
swiz settings set collaboration-mode team --project   # string/numeric values use set
swiz settings disable auto-continue --session --dir <path>
```

Writes create a backup first. Use the CLI rather than editing JSON directly so scope validation, conflicts, and typed values are checked. Omit a scope for global settings; project-only settings such as `trunk-mode` and `default-branch` select project scope automatically.

Swiz denies new worktrees by default in every project, including worktrees for existing branches and detached commits. You can still [inspect and integrate existing worktrees](#swiz-worktree) or switch to an existing branch in the current checkout. To opt in, run `swiz settings enable allow-worktrees --project` from the target project root. Run `swiz settings disable allow-worktrees --project` to turn creation off again. Neither command changes existing worktrees.

With both `allow-worktrees` and trunk mode enabled, the PreToolUse hook and shell shim permit only an explicit ref that Git can verify in the target repository, such as `git worktree add <path> <existing-branch>`. Preserve any `git -C <repo>` options. Trunk mode still blocks implicit branch creation, branch resets, forced worktrees, `EnterWorktree`, and agent worktree isolation. Git's [branch ownership and checkout checks](https://git-scm.com/docs/git-worktree) still apply.

<details>
<summary>CLI settings</summary>

<!-- settings-table:start -->
| Setting / CLI name | Default | Required? | Scopes | Description | Example value |
|---|---:|:---:|---|---|---|
| `autoContinue` / `auto-continue` | `false` | No | global, project, session | Continue automatically after a stop event | `true` |
| `prMergeMode` / `pr-merge-mode` | `true` | No | global, session | Guide PRs through rebase, CI, review resolution, and merge | `false` |
| `critiquesEnabled` / `critiques-enabled` | `true` | No | global | Include process/product critiques in auto-continue output | `false` |
| `pushGate` / `push-gate` | `false` | No | global, project | Require explicit approval before push | `true` |
| `skipSecretScan` / `skip-secret-scan` | `false` | No | global | Skip outgoing secret scanning; leave disabled for normal use | `false` |
| `ignoreMcpTools` / `ignore-mcp-tools` | `true` | No | global | Skip hooks for `mcp__*` tool calls | `false` |
| `relaxSubagentHooks` / `relax-subagent-hooks` | `true` | No | global | Relax enforcement for orchestrated subagent sessions | `false` |
| `mcpChannels` / `mcp-channels` | `false` | No | global | Enable Claude channel capabilities in `swiz mcp` | `true` |
| `sandboxedEdits` / `sandboxed-edits` | `true` | No | global | Restrict edits to the cwd and temporary directories | `true` |
| `speak` / `speak` | `false` | No | global, project | Read agent output aloud | `true` |
| `suggestWebSearch` / `suggest-web-search` | `true` | No | global, project | Inject a web-search reminder at session start | `false` |
| `autoSteer` / `auto-steer` | `false` | No | global | Type scheduled continuation text into the terminal on macOS | `true` |
| `humaniseAutoSteer` / `humanise-auto-steer` | `false` | No | global | Rewrite scheduled steer messages into natural prose | `true` |
| `swizNotifyHooks` / `pseudo-hooks` | `false` | No | global | Let daemon monitoring synthesize pseudo-hook dispatches | `true` |
| `autoSteerTranscriptWatching` / `auto-steer-transcript-watching` | `false` | No | global, project | Drive auto-steer from transcript monitoring | `true` |
| `transcriptMonitorMaxConcurrentDispatches` / `transcript-monitor-max-concurrent-dispatches` | `0` | No | global, project | Cap concurrent transcript dispatches; `0` is unlimited | `2` |
| `updateMemoryFooter` / `update-memory-footer` | `false` | No | global | Add memory-update guidance to stop footers | `true` |
| `gitStatusGate` / `git-status-gate` | `true` | No | global | Block stop while the worktree is dirty | `true` |
| `nonDefaultBranchGate` / `non-default-branch-gate` | `true` | No | global | Block stop with unmerged work on a non-default branch (a branch with no open PR, or whose PR is already merged, is always blocked) | `true` |
| `ci` | `true` | No | global, project | Enable CI awareness, polling, status display, and checks | `true` |
| `changesRequestedGate` / `changes-requested-gate` | `true` | No | global | Block stop with unresolved changes-requested reviews | `true` |
| `personalRepoIssuesGate` / `personal-repo-issues-gate` | `true` | No | global | Block stop on actionable issues in personal repositories | `true` |
| `issueCloseGate` / `issue-close-gate` | `false` | No | global | Require confirmation before closing issues | `true` |
| `memoryUpdateReminder` / `memory-update-reminder` | `false` | No | global | Prompt for memory capture at session stop | `true` |
| `qualityChecksGate` / `quality-checks-gate` | `true` | No | global, project | Run lint and typecheck before stop | `true` |
| `strictNoDirectMain` / `strict-no-direct-main` | `false` | No | global, project | Require feature branches and PRs for the default branch | `true` |
| `trunkMode` / `trunk-mode` | `false` | No | project | Work directly on the default branch | `true` |
| `allowWorktrees` / `allow-worktrees` | `false` | No | project | Allow agents to create new Git worktrees in this project | `true` |
| `autoPull` / `auto-pull` | `false` | No | project | Let the daemon fast-forward a clean branch to its upstream after fetching | `true` |
| `prAgeGateMinutes` / `pr-age-gate` | `10` | No | global | Minimum PR age before merge | `15` |
| `pushCooldownMinutes` / `push-cooldown-minutes` | `0` | No | global | Minimum interval between pushes in minutes. Zero uses 60 seconds. | `1` |
| `taskDurationWarningMinutes` / `task-duration-warning-minutes` | `10` | No | global, project | Warn when an in-progress task runs too long | `20` |
| `skillRecencyMaxTurns` / `skill-recency-max-turns` | `100` | No | global, project | Maximum turns (tool results count) searched for recent skill usage; skills used in the last 10 minutes always count | `150` |
| `skillRecencyMaxAgeMinutes` / `skill-recency-max-age-minutes` | `20` | No | global, project | Maximum age searched for recent skill usage | `30` |
| `narratorSpeed` / `narrator-speed` | `0` | No | global | Narrator words per minute; `0` uses the system rate | `180` |
| `memoryLineThreshold` / `memory-line-threshold` | `1400` | No | global, project | Memory-file line warning threshold | `1200` |
| `memoryWordThreshold` / `memory-word-threshold` | `5000` | No | global, project | Memory-file word warning threshold | `4500` |
| `dirtyWorktreeThreshold` / `dirty-worktree-threshold` | `15` | No | global, project | Uncommitted-file threshold for edit governance | `20` |
| `largeFileSizeKb` / `large-file-size-kb` | `500` | No | global, project | Advisory large-file threshold in KB | `750` |
| `largeFileSizeBlockKb` / `large-file-size-block-kb` | `5120` | No | global | Hard push block threshold in KB | `10240` |
| `defaultBranch` / `default-branch` | auto-detect | No | project | Override the detected default branch | `main` |
| `narratorVoice` / `narrator-voice` | system default | No | global | Platform TTS voice name | `Samantha` |
| `ambitionMode` / `ambition-mode` | `standard` | No | global, project, session | Select `standard`, `aggressive`, `creative`, or `reflective` initiative | `creative` |
| `collaborationMode` / `collaboration-mode` | `auto` | No | global, project, session | Select `auto`, `solo`, `team`, or `relaxed-collab` workflow | `team` |
| `autoTransition` / `auto-transition` | `true` | No | global | Advance project state on git/PR lifecycle events | `false` |
| `taskAutoTransition` / `task-auto-transition` | `true` | No | global | Allow pending tasks to pass through `in_progress` automatically | `false` |
| `auditStrictness` / `audit-strictness` | `strict` | No | global, project | Select `strict`, `relaxed`, or `local-dev` governance | `relaxed` |
| `actionPlanMerge` / `action-plan-merge` | `false` | No | global, project | Create tasks from hook and skill action plans | `true` |
| `enforceEndOfDay` / `enforce-end-of-day` | `true` | No | global | Require the end-of-day workflow when work is unpushed | `false` |
| `enforceUnblockMyself` / `enforce-unblock-myself` | `true` | No | global | Advise when retry loops make no progress | `false` |
| `enforceMidSessionCheckin` / `enforce-mid-session-checkin` | `false` | No | global | Suggest a check-in when long sessions drift | `true` |
| `enforceMorningStandup` / `enforce-morning-standup` | `false` | No | global | Suggest one morning standup per day | `true` |
| `enforceWeeklyRetro` / `enforce-weekly-retro` | `false` | No | global | Suggest one weekly retro when activity qualifies | `true` |
<!-- settings-table:end -->

</details>

Advanced project-only fields not exposed as ordinary registry settings are `profile` (`solo` / `team` / `strict`), `trivialMaxFiles` (default `3`), `trivialMaxLines` (default `20`), `disabledHooks`, `plugins`, `hooks`, and `largeFileAllowPatterns`. All are optional; see `ProjectSwizSettings` in `src/settings/types.ts` for their validated shapes. Global settings also support optional `statusLineSegments`, `disabledHooks`, and `githubWebhookSecret`; never commit a real webhook secret.

<details>
<summary>Runtime environment overrides</summary>

These are optional user-facing and operational overrides. Agent-injected detection variables and test-only fixture variables are intentionally not configuration.

| Variable | Default | Required? | Description | Example |
|---|---:|:---:|---|---|
| `AI_PROVIDER` | auto-select | No | Force `openrouter`, `claude`, or `gemini` | `AI_PROVIDER=claude swiz idea` |
| `OPENROUTER_API_KEY` | unset | No | Enable OpenRouter, the first automatic AI provider | `OPENROUTER_API_KEY=<token>` |
| `GEMINI_API_KEY` | Keychain/CLI auth | No | Enable Gemini API-key auth | `GEMINI_API_KEY=<token>` |
| `GEMINI_MODEL` | `gemini-flash-latest` | No | Override and validate the Gemini model at startup | `GEMINI_MODEL=gemini-2.5-pro swiz idea` |
| `ANTHROPIC_MODEL` | merged Claude setting | No | Override the Claude Code model reported by `swiz model` | `ANTHROPIC_MODEL=sonnet swiz model` |
| `SWIZ_AGENT_TOOL_CAPABILITIES` | unset | No | Pass an ephemeral JSON inventory to skill conversion | `SWIZ_AGENT_TOOL_CAPABILITIES='{"agentId":"codex","toolNames":["web.run"]}'` |
| `SWIZ_BYPASS` | unset | No | Bypass shell shims for one command | `SWIZ_BYPASS=1 grep pattern file` |
| `SWIZ_SHIM` | context-aware | No | Set `strict` to block shimmed commands in interactive shells too | `SWIZ_SHIM=strict` |
| `SWIZ_DIRECT` | unset | No | Allow direct checkout execution instead of the global link | `SWIZ_DIRECT=1 bun run index.ts help` |
| `SWIZ_TIMEOUT` | `0` (off) | No | Global CLI timeout in seconds | `SWIZ_TIMEOUT=30 swiz status` |
| `SWIZ_DAEMON_PORT` | `7943` | No | Change the daemon and dispatch port | `SWIZ_DAEMON_PORT=8080 swiz daemon` |
| `SWIZ_DAEMON_ORIGIN` | derived localhost URL | No | Override the daemon URL used by `ci-wait` | `SWIZ_DAEMON_ORIGIN=http://127.0.0.1:8080` |
| `SWIZ_NO_DAEMON` | unset | No | Force direct dispatch/GitHub computation | `SWIZ_NO_DAEMON=1 swiz dispatch stop` |
| `SWIZ_DEBUG` | unset | No | Enable diagnostic logging | `SWIZ_DEBUG=1 swiz status` |
| `SWIZ_WORKER_POOL_SIZE` | `2` | No | Set dispatch worker count from `1` to `8` | `SWIZ_WORKER_POOL_SIZE=4 swiz daemon` |
| `SWIZ_SLOW_HOOK_THRESHOLD_MS` | `3000` | No | Change slow-hook diagnostic threshold | `SWIZ_SLOW_HOOK_THRESHOLD_MS=5000` |
| `SWIZ_DAEMON_WORKER_HOTPATH` | enabled | No | Set `0` to disable the daemon worker hot path | `SWIZ_DAEMON_WORKER_HOTPATH=0` |
| `SWIZ_CAPTURE_INCOMING` | enabled | No | Set `0` to disable sanitized incoming captures | `SWIZ_CAPTURE_INCOMING=0` |
| `SWIZ_CAPTURE_INCOMING_PAYLOADS` | enabled | No | Backward-compatible capture disable switch | `SWIZ_CAPTURE_INCOMING_PAYLOADS=0` |
| `SWIZ_CAPTURE_INCOMING_RAW` | `0` | No | Opt into exact raw payload companions | `SWIZ_CAPTURE_INCOMING_RAW=1` |
| `SWIZ_INCOMING_RETENTION_MS` | `600000` | No | Incoming-capture retention age | `SWIZ_INCOMING_RETENTION_MS=1800000` |
| `SWIZ_INCOMING_MAX_BYTES` | `67108864` | No | Total incoming-capture byte cap | `SWIZ_INCOMING_MAX_BYTES=134217728` |
| `SWIZ_INCOMING_JSONL_MAX_BYTES` | `4194304` | No | Per-event JSONL segment cap | `SWIZ_INCOMING_JSONL_MAX_BYTES=8388608` |
| `SWIZ_HOOK_LOG_MAX_RECORDS` | `2000` | No | Hook-log record cap (newest kept) | `SWIZ_HOOK_LOG_MAX_RECORDS=5000` |
| `SWIZ_HOOK_LOG_MAX_BYTES` | `33554432` | No | Hook-log byte cap | `SWIZ_HOOK_LOG_MAX_BYTES=67108864` |
| `SWIZ_HOOK_LOG_MAX_AGE_DAYS` | `30` | No | Hook-log retention age | `SWIZ_HOOK_LOG_MAX_AGE_DAYS=14` |
| `SWIZ_HOOK_LOG_MAINTENANCE_INTERVAL_MS` | `300000` | No | Hook-log compaction interval | `SWIZ_HOOK_LOG_MAINTENANCE_INTERVAL_MS=600000` |
| `SWIZ_PROMPT_CACHE_DIR` | `~/.swiz/prompt-cache` | No | Relocate the humanised-prompt cache | `SWIZ_PROMPT_CACHE_DIR=/tmp/swiz-prompts` |
| `GH_API_CACHE_DURATION` | `20s` | No | Set the `gh api --cache` duration | `GH_API_CACHE_DURATION=60s` |
| `GH_FALLBACK_CACHE_TTL_MS` | `300000` | No | Set fallback GitHub cache TTL | `GH_FALLBACK_CACHE_TTL_MS=600000` |
| `SWIZ_GH_CACHE_DIR` | `/tmp/swiz-gh-cache` | No | Relocate the fallback GitHub cache | `SWIZ_GH_CACHE_DIR=/tmp/my-swiz-gh-cache` |

</details>

### `swiz memory`

Inspect rule and memory/context files for the detected agent (or force one with flags). Optionally validate against configured thresholds.

Within a Git checkout, Swiz searches from the target directory up to the owning repository root. A nearer `CLAUDE.md` takes precedence over an ancestor’s `AGENTS.md`. At the same scope `AGENTS.md` wins. A sibling symlink in either direction is counted once, including across providers with `--all`. Size checks do not merge or link files. Explicit edits are checked against the physical file being changed.

```bash
swiz memory                 # detected agent, or all agents if no context is detected
swiz memory --strict        # fail if any memory file exceeds its threshold
swiz memory --all           # always show all agents
swiz memory --codex         # inspect Codex-specific memory/context paths
swiz memory --codex --dir /path/to/project
```

| Flag               | Description                                                                                            |
|--------------------|--------------------------------------------------------------------------------------------------------|
| `--strict`         | Exit with error if any memory file exceeds its line/word threshold (useful in CI and pre-commit hooks) |
| `--all`            | Show memory hierarchy for all agents (default when no agent context is detected)                       |
| `--claude`         | Force Claude Code agent                                                                                |
| `--cursor`         | Force Cursor agent                                                                                     |
| `--gemini`         | Force Gemini CLI agent                                                                                 |
| `--codex`          | Force Codex agent                                                                                      |
| `--dir, -d <path>` | Target project directory (default: cwd)                                                                |

For Codex, `swiz memory --codex` surfaces:

- the nearest repository guide and project notes under `.swiz/memory/`
- global rules: `~/.codex/AGENTS.md`
- global instructions: `~/.codex/instructions.md`

### `swiz hooks [event] [script]`

Inspect hook configurations across all agents.

```bash
swiz hooks                         # list all events from all agents
swiz hooks Stop                    # show hooks registered for Stop
swiz hooks Stop secret-scanner     # print the full source of a hook script
swiz hooks --details <dispatch-id> # read the findings for a recent dispatch
```

Codex receives one actionable Stop finding. Swiz limits a Stop or PostToolUse reply to 20 lines across the visible fields and estimates wrapping at 48 columns. Desktop can group several replies, and the actual wrap width depends on the window and font. Git advice reports relevant branch state, ownership and protection counts. It skips the settings reference and periodic age reminders.

When tool feedback exceeds that budget, use the printed `swiz hooks --details` command to read individual reports from the rotating local hook log. This lookup never runs the hooks again. Long reports keep the beginning and final instructions, with an omission marker if they exceed 8,192 characters per field.

### `swiz skill [name]`

Read and expand skill definitions used by Claude Code, Codex, and other AI agents.

```bash
swiz skill              # list all available skills
swiz skill commit       # print skill with inline commands expanded
swiz skill --raw commit # raw SKILL.md without expansion

# Copy cross-agent skills in either direction (copy-only)
swiz skill --sync --from claude --to agents  # ~/.claude/skills -> ~/.agents/skills
swiz skill --sync --from agents --to claude  # shared roots -> ~/.claude/skills

# Sync Gemini skills to Claude, converting Markdown to Claude tool names
swiz skill --sync-gemini                     # sync ~/.gemini/skills -> ~/.claude/skills
swiz skill --sync-gemini --dry-run           # preview sync actions only
swiz skill --sync-gemini --overwrite         # allow replacing existing target skills

# Convert skills between agents (copies + rewrites tool references)
swiz skill --convert --from gemini --to claude            # convert all Gemini skills to Claude
swiz skill --convert --from claude --to cursor --dry-run  # preview remapping without writing
swiz skill --convert --from codex  --to claude --overwrite
swiz skill --convert --from claude --to gemini commit      # convert a single named skill
```

Skills use deterministic first-found precedence: project `.skills/`; `.agents/skills/` from the current directory through the repository root (nearest first); user `~/.agents/skills/`; legacy direct `~/.agents/<skill>/`; then provider globals (`~/.claude/skills/`, `~/.cursor/skills/`, `~/.gemini/skills/`, `~/.gemini/antigravity/skills/`, `~/.gemini/antigravity/global_skills/`, `~/.codex/skills/`). Symlinked skill directories are supported.

Both `--convert` and `--sync` keep nested entrypoints such as `quick-question/qq/SKILL.md` inside their parent skill. Swiz remaps tool names in Markdown, including nested entrypoints, and copies other regular files byte for byte. A file with a hidden path component must be in the source Git index. For example, staging `assets/.gitignore` or `.templates/guide.md` includes that file and leaves untracked neighbours out. Outside a Git checkout, hidden files stay local. Swiz always excludes `.git`, `.DS_Store` and `node_modules` from the source.

`--convert` skips existing skills unless you pass `--overwrite`. `--sync` reconciles an existing installation per file using tool-name conversion, Git history and modification times. It keeps equivalent copies and newer target edits, adds new files and attempts to merge divergent edits. If a conflict remains, sync skips that skill unless you allow a whole-skill replacement with `--overwrite`. Preview removals with `--dry-run --overwrite`. `--sync-gemini` is shorthand for `--sync --from gemini --to claude`.

Sync stages each replacement and swaps it into place. A target that appears while staging is protected unless you pass `--overwrite`. Sync reports lower-precedence sources as `ignored … (shadowed by …)`. If a skill fails, sync continues with the remaining skills, lists failures in the summary and exits non-zero.

The `agents` pseudo-provider writes to the standard user root `~/.agents/skills/<skill>/SKILL.md`. As a sync source it reads repository `.agents/skills` roots, that user root, and the legacy direct `~/.agents/<skill>/SKILL.md` fallback in precedence order. Content conversion and command export require provider-specific tool aliases, so `agents` is intentionally unsupported for `--convert` and `--to-command`.

`--convert` performs a content-aware conversion: it builds a reverse alias map for the source agent, composes it with the target agent's alias table, and rewrites both the frontmatter `allowed-tools` list and whole-word tool references in the body. Permission-specifier tokens like `Bash(git add:*)` remap the base tool name and keep the specifier. Tool names with no target-side equivalent are preserved as-is and reported as warnings — no silent data loss. Pass a skill name to convert just that skill. Supported agent IDs: `claude`, `cursor`, `gemini`, `codex`.

The `` !`command` `` inline syntax is expanded by default — shell commands inside skill content are executed and their output is inlined.

### `swiz shim`

Shell-level command interception that works with **any** agent — no hook event support required. Installs wrapper functions into your shell profile that intercept commands like `grep`, `npm`, `sed`, `node`, and `rm` before they execute.

```bash
swiz shim                 # show installation status
swiz shim install         # add to ~/.zshenv (default for zsh)
swiz shim install .zshrc  # add to ~/.zshrc instead
swiz shim install --dry-run
swiz shim uninstall       # remove from all profiles
```

**How it works:**

- In **non-interactive shells** (agent context): commands are **blocked** with a clear error message explaining the correct alternative. The agent sees exit code 1 and adapts.
- In **interactive shells** (human typing): a yellow **warning** is printed but the command proceeds normally.
- **Bypass**: `SWIZ_BYPASS=1 grep ...` or `command grep ...` to skip the shim.
- **Force strict mode**: `SWIZ_SHIM=strict` to block even in interactive shells.

Package-manager shims resolve the command's target project, including the directory passed to `npm`/`npx --prefix`. The nearest explicit `package.json#packageManager` declaration wins. Without one, swiz uses lockfiles; mixed npm and non-npm lockfiles are treated as ambiguous and do not trigger a shell-shim block. A parent `pnpm-lock.yaml` therefore cannot override a nearer explicit npm project.

The Bash and Zsh shim checks `git worktree add` and `git worktree remove` immediately before Git runs, even when the agent has no PreToolUse support. It follows `git -C` to the target repository. Creation requires that project's `allow-worktrees` opt-in and, in trunk mode, an explicit existing ref. [Removal checks](#remove-a-merged-worktree) apply independently. If Swiz cannot verify a change, it blocks the command in non-interactive and strict shells. `git worktree list` remains available.

The Git shim also protects populated files during restore, staged paths during removal and trunk branches during checkout. It allows index-only restores and passes filenames after `--` unchanged. Commit checks cover the configured identity, signing, attribution and staged content. GitHub access follows the destination of the operation. Session ownership, user instructions and workflow reminders stay in the hooks.

Direct pushes, `swiz push-wait` and `swiz push-ci` inspect the commits going to each destination using local tracking refs. Fetch the destination first for a current comparison. The delivery commands check after waiting for the repository cooldown. A file added and removed across outgoing commits is still checked. Suspected credential values are omitted from denial messages.

Shimmed commands: `git`, `gh`, `grep`, `egrep`, `fgrep`, `find`, `sed`, `awk`, `npm`, `npx`, `yarn`, `pnpm`, `node`, `ts-node`, `python`, `python3`, `rm`.

The shim provides shell-command enforcement for clients whose native hook coverage is incomplete. It cannot intercept editor tools or replace session, prompt, and stop events. Check the running Cursor host's event support separately.

For direct, noninteractive Codex commands, Bash and Zsh check both resource minimums when they source the shim. The check sees the whole command before the first step. Wrapped package managers, runtimes and Git check again before each invocation. A shell that never sources the shim has no shell-level check.

On macOS and Linux, Swiz checks the system battery before recognized builds, lint commands and typechecks. Below **10%**, it blocks those commands and lets the agent stop even with unfinished work. Connect power and resume at 10% or higher. If the battery level is unavailable, normal command and Stop rules apply. Low disk space or memory alone never relaxes Stop.

Each guarded launch needs at least **5 GiB free on every detected target filesystem** and **2 GiB of available RAM**. Exactly meeting both minimums passes. Swiz checks dev servers, builds, linking, typechecks, lint, tests and other commands that can start work. This repository's Git hooks apply the same checks before staged fixes, lint, typecheck and pre-push tests. The existing `pretooluse-low-disk-space.ts` setting controls both checks on agent launches.

On macOS, if free pages alone fall short, Swiz estimates available RAM from free and file-backed pages using the page size in `vm_stat`. Linux uses `MemAvailable` from `/proc/meminfo` and caps it by process headroom when the runtime reports a lower memory limit. Other platforms use free physical RAM. The 24 GiB per-process warnings are independent of this check.

On macOS, a low disk denial also starts cleanup, so unattended agents can recover. If the home volume is short, Swiz runs `mo clean` in the background and tells the agent to wait and retry. The command stays blocked until 5 GiB is free. All agents share one clean, and a new one starts no sooner than 30 minutes after the last. Swiz runs only a Homebrew install of [Mole](https://mole.fit) whose source still supports the settings that keep Trash, simulator devices and Claude VM bundles. State and output are in `~/.swiz/disk-relief.json` and `~/.swiz/disk-relief.log`. Disabling `pretooluse-low-disk-space.ts` disables cleanup too. A low RAM denial never starts it, and neither do this repository's Git hooks.

Swiz retries a failed RAM measurement once. Each macOS `vm_stat` attempt has a 500 ms timeout. A measured shortage, a failed disk check, or two failed memory samples block the launch. Cancellation stops the probe without another attempt.

If a reading is low or unavailable, inspect with `df -h`, `du -sh PATH`, `vm_stat` (macOS), `free -h` (Linux) or `ps -axo pid,rss,comm`. Recognized cache cleanup remains available. Run recovery commands separately from the blocked work. Swiz checks the next launch immediately.

When incoming capture is enabled, `/tmp/swiz-incoming/diskSpace.jsonl` records the outcome, request IDs, byte minimums, and final `reasons` such as `disk-low` or `memory-timeout`. Each `disk` entry describes a checked directory in order, and `memory` contains the attempts in order. A timeout followed by a successful reading can pass. An `exempt` recovery command has two empty arrays. These records omit command text, paths, environment values and probe output.

Match native `preToolUse`, `preSkillShellCommand` and `permissionRequest` records to dispatch IDs. The `codexShell` and `codexShellStep` labels identify the initial shell launch and a wrapped step. A later inline denial is labelled `resourceHook`. Git checks retain the historical `lefthook` log label for compatibility.

### `swiz continue`

Generate an AI next-step suggestion from the most recent project session, then continue in Claude. Session discovery covers Claude, Gemini, Antigravity, and Codex IDs for `--session` selection.

```bash
swiz continue             # generate suggestion and resume most recent session
swiz continue --print     # dry run — print the suggestion without resuming
swiz continue --session <id>  # select a specific session (Claude/Gemini/Antigravity/Codex) by ID prefix
```

AI generation can be pinned with `--provider gemini|claude|openrouter`. Otherwise swiz tries available providers in order: OpenRouter, Claude Code, then Gemini. If none is configured, `continue` falls back to the available agent CLI and exits cleanly when no backend exists.

Notes:

- Antigravity conversations are stored as protobuf (`.pb`). `swiz continue --session` can resolve these IDs, but currently prints a clear unsupported-format diagnostic instead of attempting to decode protobuf conversation content.
- Codex sessions are readable for suggestion generation but are not resumable by Claude session ID, so `swiz continue --session <codex-id>` automatically falls back to `claude --continue`.

**The autonomous loop**: `stop-auto-continue` blocks the agent from stopping, injecting an AI-generated next step suggestion → user runs `swiz continue` → session resumes with that suggestion as the opening prompt → agent works → loop repeats. The agent keeps going until the work is actually done.

### `swiz tasks [subcommand]`

Session-scoped task management with audit logging.

```bash
swiz tasks                                  # list tasks for current project
swiz tasks --all-projects                   # list across all projects
swiz tasks create "subject" "description"   # create a task
swiz tasks complete <id> --evidence "text"  # complete with evidence (required, auto-verifies subject)
swiz tasks status <id> in_progress          # update status
swiz tasks complete-all                     # bulk-complete remaining
```

**Auto-verify**: When completing a task, the subject is automatically verified against the task's actual subject to prevent accidental completion of the wrong task. You can override this with `--verify <custom-text>` if needed.

Blocked or deferred unfinished tasks may move from `in_progress` back to `pending`. Record the blocker and next action when parking work. Resuming preserves accumulated active time and excludes the time spent pending; parking does not mark work complete or cancel it.

### `swiz dispatch`

Fan out a hook event to all matching scripts in the manifest. This is the command that agent configs invoke — it reads a JSON payload from stdin and calls every hook registered for the event.

```bash
swiz dispatch <event>                       # dispatch an event, reading payload from stdin
swiz dispatch <event> --agent claude        # skip env-based agent detection (fast path)
swiz dispatch <event> --replay <file>       # replay a captured payload for debugging
swiz dispatch <event> --replay <file> --json  # replay with machine-readable trace output
```

| Flag              | Description                                                     |
|-------------------|-----------------------------------------------------------------|
| `--agent <id>`    | Agent id already known by the caller (`claude` \| `cursor` \| `gemini` \| `codex`). Injects `payload._agent` so daemon hooks resolve the agent without scanning `_env`. |
| `--replay <file>` | Replay a captured payload file instead of reading stdin         |
| `--json`          | Output trace in machine-readable JSON format (replay mode only) |

### `swiz transcript`

Display Agent-User chat history for the current project. Supports Claude JSONL, Gemini session JSON, and Codex session JSONL event formats, and surfaces Antigravity protobuf sessions with explicit unsupported-format diagnostics when selected.

```bash
swiz transcript                             # detected agent provider, or all providers if no context
swiz transcript --list                      # list all sessions for the project
swiz transcript --all --list                # force listing sessions from all providers
swiz transcript --session <id>              # show a specific session (prefix match)
swiz transcript --tail 10                   # show last 10 turns
swiz transcript --auto-reply                # generate an AI-suggested follow-up
swiz transcript --include-debug             # interleave debug log events inline with turns
swiz transcript --session <id> --include-debug --tail 20  # last 20 turns + debug events
```

| Flag | Description |
|------|-------------|
| `--session, -s <id>` | Show a specific session (prefix match) |
| `--dir, -d <path>` | Target project directory (default: cwd) |
| `--list, -l` | List available sessions without displaying content |
| `--head, -H <n>` | Show only the first N conversation turns |
| `--tail, -T <n>` | Show only the last N conversation turns |
| `--auto-reply` | Generate an AI-suggested follow-up message |
| `--include-debug` | Read `~/.claude/debug/<sessionId>.txt` and interleave debug events inline with turns, ordered by ISO timestamp. Each line renders as a dimmed `│ HH:MM` entry between the turns it falls between. `--head`/`--tail` apply to debug events too. |
| `--all` | Show sessions from all providers (default when no agent context is detected) |
| `--claude` | Show Claude sessions only |
| `--cursor` | Show Cursor sessions only (currently unsupported) |
| `--gemini` | Show Gemini and Antigravity sessions only |
| `--codex` | Show Codex sessions only |

Session discovery paths:

- Claude: `~/.claude/projects/<project-key>/*.jsonl`
- Gemini: `~/.gemini/tmp/*/chats/session-*.json` (mapped via `.project_root`)
- Antigravity: `~/.gemini/antigravity/conversations/*.pb` (mapped via `~/.gemini/antigravity/brain/<id>/...`)
- Codex: `~/.codex/sessions/<year>/<month>/<day>/*.jsonl` (mapped via `session_meta.payload.cwd`)

Provider precedence is deterministic when timestamps tie: Claude → Gemini → Antigravity → Codex.

### `swiz doctor clean`

Remove old Claude Code and Antigravity session data, plus Gemini backup artifacts from `~/.gemini/`. Keeps disk usage under control for long-running projects. (Formerly `swiz cleanup`; merged into `swiz doctor` — `--clean` is an alias.)

```bash
swiz doctor clean                           # remove sessions older than 30 days (+ Gemini backups)
swiz doctor clean --older-than 7d           # remove sessions older than 7 days (+ Gemini backups)
swiz doctor clean --task-older-than 30d     # also remove old task files (any status)
swiz doctor clean --dry-run                 # preview what would be removed
swiz doctor clean --project myrepo          # limit Claude cleanup to a specific project
```

**Claude cleanup scope:** `~/.claude/projects/` and `~/.claude/tasks/`

**Antigravity cleanup scope:** `~/.gemini/antigravity-cli/{brain,conversations}/` and the legacy `~/.gemini/antigravity/{brain,conversations}/`. A session's brain directory and every conversation artifact sharing its id are aged and removed together, using the newest nested file's mtime so active sessions are retained. Skipped when `--project` is set, since Antigravity sessions are not keyed by project path.

**Gemini backup scope:** `~/.gemini/settings.json.bak` and `~/.gemini/tmp/**/*.bak` (automatically cleaned without additional flags)

| Flag                       | Description                                                                                                                                        |
|----------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------|
| `--older-than <time>`      | Remove Claude and Antigravity sessions older than this time: days (`30`, `7d`) or hours (`48h`). Default: 30 (Gemini backups removed regardless of age) |
| `--task-older-than <time>` | Also remove task files older than this time (days/hours), regardless of status. Disabled by default.                                               |
| `--dry-run`                | Show what would be removed without deleting                                                                                                        |
| `--project <name>`         | Limit Claude cleanup to a specific project directory name (skips Antigravity)                                                                      |

### `swiz gh`

Swiz allows up to 100 GitHub calls in any rolling 60 seconds per user. Native HTTP requests and `gh` subprocesses share this allowance across repositories, the daemon, hooks, CLI, and shell shim. Each identity request, page, redirect, and CLI fallback uses a slot. When the allowance runs out, foreground GitHub commands exit silently with status 75. Capacity returns as earlier calls reach 60 seconds old. When Git asks Swiz for a login, reading the saved `gh` credential still works with no allowance left, because that read stays on your machine. It uses a slot only when one is free.

Swiz also pauses GitHub calls for 60 seconds after HTTP 429, HTTP 410, or an explicit GitHub quota error. Two HTTP 5xx responses, request timeouts, or GitHub connection failures within one minute trigger the same pause. Swiz honors a longer `Retry-After` or exhausted-quota reset reported by GitHub. Local operations continue, queued issue changes keep their place, and the next eligible GitHub operation runs automatically once the pause expires.

GitHub-dependent hooks fail open on API incidents, including the first timeout, connection failure or HTTP 5xx response, and during shared cooldowns. Unavailable identity dispatch also produces an advisory. Deferred lookups cannot become missing-data denials. Confirmed account mismatches, authentication denials and local signing failures still block. Foreground API commands retain their actual failure status; Swiz never reports a failed remote write as successful.

To sign commits offline, run `swiz gh --enable-offline-signing` once per repository and committer, then use `git commit -S -m "…"`. Enrollment checks the local OpenPGP fingerprint and committer email and registers an additional repository-local Git pre-push hook. This requires Git with support for config-based hooks. Swiz verifies the created commit locally. At push time, Git supplies the outgoing ref updates. The hook checks newly published commits from enrolled email addresses against the live GitHub account and uploaded keys. During API incidents it verifies those signatures against the configured local key and committer email, and reports GitHub verification as deferred. Invalid or missing signatures still block publication.

For single-remote Git operations, Swiz checks the effective URL for that operation. An approved SSH destination uses Git’s own authentication, with the same policy for every repository owner and organisation. The skills launcher accepts `github-delivery.sh git --offline fetch origin` and `github-delivery.sh git --offline push <remote> <refspec>` for SSH. HTTPS destinations retain their account-scoped credential checks. PR status, CI status and uploaded-key verification require the GitHub API and remain unverified during incidents.

For `git fetch origin` over HTTPS, Swiz checks read access to the exact repository. A GitHub noreply address identifies a signer and does not select the fetch account. To select a saved login for this URL, run `git config --local 'credential.https://github.com/OWNER/REPO.git.username' LOGIN` with the checkout’s actual URL and account. If the API times out while checking that named credential, Git can authenticate the fetch with the same credential.

The native fetch uses Swiz’s configured Git credential helper. The delivery launcher also checks the credential its configured helper supplies. Both require agreement on the destination and login. A wrong or missing credential, an authentication denial, and a shared cooldown by itself cannot authorize a fetch. The remote-tracking ref advances only when Git successfully reads the remote.

If the launcher returns exit 75 after Swiz has explicitly allowed that named fetch on a timeout, retry `git fetch origin` directly from the same checkout. The timeout decision lasts 60 seconds and applies to that origin, committer, login and unchanged credential. For an unrelated cooldown, wait for the reported retry time.

Optional PR, issue and CI lookups pause during a shared cooldown or after an explicit offline delivery command in the current session. A later online GitHub command resumes session lookups once the cooldown expires. The stop checklist still reports local Git work, identifies deferred hosted checks, and records a pass only after it can evaluate them.

If a GitHub API request times out during an identity check, Swiz reports that verification is unavailable. Parallel probes for saved accounts count as one timed-out check. A second timeout or another transient GitHub failure within 60 seconds opens the shared cooldown. Local credential timeouts and caller cancellations leave the cooldown unchanged.

`swiz gh` checks the target repository and required permission for each authenticated account. An explicit `--account LOGIN` or URL-scoped credential username must have access. Conflicting choices stop the command. Without an explicit choice, Swiz prefers a verified personal owner. If several other accounts qualify, choose one explicitly. A private repository can return 404 for one account and still be accessible to another. A network failure leaves verification incomplete.

`swiz gh api` sends REST and GraphQL requests directly. It supports HTTP methods, headers, flat typed and string fields, JSON input, REST pagination, and simple dot-path `--jq` filters. Common `--json` fields on `repo view`, `pr view/list`, and `issue view/list` also use HTTPS. Other commands and options, including extensions, interactive output, templates, complex jq filters, and GraphQL pagination, use the installed `gh` with the verified account. Swiz chooses the transport before executing the command. An HTTP failure never replays a write through the CLI.

```bash
swiz gh --identity                  # repository login and separate Git committer email
swiz gh --account LOGIN pr list     # require this account for one command
swiz gh api 'repos/{owner}/{repo}' --jq .full_name
swiz gh pr list --state open --json number,title,url
swiz gh --check-signing            # configure/check an existing OpenPGP signing key
swiz gh --verify-signature <SHA>    # verify an exact created commit
```

Commit signing uses the effective Git email, with verification through the account’s email list, GitHub noreply identity or uploaded signing keys. The account signing a commit can differ from the account with repository access. Plain `gh` must already use the selected login and have the required access. Use `swiz gh` to scope the credential to a single command. Swiz never switches the global account.

The pretool hook installs a repository-local HTTPS Git credential helper and enables `useHttpPath` for the host. This lets Git specify the actual repository even when a fork and its upstream share a host. Git config writes are backed up beside the owning config as `config.swiz-identity.bak` (or `config.worktree.swiz-identity.bak`). Managed Git hooks are preserved. Signing configuration uses worktree scope when already enabled, otherwise repository scope. An existing signing key is preserved; an unset key is configured only when exactly one current uploaded local signing key matches the email. No private key is generated or uploaded.

Before committing, a local random signing probe is verified in an isolated keyring containing the selected account's uploaded public keys. Afterward, the exact SHA from the tool output is checked cryptographically with the landed committer email; when available, its fingerprint must match the preflight receipt. Missing SHA output remains explicitly unverified and requires `--verify-signature`. SSH/S/MIME formats are preserved and require their own verification workflow. API timeouts defer hosted checks within the hook budget; local credential or signing failures retain their original outcome. The standalone checks allow more time for recovery.

### `swiz issue`

Interact with GitHub issues with guards against accidentally operating on already-closed issues.

```bash
swiz issue close 42                         # close an issue (skips if already closed)
swiz issue comment 42 --body "text"        # comment on an issue (skips if closed)
swiz issue resolve 42 --body "text"        # comment + close in one idempotent call
swiz issue sync                             # sync local issue store from upstream
swiz issue cache-bust                       # clear local issue store cache for repo
swiz issue list                             # list open issues and pull requests
```

| Flag                | Description                                   |
|---------------------|-----------------------------------------------|
| `close <number>`    | Close an issue (skips if already closed)      |
| `comment <number>`  | Comment on an issue (skips if already closed) |
| `resolve <number>`  | Comment and close in one idempotent operation |
| `sync [<repo>]`      | Manually sync local store from upstream GitHub |
| `cache-bust`         | Clear cached issue/PR/CI data for repo        |
| `list [<repo>]`      | List open issues and pull requests from store |
| `--body, -b <text>` | Comment body (for `comment` and `resolve`)    |

### `swiz worktree`

Run these commands from the primary checkout or a linked worktree. Both `git worktree list` and `swiz worktree list` work with creation disabled.

```bash
swiz worktree list
swiz worktree mainline "../linked checkout"           # preview only
swiz worktree mainline "../linked checkout" --apply   # integrate into the primary checkout
```

`swiz worktree` and `swiz worktree list` show two checks for each linked checkout. A worktree can be fully mainlined and still have local files to preserve.

```text
primary  /code/app  main  19fc5924eb42
linked  /code/search  search  182fa20c59a1
  mainline  ready (merge commit)  2 ahead, 1 behind main
  remove    blocked — The linked checkout has unmerged commits.
linked  /code/docs  detached  e278204fc24b
  mainline  already mainlined into main
  remove    ready from the primary checkout
```

The list distinguishes a fast-forward from a merge commit and gives the reason for each blocked action, such as a merge conflict or a missing copy of an ignored file. It leaves the checkouts untouched. Each `--apply` command checks again before making changes.

Use `.` as the source from the linked checkout's root. The source can be on a branch or at a detached commit. The preview shows the source, destination, ahead and behind counts, recent commits, and a command to review the full range.

Swiz fast-forwards when possible. If both checkouts have new commits, the preview checks for conflicts and `--apply` creates a merge commit that preserves both histories. If Git detects conflicts, Swiz shows how to inspect them and leaves both checkouts untouched. If the primary checkout already contains the source commit, there is nothing to apply.

`swiz worktree mainline <path> --apply` rechecks the current commits and requires two clean checkouts, the primary checkout on the default branch, and a project policy that allows direct integration. Preserve local edits and finish pending Git operations first. Mainlining leaves the linked checkout and branch intact and never pushes.

#### Recover a detached HEAD

Run `git status --short --branch`, `git branch -a --contains HEAD`, and `git tag --points-at HEAD` in the affected checkout. These inspections and the worktree previews are available before task setup. During a rebase or bisect, finish that operation in place.

A tag protects a commit. Save staged, unstaged and untracked edits separately and leave other sessions' files alone. The tool hooks suggest a local rescue tag for an unprotected commit and leave the decision to you.

- **Primary checkout in trunk mode** — Once the work is preserved, switch to the existing default branch if it is free. Review and integrate the saved commits there.
- **Linked checkout in trunk mode** — Preview `swiz worktree mainline .` from the linked root. After integration, use `/push` from the primary checkout if the project has a remote. The linked checkout can stay detached once Swiz verifies clean checkouts, the commit history, and delivery against the default branch's remote-tracking ref when applicable.
- **Review required** — Confirm the target and base, attach the work to a feature branch, then open or update its PR.

#### Remove a merged worktree

From the primary checkout, preview cleanup and then apply it explicitly.

```bash
swiz worktree remove "../linked checkout"
swiz worktree remove "../linked checkout" --apply
```

Swiz checks that the linked commit is reachable from the primary checkout's current default branch. This works for both attached and detached checkouts, even after the primary branch has advanced. Matching file contents alone do not prove that the commits were merged. If the worktree's HEAD reflog contains an earlier commit unreachable from any ref, Swiz shows its ID so you can preserve it on a branch or tag before retrying.

Swiz checks ignored local files such as `.env` against the same relative path in the primary checkout. A missing file, different bytes or a symlink blocks removal. Swiz names the file without printing its contents. Preserve the file or reconcile the two copies before retrying. Swiz never copies or overwrites them.

Ignored dependencies and common build outputs such as `node_modules/`, `dist/`, `build/` and `*.generated` can be removed without a matching copy. Swiz still checks `.env` and `.env.*` inside those directories. **Removing the checkout deletes its ignored files too.** To review them first, run `git -C "../linked checkout" ls-files --others --ignored --exclude-standard`.

Staged changes, unstaged changes and untracked files outside Git's ignore rules still block removal. Swiz also stops for nested worktrees, locks, unfinished Git operations or index flags that can hide edits.

You can preview with `swiz worktree remove .` in the linked checkout. Run `--apply` from outside it. Swiz rechecks the worktree and runs `git worktree remove` without `--force`. It keeps the branch and leaves edits in the primary checkout alone.

The PreToolUse hook and shell shim check direct `git worktree remove <path>` commands even when worktree creation is enabled. Use a literal path and omit `-f` or `--force`. Run removal separately from commands that could change the checkout. If Swiz cannot verify the target in time, it blocks the command. Use `swiz worktree remove <path>` to preview cleanup.

### `swiz stash`

Retire one stash that `/prune-branches` has already inspected and classified as disposable. Raw mutating `git stash` commands remain blocked because they can rewrite the shared checkout or delete recovery state without preserving the evidence that justified the action.

```bash
swiz stash retire <full-oid>
```

The command resolves the current stash selector from the immutable full OID, verifies that selector immediately before mutation, drops exactly one entry, and confirms the OID is absent afterward. It refuses abbreviated, missing, or ambiguous OIDs.

### `swiz sentiment`

Score text for approval/rejection sentiment using heuristic regex clusters. Useful for parsing hook feedback, user confirmations, or any text where positive/negative intent matters.

```bash
swiz sentiment "looks good to me"          # score text from arg
echo "LGTM" | swiz sentiment               # score text from stdin
swiz sentiment --json "ship it"            # output result as JSON
swiz sentiment --score-only "no thanks"    # print only the numeric score
```

| Flag           | Description                  |
|----------------|------------------------------|
| `--json`       | Output result as JSON        |
| `--score-only` | Print only the numeric score |

### `swiz session`

Show or list session identifiers for the current project across supported providers.

```bash
swiz session                                # print the current session ID
swiz session --list                        # list all sessions with timestamps
swiz session --dir /path/to/project        # target a specific project directory
```

| Flag               | Description                                       |
|--------------------|---------------------------------------------------|
| `--list, -l`       | List all sessions for the project with timestamps |
| `--dir, -d <path>` | Target project directory (default: cwd)           |

Session ordering is newest-first by modification time. If timestamps tie, the same deterministic provider precedence is used: Claude → Gemini → Antigravity → Codex.

### `swiz ci-wait`

Poll GitHub Actions run status for a specific commit until the run completes. More reliable than `gh run watch` for scripted workflows because it ties polling to an exact commit SHA rather than the latest run.

```bash
swiz ci-wait <commit-sha>                  # poll until CI completes (5 min timeout)
swiz ci-wait <commit-sha> --timeout 600   # custom timeout in seconds
```

| Flag                      | Description                       |
|---------------------------|-----------------------------------|
| `--timeout, -t <seconds>` | Timeout in seconds (default: 300) |

Exit code is `0` on CI success, `1` on failure or timeout.

### `swiz mergetool`

AI-powered Git merge conflict resolver. Resolves conflicts in a file using an AI agent and writes the result to the merged output path. Designed to be used as a `git mergetool` backend.

```bash
# One-time git config setup:
git config merge.tool swiz
git config mergetool.swiz.cmd 'swiz mergetool "$BASE" "$LOCAL" "$REMOTE" "$MERGED"'
git config mergetool.swiz.trustExitCode true

# Then use normally:
git mergetool
```

### `swiz push-wait`

Wait for the push cooldown to expire, then push. The cooldown (configured in `swiz settings`) prevents rapid successive pushes that could race with CI. Use this instead of manual `sleep` + `git push` sequences.

```bash
swiz push-wait                              # wait for cooldown, then push to origin main
swiz push-wait origin feat/my-branch       # specify remote and branch
swiz push-wait --timeout 180               # custom max wait in seconds
```

| Flag | Description |
|------|-------------|
| `--timeout, -t <seconds>` | Max wait for cooldown to expire (default: 120) |

### `swiz push-ci`

Push to the remote and wait for CI to pass — combines `push-wait` and `ci-wait` in one step.

```bash
swiz push-ci                                # push to origin, then wait for CI
swiz push-ci origin main --ci-timeout 300   # explicit remote/branch + CI timeout
```

### `swiz daemon`

Run the optional background service (default port 7943) that makes hook dispatch fast and powers cross-session features. Hooks work without it — they fall back to direct computation — but the daemon makes them faster and enables session monitoring. It:

- **Caches dispatch infrastructure** — manifest, project settings, git state, transcript indexes, hook eligibility — so hooks skip cold-start work.
- **Monitors transcripts** across active sessions and fires `Notification` hooks (e.g. TTS) when new assistant messages appear.
- **Fetches Git branches** every two minutes for active repositories, including dirty checkouts. It uses the current branch’s remote, falling back to `origin` or the only configured remote. Background fetches leave `FETCH_HEAD` alone.
- **Tracks GitHub state** via a shared `IssueStore` (`~/.swiz/issues.db`), refreshed on `git push`/`gh` mutations, so PR/issue/CI lookups in hooks hit a warm cache instead of the API.
- **Watches CI runs** and notifies on completion; serves `/metrics` and a web dashboard for live session and project status.

```bash
swiz daemon                                 # run in the foreground on port 7943
swiz daemon --port 8080                     # custom port
swiz daemon --restart                       # stop any daemon on the port, then start fresh
swiz daemon --install                       # install as a macOS LaunchAgent (auto-start)
swiz daemon --uninstall                     # remove the LaunchAgent
swiz daemon status                          # show metrics and status
```

#### Automatic fast-forwards

The daemon only fetches by default. To let it update the current branch, turn on **Auto-pull** under **Git & Push** in the project's settings or run the following commands from the checkout root.

```bash
swiz settings enable auto-pull --project    # opt in for this checkout
swiz settings show --project                # check the setting
swiz settings disable auto-pull --project   # return to fetch only
```

Only a local, untracked `.swiz/config.json` can opt in. If saving settings adds ignore rules to `.gitignore`, review that change first. The daemon waits for a clean index and working tree, including untracked files. It skips detached HEADs, missing upstreams, diverged branches and Git operations already in progress. After a successful fetch it runs a fast-forward-only merge to the exact upstream commit it just fetched. It never stashes, rebases, creates a merge commit or switches branches.

| Flag | Description |
|------|-------------|
| `--port <port>` | Port to listen on (default: 7943) |
| `--restart` | Stop any daemon on the port, then start fresh |
| `--install` | Install as a macOS LaunchAgent (`com.swiz.daemon`) |
| `--uninstall` | Uninstall the LaunchAgent |
| `status` | Show daemon metrics and status |

### `swiz state`

Show or set the persistent project state (`planning` / `developing` / `reviewing` / `addressing-feedback`). Review/planning states can switch Claude Code to the Opus model via `.claude/settings.local.json`.

```bash
swiz state                                  # show current state
swiz state list                            # list available states
swiz state set reviewing                   # set the project state
```

### `swiz status-line`

Output a rich ANSI status bar for Claude Code's `statusLine` hook — branch, task, and session context. Reads the hook JSON from stdin and is wired automatically by `swiz install`.

```bash
swiz status-line                            # reads JSON from stdin
```

### `swiz model`

Show or set the Claude Code default model in `settings.json`.

```bash
swiz model                                  # show current default model
swiz model opus                            # set the default model (user settings)
swiz model --project sonnet                # set a per-project default
```

### `swiz plugins`

Manage Claude plugins in `~/.claude/plugins`.

```bash
swiz plugins list                           # list installed plugins
swiz plugins info <name>                    # show plugin details
swiz plugins uninstall <name>               # remove a plugin
```

### `swiz manage`

Manage shared swiz resources across agents — currently MCP server configuration.

```bash
swiz manage mcp list
swiz manage mcp validate --codex
swiz manage mcp sync --codex --cursor --dry-run
```

See [MCP configuration management](docs/mcp-management.md) for supported
scopes, editing commands, and portability rules.

### `swiz mcp`

Run swiz itself as a Model Context Protocol (MCP) stdio server, exposing task tools and a `reply` channel to other agents.

```bash
swiz mcp                                     # start the MCP stdio server
```

### `swiz idea`

Use the configured AI backend to propose a creative next idea for the current project. Override automatic provider selection with `--provider gemini|claude|openrouter`.

```bash
swiz idea                                    # suggest a next idea for the cwd project
```

### `swiz reflect`

Use the configured AI backend to reflect on mistakes in a session transcript — the engine behind the `/reflect-on-session-mistakes` workflow. Override automatic provider selection with `--provider gemini|claude|openrouter`.

```bash
swiz reflect                                 # reflect on the latest session
swiz reflect --count 5                      # request a specific number of lessons
```

### `swiz usage`

Summarize Claude usage data from `~/.claude.json`.

```bash
swiz usage                                   # show usage summary
swiz usage --top 10 --json                  # top N entries as JSON
```

### `swiz cross-repo-issue`

File a GitHub issue in another repository for a blocked file in a sandboxed dependency path — used by hooks when a fix belongs to a different repo.

```bash
swiz cross-repo-issue --file <abs-path> --title "..." --criteria "..."
```

### `swiz emergency-bypass`

Activate a time-limited PreToolUse hook bypass for deadlock recovery (max 300s).

```bash
swiz emergency-bypass                        # activate the default 120s bypass
swiz emergency-bypass --duration 300        # custom duration (max 300)
swiz emergency-bypass --status              # show remaining bypass time
```

### `swiz doctor`

Check environment health and prerequisites. Reports the status of each detected agent (Claude Code, Cursor, Gemini CLI, Codex), whether its hook configuration is up to date, and whether duplicate skill names exist across skill directories.

```bash
swiz doctor                                 # show health report
swiz doctor --fix                          # auto-fix stale configs + move lower-priority duplicate skills aside
swiz doctor --codex-hooks                  # check Codex hook sources and the OpenAI plugin timeout
swiz doctor --codex-hooks --fix            # repair these warnings and recheck
swiz doctor --aggressive                   # replace every existing agent hook entry with swiz hooks
```

| Flag | Description |
|------|-------------|
| `--fix` | Auto-fix stale agent configs by running `swiz install`, fix invalid skill entries, and report skill conflicts |
| `--codex-hooks` | Check hook sources in `$CODEX_HOME` (default `~/.codex`) and the current directory's `.codex` folder, plus the OpenAI plugin in the user cache |
| `--aggressive` | Back up agent config files, remove all existing hook entries, and install only swiz hooks |

If Codex warns that it is loading hooks from both `hooks.json` and `config.toml`, run `swiz doctor --codex-hooks --fix`. For each affected directory, Swiz backs up both files as `.bak`, moves distinct hook groups into `hooks.json`, and keeps trust records in `config.toml`. Repeating the repair after an installer adds the same groups again leaves a single copy. Reload Codex and review moved hooks in `/hooks`. To preview one directory first, run `swiz manage hooks repair --codex --dry-run` and add `--project` for the current directory.

If Codex warns that it is clamping a `SessionEnd` timeout in `codex@openai-codex`, run `swiz doctor --codex-hooks` to check the cached file. Both `swiz doctor --codex-hooks --fix` and `swiz doctor --fix` save `hooks.json.bak` beside the plugin's `hooks.json` and lower only `SessionEnd` command timeouts above 3 seconds. **Reload Codex and review all of this plugin's hooks in `/hooks`.** Codex marks them as modified when the plugin contents change and skips them until you approve them. Swiz leaves your trust records alone. A plugin update can restore the warning.

Skill conflict warnings include every skill file path, the currently active (winning) path, and the deterministic precedence order used to choose it. `swiz doctor --fix` never removes a shared `.agents` copy automatically; conflicts involving shared roots are routed to manual resolution so user and repository data cannot be discarded ambiguously.

### `swiz help`

Display usage information for all registered commands. Automatically available — no explicit registration required.

```bash
swiz help                                   # list all commands
swiz help <command>                        # show usage for a specific command
```

## Development

Swiz runs on Bun and does not use Node.js package-manager commands for development.

```bash
bun install --registry=https://registry.npmjs.org/
bun run typecheck
bun run lint
bun test --parallel=4 --timeout=5000
```

Keep command metadata in the command module so `swiz help <command>` stays authoritative. Hook changes must keep `src/manifest.ts`, dispatch routes, agent event maps, and the Bundled Hooks tables in sync; `bun test src/readme-hook-counts.test.ts` verifies the README counts and filenames. Use Conventional Commits, include focused tests, and open a pull request with the behavior change and verification evidence.

## Architecture

```
swiz/
├── index.ts                  # CLI entry point
├── src/
│   ├── cli.ts                # Command registration and dispatch
│   ├── types.ts              # Command interface
│   ├── manifest.ts           # Canonical hook manifest (events, matchers, scripts)
│   ├── agents.ts             # Agent definitions, tool/event translation
│   ├── agent.ts              # AI backend detection and prompting (agent/claude/gemini)
│   └── commands/
│       ├── install.ts        # Deploy hooks with per-agent config generation
│       ├── uninstall.ts      # Remove swiz hooks, preserve others
│       ├── status.ts         # Installation state overview
│       ├── hooks.ts          # Inspect hook configs across agents
│       ├── skill.ts          # Read and expand skill definitions
│       ├── tasks.ts          # Session-scoped task management
│       ├── stash.ts          # OID-bound stash retirement
│       ├── shim.ts           # Shell shim install/uninstall/status
│       ├── transcript.ts     # Display session chat history with head/tail/auto-reply
│       ├── continue.ts       # Resume session with AI-generated next step
│       └── help.ts           # Usage information
└── hooks/
    ├── hook-utils.ts         # Shared utilities: tool equivalence, canonical output, git/gh, skill checking
    ├── shim.sh               # Shell wrapper functions (sourced from profile)
    ├── task-subject-validation.ts  # Shared validation logic
    └── *.ts                  # hook scripts, all TypeScript (see Bundled Hooks above for counts)
```

The canonical hook manifest lives in `src/manifest.ts`. Each hook group specifies an event, an optional tool matcher, and a list of scripts. At install time, `agents.ts` translates matchers (`Bash` → `Shell` for Cursor, `Bash` → `run_shell_command` for Gemini) and events (`Stop` → `stop` for Cursor, `Stop` → `AfterAgent` for Gemini, `Stop` → `Stop` for Codex user hooks), then generates the correct config structure per agent.

Hook scripts use the equivalence sets from `hook-utils.ts` (e.g. `isShellTool("run_shell_command")` returns `true`) so they work regardless of which agent's tool name is in the payload.

## Known Limitations

**Cursor hosts** — event availability varies by client and version. Swiz registers generic tool hooks, `postToolUseFailure`, and shell-specific alternatives, but configuration alone does not prove that a particular host emits every event. `swiz shim install` supplies shell-only fallback enforcement.

**Codex CLI** — hook settings use public event names such as `PreToolUse` and `PostToolUse`. Swiz maps eleven public events; `Interrupt`, `PreModelRequest`, and `PostModelRequest` remain reserved. Client hook enablement and trust still apply. See the [compatibility guide](docs/agent-hook-compatibility.md) for permission and timeout constraints.

**Claude skill shell commands** — injected commands need `PreSkillShellCommand` on Claude Code 2.1.332+. Older or unverified clients do not receive a new standalone registration. Plugin users must verify their running client's version; ordinary user settings cannot enforce the managed-only `requiredMinimumVersion` setting.

**Claude Code settings revert** — a running Claude Code process watches `~/.claude/settings.json` and may revert writes within ~1.5 seconds. Close all Claude Code sessions before running `swiz install`, or the changes won't persist.

## License

`swiz` is licensed under PolyForm Noncommercial 1.0.0. You may use, modify, and share it for noncommercial purposes under [LICENSE](LICENSE). Commercial use, resale, and commercial repurposing require separate permission from Matthew Herod.
