# Swiz CLI

---

description: Swiz CLI guidance — architecture, patterns, and conventions.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

Read [the hook guide](hooks/AGENTS.md) before hook, manifest, dispatch, schema or related utility work. Read [the source guide](src/AGENTS.md) before daemon, settings or CLI work. Paths are repository-relative. Each `CLAUDE.md` is a relative link to the adjacent `AGENTS.md`.

## Runtime

- Use Bun only. DO NOT use Node.js, npm, pnpm, vite, dotenv, or Node-specific tooling.
- Use `bun <file>`, `bun test`, `bun install`, `bun run index.ts`, `bun --hot index.ts`, `bun link`.
- Permitted public-registry installation: run `bun install --registry=https://registry.npmjs.org/` at repository root. Keep overrides command-scoped; never change persistent registry settings or bypass security-policy denials.
- `prepare` runs `sh scripts/git-hooks.sh prepare`. Inspect `git config --show-origin --get core.hooksPath` and run `git hook list <event>` for `pre-commit`, `commit-msg` and `pre-push`. With config hook support, [the installer](scripts/install-git-hooks.ts) registers project hooks alongside managed hooks. Older Git may use default-directory launchers only without a configured path. A skipped installation can exit zero.
- Preserve PushPatrol at `/Library/Application Support/OpenAI/Tools/PushPatrol/git-hooks`. Never run the retired `lefthook install` or use `--reset-hooks-path` or `--force` to clear `core.hooksPath is set globally`. Only with explicit approval for a confirmed stale, unmanaged global path, run `git config --unset-all --global core.hooksPath` and reinstall. This affects all repositories.
- For a killed executable, match the exact binary and alert. Check `santactl fileinfo --key Rule "<path>"` separately from signature and version. Exit 137 alone cannot identify a Santa denial. Never replace a blocked helper to bypass policy.
- After dependency repairs verify hook registration, `bun run typecheck`, `bun run lint` and affected tests.
- Prefer `swiz <command>`.
- Use `bun run index.ts <command>` for checkout execution without PATH `swiz` drift.
- Use `Bun.file()` and `Bun.write()` for file I/O. Recreate `Bun.file(path)` after atomic replacement to avoid `Unexpected EOF` from a stale handle.
- Use `node:fs/promises` only for directories (`readdir`, `mkdir`, `stat`).

## CLI architecture

- Entry: `index.ts`; register `src/cli.ts` commands through `Command` (`src/types.ts`); keep manual `process.argv` parsing.
- Use `@anthropic-ai/claude-agent-sdk` `query()` for Claude; don't spawn the `claude` CLI.
- Extract helpers into canonical modules (e.g. `agent-paths.ts`) to limit complexity.
- In `src/commands/manage.ts` use `translateServerForAgent()` during merge and sync. Antigravity uses `serverUrl` and `headers` for remote MCP servers. Cursor, Codex and Claude use `url`.
- Resolve project root with `dirname(Bun.main)`.
- DO NOT use `join(dirname(Bun.main), "..")`; it breaks `bun link` execution.

## Tasks

- Use native tasks or Swiz MCP. The only CLI exception is `swiz tasks adopt`. With `codex.tasksEnabled = false`, native task gates stand down when `detectCurrentAgentFromHookPayload()` returns `codex`. Never add `update_plan` to `TASK_TOOLS`, matchers or dispatch routes.
- After compaction, start with `TaskList` and reconcile with `git log --oneline -3`. For an earlier session block, complete only proven work with `TaskUpdate` evidence, then recreate remaining work with `TaskCreate` and set it `in_progress` before non-exempt shell calls.
- Before edits and non-exempt Bash (including `git add` and `git commit`), plan real tasks. Strict `pretooluse-require-tasks.ts` thresholds are ≥2 incomplete, ≥1 `in_progress`, ≥1 `pending`. Queue the next step while work remains. Keep an active task through shell work.
- One verb per task subject; `pretooluse-task-subject-validation.ts` rejects compound subjects. DON'T list multiple files/steps in one subject.
- **DO**: Create workflow tasks for multi-commit sessions: "Task Preflight", "Check Current Branch", "Determine Repository Type", "Branch Decision Rules". Mark complete as steps finish.
- Call task tools every 20 calls (staleness gate at 40). Use `TaskUpdate` after each file and at least every three edits. Update `subject` or `description` there. Park blocked work via `TaskUpdate status: pending` with the blocker and next action. Verify the returned state and elapsed time.
- Exempt Bash: `ls`, `rg`, `grep`; read-only `git` (`log`, `status`, `diff`, `show`, `branch`, `remote`, `rev-parse`); `git push/pull/fetch`; all `gh`; `swiz issue close/comment`.
- `find` is not exempt; use `rg` or Glob.
- DO NOT create task solely for `git push`, `gh`, or `swiz issue close/comment` (`SWIZ_ISSUE_RE`, `GH_CMD_RE`).
- Avoid speculative tasks for one-off read-only checks. Mark completed implementation only after checking the diff and committing. Use `TaskUpdate` with `taskId`, `status: completed` and evidence in `description` (`commit:`, `pr:`, `file:`, `test:` or `note:`). Keep delivery open until CI is verified.

### Task storage

- Use `createDefaultTaskStore()` in `src/task-roots.ts` via `getTaskRoots()` in `src/provider-adapters.ts`. Native tasks use the session ID. `src/commands/mcp.ts` uses `projectKeyFromCwd(cwd)`. Use `readTasksAcrossStores(sessionId, projectKeyFromCwd(cwd), tasksDir)` for counts and gates as in `hooks/stop-completion-auditor/context.ts`. Bare `readTasks` can miss the MCP queue.
- Keep `readSessionTasks()` in `src/tasks/task-recovery.ts` for session recovery. Merge caches with `mergeTaskStoresByRecency`. `TaskStateCache` watches the project-key directory directly.
- In hooks create tasks via `createTaskInProcess()` in `src/tasks/task-service.ts` or `createSessionTask()` in `src/utils/session-task-io.ts`.
- Stop hooks inject session tasks from `~/.claude/tasks/<session_id>/`; format `IN PROGRESS` before `COMPLETED`.
- **DO**: Use `mergeActionPlanIntoTasks(planSteps, sessionId, cwd)` in hooks that build action plans — auto-creates tasks before blocking. Call before `blockStop`/`denyPreToolUse` since those call `process.exit(0)`.

## Issues

- Audit open issue labels before stop. When a stop instruction lists actionable issues use `/work-on-issue <number>`, prioritizing `ready` over `backlog` and higher priority within each state. Check discussion, ownership, existing work, target and acceptance criteria before claiming. Start a concrete authorized step promptly and verify each criterion.
- Before labeling run `gh label list`. Use requested literal labels where available. After `gh issue create`, use `/refine-issue <number>` before `gh issue edit --add-label`. Omit `--label` on creation if the invocation gate requires refinement first. Check discussion, remaining scope, dependencies and testable criteria. Apply one supported type, priority and readiness state. Read back the result. Reconcile `gh issue create` immediately with `TaskUpdate` if task completion was interrupted.
- Use `--body-file /tmp/swiz-issue-N.md` for multiline bodies or `--body-file /tmp/issue-body.md` for literal task paths. Avoid `$(cat <<'EOF')` in `gh issue create --body` because the redirect guard blocks it.
- Use `Fixes #N` in the delivering commit. Check `gh api repos/:owner/:repo/issues/{number} --jq '.state'` after delivery. Never repeat a closure. For approved public evidence, identify the event (PR or push), commit, exact run ID, tested scope and results. Read the comment back.
- For an already delivered fix or proven duplicate, map each criterion to file and line evidence. When authorized, run one literal `gh issue close <N> --reason completed --comment "Delivered by <sha> ..."` alone. Include a verified 7–40 character hexadecimal SHA or GitHub commit, PR or issue URL. The guard checks citation syntax locally. Verify the actual evidence and final state yourself. Never chain shell commands or use dynamic arguments. The guard also blocks `swiz issue resolve <number> --body "<text>"`, `swiz issue close <number>` and API closures. Never infer `duplicate` or `wontfix` from similarity alone.

## Commit and push

See [the required skill registry](src/gate-required-skills.ts) and `hooks/pretooluse-skill-invocation-gate.ts`. Run `swiz settings show --project` before committing, pushing or integrating existing work. Follow the project policy section.

- With `trunk-mode` enabled and `strict-no-direct-main` disabled in `.swiz/config.json`, stay on `main` and push directly. PR activity, contributor counts and unknown collaboration cannot require a branch, PR or new worktree. Respect remote protection and explicit refusals.
- Only if trunk mode is disabled, prove solo before committing to the default branch. Check owner type, 24h contributors and open PR authors via `gh`, excluding self and `app/*` bots. Positive collaboration or unknown results require a feature branch. `OPEN_PRS_FROM_OTHERS>0` (e.g. #732) matters only on this path.
- Before integrating existing work, check ownership, clean status and fresh upstream refs. Preserve peer changes. Resolve conflicts and verify the rebased diff with `git range-diff`, signatures and tests before integration. Keep work until remote ancestry and parity are verified.
- Never use Agent `isolation: "worktree"` because it can corrupt `.git/config`. With creation disabled you may still list existing worktrees. `swiz worktree mainline <path>` and `swiz worktree remove <path>` preview changes. Before authorized `--apply`, verify ancestry, tracked and non-ignored untracked files, index flags, reflog reachability and nested worktrees. Removal also deletes ignored artifacts.
- Run each permission-sensitive command literally in its own tool call. For `.git/index.lock: Operation not permitted` verify the exact failure, preserve explicit paths, auth, options and hooks, and retry only as permitted. Helper or batch output cannot establish a denial. Never broaden operations, delete locks, change permissions or repush a landed update to repair local metadata.
- DO NOT add `Co-Authored-By` or AI attribution in commits/PR descriptions.
- DO NOT use destructive git: `revert`, `restore`, `stash`, `reset --hard`, `checkout -- <file>`; use `reflog`. Exception: `stash list`/`stash show` (read-only).

### Delivery sequence

1. Set the work `in_progress`. Inspect `git status --short --branch --untracked-files=all`, ownership and the effective Git hook entry points. Resolve repository access with `swiz gh --identity` separately from signing identity. Keep local email and key intact. Verify the intended GPG key, GitHub email and signing prerequisites.
2. Implement and review. Run `git diff -- <files>` before `git add`. Review new files and `git diff --cached`. Stage only intended paths, including new files under `src/dispatch/` when applicable. Run required checks outside hook coverage once. Let normal hooks run covered checks. Never use `--no-verify`.
3. Use `/commit` before `git commit`. Check tasks and use Conventional Commits `<type>(<scope>): <summary>` with a short imperative summary (aim under 50 characters). Types include `feat`, `fix`, `refactor`, `docs`, `style`, `test`, `chore`. For literal `~/.claude/tasks/**` examples flagged by `pretooluse-protect-sandbox`, keep message text in `/tmp/swiz-commit-msg-<issue>.txt` and use `git commit -F /tmp/swiz-commit-msg-<issue>.txt`.
4. Run `git status` after each commit. Verify the signature, subject and exact tree. Record the implementation evidence. Keep the `Push and verify CI` task active through CI.
5. Capture `SHA=$(git rev-parse HEAD)`. Review `git log origin/main..HEAD --oneline`. Check destination, refspec and every outgoing commit, including secrets or oversized blobs removed in later commits.
6. Before push check `git branch --show-current` and `gh pr list --state open --head $(git branch --show-current)`. Do not repeat branch, collaboration or PR checks after push.
7. Use `/push` before each push, then `swiz push-wait origin main` on trunk (`swiz push-wait origin <permitted-branch>` otherwise). Let Swiz handle cooldowns. No fixed sleeps, force push or `--force-with-lease`. Verify the remote branch against the captured SHA. For trunk, check `git ls-remote origin refs/heads/main`, a clean checkout and `git rev-list --left-right --count origin/main...HEAD` returning `0 0`.
8. Run `swiz ci-wait "$SHA" --timeout 300`. Exit 0 indicates success, 1 failure or timeout, 2 an error and 3 a skip (`ignoreCi`). Exit 75 can mean shared throttling (100 `gh` calls per rolling 60 seconds) or incident backoff. Respect the reported cooldown.
9. Select the **CI** workflow by SHA, event, branch and title using `gh run list --repo mherod/swiz --commit "$SHA" --limit 15 --json databaseId,name,headSha,event,headBranch,status,conclusion,displayTitle`. The first row can be a Dependabot `npm_and_yarn` or `Update #` run. Verify `gh run view <run-id> --json headSha,conclusion,status,jobs`, including after a timeout or skip. Never use `gh run view --commit <SHA>`. Confirm `completed`, `success` and every job, including expected PR-only skips.
10. Announce the verified outcome and reconcile tasks with evidence. Defer `TaskUpdate` and `TaskList` through steps 7–10 until the outcome is reported. Never stop at a local commit, push or `in_progress` run.

### Recovery and completion

- Await background tasks (`manage_task`) before committing or pushing to avoid `.git/index.lock` collisions. Await background pushes with `TaskOutput block:true` before CI. Cap each call at 120000ms (300000 fails).
- If SSH disconnects during tests, check remote parity first. A bare HTTPS URL can lose the tracking ref and scan unrelated history. For an authorized transport change, verify the same repository and account, inspect `git remote get-url --push --all origin` and preserve existing push URLs. Only with no explicit push URL may you temporarily add the verified HTTPS push URL to the named remote. Remove only that value afterwards and verify the original URLs. Never bypass a policy denial or skip scanning.
- `CI run … still running after 300s timeout` requires checking the run by ID. If still running, resume `swiz ci-wait "$SHA" --timeout 600`. Avoid manual polling loops. `gh run watch <run-id> --exit-status` alone cannot confirm jobs. On failure inspect `gh run view <run-id> --log-failed`, fix and reverify the new SHA. On cancellation compare the Test step duration with `timeout-minutes` in [CI](.github/workflows/ci.yml) and check for superseding runs.
- Follow each **Single action plan** from `stop-ship-checklist` in order. For “missing or unstructured workflow behavior”, “There are tasks that need your attention before we can finish the session” or `task #unkn-1`, verify the exact run and jobs, close only proven tasks, then finish remaining work. Report the actual conclusion in handoffs. Never substitute passive waiting language or a clean tree for CI evidence.
- Push-command parsing: token-parse to distinguish `git push --force` vs `git push -- --force`, including `-C <path>` global options.

## Test selection and verification

- [scripts/git-hooks.sh](scripts/git-hooks.sh) runs `lint-staged` without stashing, lint for staged JS/TS/JSON, typecheck for staged `.ts`, the memory gate, dispatch and daemon restart. Check `commit-msg` separately. Use `bun run typecheck`, `bun run lint` and affected tests when uncovered.
- Verify [scripts/get-test-scope.ts](scripts/get-test-scope.ts) with real Git diffs. Native `--pre-push` reads Git ref updates and returns one path per line, including an explicit tracked list for broad changes. CI returns space-separated targets or empty stdout for the full suite. Only `no-tests-affected` means skip. Never pass it as a filename.
- Assert dependency-only `package.json` or `bun.lock` changes select broad pre-push coverage and full CI. Test docs-only diffs with and without `REPO_INVARIANT_TEST` suites. Invariants run once alongside targets. CI ignores changes confined to `.claude/**` and `docs/**`. Root Markdown triggers CI. Use `github.event.before` on push and the PR base SHA on pull requests. `github.base_ref` is available only on `pull_request` and `pull_request_target`.
- Read the actual log scope and outer per-file summaries from `scripts/run-test-batches.ts`. Count each file once. Exclude nested fixture output such as the intentional `timeout fixture` failure in `scripts/run-test-batches.test.ts` only after confirming the enclosing suite passed. Report skips separately.
- When parsing bun test output, check `/\bRan \d+ tests? across \d+ files?\./`; if absent, emit "unknown number of". Strip ANSI before matching.
- For invariant scans use `readSourceFiles()` in `src/test-utils/read-source-files.ts` (eight reads per batch, ordered, errors propagated). Reuse results. Preserve the four workers, two-second budget and assertions when investigating contention.
- Bun test reporter: `--reporter=dots`. Multi-file runs use bounded isolated workers (`--parallel=<1-8>`); never use `--concurrent`, which marks every test concurrent. Run once without pipe — piped re-runs trigger repeated-test hook.
- On a `proc.stdin.write` TypeError from `Bun.spawn` exhaustion or file-isolated failures under `bun test --reporter=dots --parallel=4`, run each affected file alone. Await every process and diagnose failures, then retry the exact native pre-push selection through the normal push.
- Test Biome rule changes with `biome check .` (not `biome check src/`); add overrides for directories with valid console usage.
- `pretooluse-repeated-lint-test` can flag a first run or `bun run format` followed by `bun run lint` with unchanged files. Verify the recorded command and rerun after the intended edit. Use `bun.test` or `buntest` in unrelated filters if the literal `bun test` triggers a false match.
- **DO**: In `ci-routes.test.ts` and `issue-routes.test.ts`, use per-test cleanup or `afterAll` for registries/repos. **DON'T** delete shared temporary `cwd` paths in `afterEach`.
- In CLI subprocess tests, do not set `cwd: process.cwd()`; use absolute `indexPath = join(process.cwd(), "index.ts")`, temp `cwd`, and `env: { ...process.env, HOME: tempDir }`.
- Put `.swiz/*-execution-stats.json` and Git remotes in disposable repositories. Isolate `HOME`, `XDG_CONFIG_HOME` and `GH_CONFIG_DIR` so real credentials, remotes or project statistics cannot influence tests. Cover zero, one and multiple HTTPS destinations. Never delete real project statistics.
- For secret-like test fixtures, build via array join (`['s','k','_','l','i','v','e','_',...].join('')`) — push protection blocks literal secrets.
- **DO**: In subprocess tests reaching `hasAiProvider() || detectAgentCli()`, pass `AI_TEST_NO_BACKEND: "1"` — prevents real backend calls. Exempt: tests using `GEMINI_API_KEY: "test-key"` + `GEMINI_TEST_RESPONSE`.

## Project memory

- Use `/update-memory` before changing guides, including on `MEMORY CAPTURE ENFORCEMENT`. Read both names at the nearest scope. Inspect `git status --short`, `git ls-files --stage`, physical paths and nearby rules. Preserve unique instructions and recoverable originals before consolidating separate guides. Edit the physical guide once with the direct editor. Allow only a direct relative sibling link (Git mode `120000`). Stop on unsafe links or ambiguous ownership.
- Resolve `memoryWordThreshold` and `memoryLineThreshold` from project, user and default settings and `swiz memory --strict`. Apply the stricter verified limits. Never assume 5000 words. Compact before adding guidance at either limit, preserving commands, identifiers and constraints. If necessary move rules into the nearest verified child guide. Check `wc -lw <target>` after every edit, `wc -w CLAUDE.md` for that name and `swiz memory --strict` before committing.
- Keep contextual notes in `.swiz/memory/MEMORY.md` under the project root. See [the repository index](MEMORY.md). Preserve protected external sources. Never write to `~/.claude/projects/.../memory/` or copy credentials, personal records or unrelated project history.
- Keep `Cause: <cause>` in stop-memory prompts. Avoid `REMINDER_FRAGMENT` in footers because it retriggers enforcement. `projectMemoryRecentlyUpdated()` in `src/project-memory.ts` uses a 30-minute cooldown. Skip task and memory enforcement outside Git. `pretooluse-require-tasks.ts` checks for `CLAUDE.md` up the tree. `pretooluse-update-memory-enforcement.ts` uses the nearest physical guide. Both skip missing guides. Preserve early `process.exit(0)` in standalone hooks and neutral inline returns.

## Conventions

- DO NOT use top-level `await` in `src/` files (ESLint `no-restricted-syntax` rule). Use lazy async initialization with cached results. Hooks in `hooks/` are exempt.
- DO NOT embed ESC (0x1b) in regex literals (Biome `no-control-regex` rule). Construct at runtime: `new RegExp(String.fromCharCode(27) + "\\[[0-9;]*[a-zA-Z]", "g")`. Reference: `hooks/posttooluse-task-output.ts`.
- For multiline `Bun.TOML.parse()` strings, use `.trim()` where surrounding whitespace is insignificant. Bun 1.4+ removes the newline after `"""`, Bun ≤1.3 keeps it.
- Rename declarations and usages atomically; split PreToolUse edits deadlock. No unrequested renames.
- Before removing utilities, grep usages; remove atomically to avoid broken imports.
- Read full files before editing or correcting changes. Check Biome formatting across sections and preserve unrelated work.
- Use ANSI escape codes directly; do not add color libraries.
- Prefer `Bun.spawn(["sh", "-c", cmd])` for shell execution in skills/hooks.
- With piped `Bun.spawn`, drain stdout/stderr concurrently via `Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])` before `await proc.exited`.
- Hooks are `.ts` and run as `bun hooks/<file>.ts`.
- Settings writes must create `.bak` backup first.
- Run `swiz install` after hook changes. Generate cache keys with `getCanonicalPathHash()` from `src/git-helpers.ts`. Never duplicate key logic.
- **DO**: Own every diagnostic — never label warnings "pre-existing". Investigate all test failures before completing tasks.
- Act on feedback and state the concrete next action. Avoid attributing it to “hooks”, “systems” or “auto-steer”. Follow through on delegated work without unnecessary permission questions. Respect explicit stops, required approvals and managed safeguards.
- No `cd` in Bash. Use absolute paths, `git -C` or `cwd` in `Bun.spawn()`.
- `sed -i`/`sed > file` blocked; `sed -n` pipelines allowed. Use Read `offset`/`limit`.
- `awk > file`/`awk | tee -i` blocked; `awk '{print}'` allowed. Prefer `bun -e`, `cut`, or git `--format`.
- Prefer `bun -e` or `jq` for general scripting; `python`/`python3` are allowed with an advisory tip.
- Do not use `rm`/`rm -rf`; use `trash <path>`; guard with `[[ -e <path> ]] && trash <path>`.
- Do not edit `~/.claude/hooks/` or `~/.claude/skills/` here. For a cross-repo defect, report the error, root cause, proposed fix and acceptance criteria in the owning repository when authorized.
