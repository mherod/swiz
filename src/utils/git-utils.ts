// Git command regexes, argument parsing, and status utilities for hook scripts.

import {
  getRemoteTrackingHead,
  getRepoSlug,
  getUnpushedCommitCount,
  getUpstreamSlug,
  git,
  hasGhCli,
  isDefaultBranch,
  isGitHubRemote,
  isGitRepo,
} from "../git-helpers.ts"
import { readProjectSettings } from "../settings.ts"
import { checkoutCreatesImplicitBranch } from "./git-checkout.ts"
import { SWIZ_CMD_RE } from "./inline-hook-helpers.ts"
import {
  GIT_GLOBAL_OPTS,
  gitSubcommandRe,
  isShellFileReadSegment,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  shellStatementCommandRe,
  shellTokenCommandRe,
  splitShellSegments,
  tokenizeShellSegment,
} from "./shell-patterns.ts"

export {
  buildGitContextLine,
  DETACHED_HEAD_WARNING,
  type GitContextLineOptions,
  type GitContextMessageStatus,
  normalizeCommitSummary,
} from "./git-context-messages.ts"

import { type GitContextMessageStatus, normalizeCommitSummary } from "./git-context-messages.ts"

// ── Branch utilities ──────────────────────────────────────────────────────────

export { isDefaultBranch }
export { getRemoteTrackingHead, getUnpushedCommitCount }

const _defaultBranchCache = new Map<string, string>()

/** Read the canonical branch from a configured GitHub upstream without contacting GitHub. */
async function configuredUpstreamHead(cwd: string): Promise<string> {
  if (!(await getUpstreamSlug(cwd)) || !(await getRepoSlug(cwd))) return ""
  const ref = await git(["symbolic-ref", "refs/remotes/upstream/HEAD"], cwd)
  return ref.replace(/^refs\/remotes\/upstream\//, "").trim()
}

/**
 * Resolve the effective default branch for a repository.
 * Caches result per-cwd via {@link _defaultBranchCache} for the process lifetime
 * unless a long-lived caller needs a fresh decision before a destructive operation.
 * Precedence:
 *   1. Project setting `.swiz/config.json` → `defaultBranch`
 *   2. Fork workflow: `upstream/HEAD` (the canonical repo's default branch)
 *   3. Git remote HEAD (`refs/remotes/origin/HEAD`)
 *   4. Local `main` branch
 *   5. Local `master` branch
 *   6. Fallback `main`
 */
export async function getDefaultBranch(cwd: string, { fresh = false } = {}): Promise<string> {
  const cached = _defaultBranchCache.get(cwd)
  if (!fresh && cached) return cached
  const branch = await lookupDefaultBranch(cwd, fresh)
  _defaultBranchCache.set(cwd, branch)
  return branch
}

async function lookupDefaultBranch(cwd: string, fresh: boolean): Promise<string> {
  const projectSettings = await readProjectSettings(cwd, { strict: fresh })
  const configured = projectSettings?.defaultBranch?.trim()
  if (configured) return configured

  const upstreamHead = await configuredUpstreamHead(cwd)
  if (upstreamHead) return upstreamHead

  const remoteHeadRef = await git(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd)
  const remoteHead = remoteHeadRef.replace(/^refs\/remotes\/origin\//, "").trim()
  if (remoteHead) return remoteHead

  for (const branch of ["main", "master"]) {
    if (await git(["rev-parse", "--verify", `refs/heads/${branch}`], cwd)) return branch
  }
  return "main"
}

/**
 * Resolve the current non-default feature branch for a GitHub-backed repo.
 *
 * Returns null when the cwd is not a git repo, gh CLI is unavailable, the
 * remote is not GitHub, HEAD is detached / has no current branch, or the
 * current branch is the default branch. Canonical resolver shared by hooks —
 * never re-implement this guard chain locally.
 */
export async function resolveCurrentFeatureBranch(cwd: string): Promise<string | null> {
  const branch = await resolveCurrentGitHubBranch(cwd)
  if (!branch) return null
  const defaultBranch = await getDefaultBranch(cwd)
  if (isDefaultBranch(branch, defaultBranch)) return null
  return branch
}

/** Current attached branch on a GitHub repository, including trunk for idle delivery CI. */
export async function resolveCurrentGitHubBranch(cwd: string): Promise<string | null> {
  if (!(await isGitRepo(cwd))) return null
  if (!hasGhCli()) return null
  if (!(await isGitHubRemote(cwd))) return null
  const branch = await git(["branch", "--show-current"], cwd)
  return branch || null
}

// ── Git status parsing ────────────────────────────────────────────────────────

export interface GitStatusCounts {
  total: number
  modified: number
  added: number
  deleted: number
  untracked: number
  lines: string[]
}

/** Parse `git status --porcelain` output into a breakdown of file counts. */
export function parseGitStatus(porcelain: string): GitStatusCounts {
  const lines = porcelain.split("\n").filter((l) => l.trim())
  let modified = 0,
    added = 0,
    deleted = 0,
    untracked = 0
  for (const line of lines) {
    if (line.startsWith(" M")) modified++
    else if (line.startsWith("A ")) added++
    else if (line.startsWith("D ")) deleted++
    else if (line.startsWith("??")) untracked++
  }
  return { total: lines.length, modified, added, deleted, untracked, lines }
}

// ── Git diff --stat summary parsing ──────────────────────────────────────────

export interface GitStatSummary {
  filesChanged: number
  insertions: number
  deletions: number
}

/**
 * Parse the summary line from `git diff --stat` output.
 * Handles all variants: both/insertions-only/deletions-only/rename-only/empty.
 */
export function parseGitStatSummary(statOutput: string): GitStatSummary {
  const lines = statOutput.trim().split("\n")
  const summaryLine = lines.findLast((l) => /\d+\s+files?\s+changed/.test(l)) ?? ""
  if (!summaryLine) return { filesChanged: 0, insertions: 0, deletions: 0 }

  const filesMatch = summaryLine.match(/(\d+)\s+files?\s+changed/)
  const insertMatch = summaryLine.match(/(\d+)\s+insertions?\(\+\)/)
  const deleteMatch = summaryLine.match(/(\d+)\s+deletions?\(-\)/)

  return {
    filesChanged: filesMatch ? parseInt(filesMatch[1]!, 10) : 0,
    insertions: insertMatch ? parseInt(insertMatch[1]!, 10) : 0,
    deletions: deleteMatch ? parseInt(deleteMatch[1]!, 10) : 0,
  }
}

export interface ChangeScopeResult {
  /** True when --stat returned zero files but --name-only found changes */
  statParsingFailed: boolean
  isTrivial: boolean
  isSmallFix: boolean
  isDocsOnly: boolean
  scopeDescription: string
  fileCount: number
  totalLinesChanged: number
}

export interface ClassifyChangeScopeOptions {
  trivialMaxFiles?: number
  trivialMaxLines?: number
}

/**
 * Classify a set of changes as trivial, small-fix, docs-only, or non-trivial.
 * Fail-closed: forces non-trivial when stat parsing disagrees with file list.
 */
function describeScopeCategory(
  result: Pick<
    ChangeScopeResult,
    | "statParsingFailed"
    | "isDocsOnly"
    | "isTrivial"
    | "isSmallFix"
    | "fileCount"
    | "totalLinesChanged"
  >,
  changedFileCount: number
): string {
  if (result.statParsingFailed) return `stat-unparseable (${changedFileCount} files detected)`
  if (result.isDocsOnly) return "docs-only"
  if (result.isTrivial) return "trivial"
  if (result.isSmallFix) return "small-fix"
  return `${result.fileCount}-files, ${result.totalLinesChanged}-lines`
}

function checkIsDocsOnly(changedFiles: string[]): boolean {
  const docsOnlyRe =
    /\.(md|txt|rst)$|^(README|CHANGELOG|LICENSE|docs\/)|(\.config\.|\.json|\.yaml|\.yml|\.toml)$/i
  return changedFiles.length > 0 && changedFiles.every((f) => docsOnlyRe.test(f))
}

function checkIsTrivial(opts: {
  statParsingFailed: boolean
  fileCount: number
  trivialMaxFiles: number
  totalLinesChanged: number
  trivialMaxLines: number
  changedFiles: string[]
}): boolean {
  if (opts.statParsingFailed) return false
  if (opts.fileCount > opts.trivialMaxFiles) return false
  if (opts.totalLinesChanged > opts.trivialMaxLines) return false
  return !opts.changedFiles.some((f) => /src\/|lib\/|components\//.test(f))
}

export function classifyChangeScope(
  stat: GitStatSummary,
  changedFiles: string[],
  options: ClassifyChangeScopeOptions = {}
): ChangeScopeResult {
  const { filesChanged: fileCount, insertions, deletions } = stat
  const totalLinesChanged = insertions + deletions
  const trivialMaxFiles = options.trivialMaxFiles ?? 3
  const trivialMaxLines = options.trivialMaxLines ?? 20

  const statParsingFailed = changedFiles.length > 0 && fileCount === 0
  const isDocsOnly = checkIsDocsOnly(changedFiles)
  const isTrivial = checkIsTrivial({
    statParsingFailed,
    fileCount,
    trivialMaxFiles,
    totalLinesChanged,
    trivialMaxLines,
    changedFiles,
  })
  const isSmallFix = !statParsingFailed && fileCount <= 2 && totalLinesChanged <= 30

  const result = {
    statParsingFailed,
    isTrivial,
    isSmallFix,
    isDocsOnly,
    fileCount,
    totalLinesChanged,
  }

  return {
    ...result,
    scopeDescription: describeScopeCategory(result, changedFiles.length),
  }
}

// ── Git ahead/behind ──────────────────────────────────────────────────────────

export async function getGitAheadBehind(
  cwd: string
): Promise<{ ahead: number; behind: number; upstream: string } | null> {
  const upstream = await git(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd)
  if (!upstream) return null
  const localAhead = parseInt(await git(["rev-list", "--count", "@{upstream}..HEAD"], cwd), 10)
  const behind = parseInt(await git(["rev-list", "--count", "HEAD..@{upstream}"], cwd), 10)
  if (Number.isNaN(localAhead) || Number.isNaN(behind)) return null
  const ahead = await getUnpushedCommitCount(cwd)
  return { ahead, behind, upstream }
}

/** Canonical git-status shape — alias of GitContextMessageStatus to avoid duplication. */
export type GitStatusV2 = GitContextMessageStatus

/**
 * Parse the raw output of `git status --porcelain=v2 --branch` into a GitStatusV2 object.
 * Exported for unit testing — call `getGitStatusV2(cwd)` in production code.
 */
interface BranchInfo {
  branch: string
  ahead: number
  behind: number
  upstream: string | null
  upstreamAbSeen: boolean
}

function parseBranchHeader(line: string, info: BranchInfo): boolean {
  if (line.startsWith("# branch.head ")) {
    const head = line.slice("# branch.head ".length).trim()
    info.branch = head === "(detached)" ? "(detached)" : head
    return true
  }
  if (line.startsWith("# branch.upstream ")) {
    info.upstream = line.slice("# branch.upstream ".length).trim()
    return true
  }
  if (line.startsWith("# branch.ab ")) {
    info.upstreamAbSeen = true
    const match = /\+(\d+)\s+-(\d+)/.exec(line)
    if (match) {
      info.ahead = Number(match[1])
      info.behind = Number(match[2])
    }
    return true
  }
  return false
}

interface FileCounts {
  modified: number
  added: number
  deleted: number
  untracked: number
}

function parseXYStatus(xy: string, counts: FileCounts): void {
  if (xy[0] === "D") counts.deleted++
  else if (xy[0] === "A") counts.added++
  else if (xy[0] !== ".") counts.modified++
  if (xy[1] === "D") counts.deleted++
  else if (xy[1] !== ".") counts.modified++
}

/**
 * Porcelain v2 path of an ordinary (`1`) or renamed/copied (`2`) entry. The
 * path starts after 8 (`1`) or 9 (`2`) space-separated fields and may itself
 * contain spaces; a `2` entry ends with `\t<origPath>`, so the current path is
 * the part before the tab (#995).
 */
function porcelainEntryPath(line: string): string {
  const fieldsBeforePath = line.startsWith("2 ") ? 9 : 8
  const [head = ""] = line.split("\t")
  return head.split(" ").slice(fieldsBeforePath).join(" ")
}

function parseFileEntry(
  line: string,
  counts: FileCounts,
  lines: string[],
  byPath?: Map<string, string>
): void {
  if (line.startsWith("1 ") || line.startsWith("2 ")) {
    const xy = line.split(" ")[1] ?? ".."
    parseXYStatus(xy, counts)
    const path = porcelainEntryPath(line)
    lines.push(path)
    byPath?.set(path, xy)
  } else if (line.startsWith("? ")) {
    counts.untracked++
    lines.push(line.slice(2))
    byPath?.set(line.slice(2), "?")
  }
}

/** Recount only the selected paths from the same snapshot, preserving branch state. */
export function excludeGitStatusPaths(
  status: GitStatusV2,
  byPath: ReadonlyMap<string, string>,
  excluded: readonly string[] = []
): GitStatusV2 {
  if (!excluded.length) return status
  const omit = new Set(excluded)
  const lines = status.lines.filter((path) => !omit.has(path))
  const counts = { modified: 0, added: 0, deleted: 0, untracked: 0 }
  for (const path of lines) {
    const xy = byPath.get(path)
    if (xy === "?") counts.untracked++
    else if (xy) parseXYStatus(xy, counts)
  }
  return { ...status, ...counts, lines, total: lines.length }
}

export function parseGitStatusV2Output(
  out: string,
  byPath?: Map<string, string>
): GitStatusV2 | null {
  if (!out) return null

  const info: BranchInfo = {
    branch: "(detached)",
    ahead: 0,
    behind: 0,
    upstream: null,
    upstreamAbSeen: false,
  }
  const counts: FileCounts = { modified: 0, added: 0, deleted: 0, untracked: 0 }
  const lines: string[] = []

  for (const line of out.split("\n")) {
    if (!parseBranchHeader(line, info)) parseFileEntry(line, counts, lines, byPath)
  }

  const upstreamGone = info.upstream !== null && !info.upstreamAbSeen
  return {
    branch: info.branch,
    total: lines.length,
    ...counts,
    lines,
    ahead: info.ahead,
    behind: info.behind,
    upstream: info.upstream,
    upstreamGone,
  }
}

/**
 * Run `git status --porcelain=v2 --branch` once and parse branch name,
 * ahead/behind counts, and file-change breakdown. Replaces five separate git calls.
 */
export async function getGitStatusV2(
  cwd: string,
  byPath?: Map<string, string>
): Promise<GitStatusV2 | null> {
  const args = ["--no-optional-locks", "status", "--porcelain=v2", "--branch"]
  // Per-file ownership cannot safely cover an entire untracked directory.
  if (byPath) args.push("--untracked-files=all")
  const status = parseGitStatusV2Output(await git(args, cwd), byPath)
  if (!status?.upstream || status.ahead <= 0) return status
  return {
    ...status,
    ahead: await getUnpushedCommitCount(cwd),
  }
}

export async function getUnpushedCommitSummaries(cwd: string, limit = 3): Promise<string[]> {
  if ((await getUnpushedCommitCount(cwd)) === 0) return []
  const safeLimit = Math.max(1, Math.min(10, Math.floor(limit)))
  const out = await git(["log", `--max-count=${safeLimit}`, "--oneline", "@{upstream}..HEAD"], cwd)
  return out.split("\n").map(normalizeCommitSummary).filter(Boolean)
}

/** Canonical empty-tree hash used when repos have fewer than N commits. */
export const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

export async function recentHeadRange(cwd: string, commitsBack = 10): Promise<string> {
  const base =
    (await git(["rev-parse", "--verify", `HEAD~${Math.max(1, Math.floor(commitsBack))}`], cwd)) ||
    GIT_EMPTY_TREE
  return `${base}..HEAD`
}

// ── Git command regexes ───────────────────────────────────────────────────────
// All GIT_*_RE patterns use gitSubcommandRe() which allows optional global
// options (e.g. `-C <dir>`, `-c key=val`) between `git` and the subcommand.

export {
  GIT_COMMIT_RE,
  GIT_PUSH_DELETE_RE,
  GIT_PUSH_RE,
  hasGitPushForceFlag,
  isGitPushCommand,
  isGitPushDeletion,
} from "./shell-patterns.ts"

/** Matches git read-only subcommands (with optional global opts). */
export const GIT_READ_RE = gitSubcommandRe(
  "(log|status|diff|show|branch|remote\\b|rev-parse|rev-list|reflog|ls-files|describe|tag\\b)(\\s|$)"
)

/** Matches git subcommands that mutate state (with optional global opts). */
export const GIT_WRITE_RE = new RegExp(
  `\\bgit\\s+${GIT_GLOBAL_OPTS}(add|commit|push|pull|fetch|checkout|switch|restore|reset|rebase|merge|stash\\s+(?!list|show)|cherry-pick|revert|rm|mv|apply)\\b`
)

/** Matches `git [opts] push|pull|fetch` — mechanical sync ops. */
export const GIT_SYNC_RE = gitSubcommandRe("(push|pull|fetch)\\b")

/** Matches `git [opts] merge` anywhere in a shell command string. */
export const GIT_MERGE_RE = gitSubcommandRe("merge\\b")

/** Matches the native `gh pr merge` command at a shell statement boundary. */
export const GH_PR_MERGE_RE = shellStatementCommandRe("gh\\s+pr\\s+merge\\b")

const PR_MERGE_REST_PATH_RE =
  /(?:^|\/)(?:api\/v3\/)?repos\/[^/\s]+\/[^/\s]+\/pulls\/[^/?#\s]+\/merge(?:[?#].*)?$/i
const PR_MERGE_GRAPHQL_MUTATION_RE =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\s*\(/
const GRAPHQL_ENDPOINT_RE = /(?:^|\/)graphql(?:[?#].*)?$/i

function commandTokens(segment: string): string[] {
  const tokens = tokenizeShellSegment(segment)
  const args = tokens[0] === "command" ? tokens.slice(1) : tokens
  return args[0] === "swiz" && args[1] === "gh" ? args.slice(1) : args
}

function hasExplicitGetMethod(args: string[], shortFlag: string, longFlag: string): boolean {
  return flagTarget(args, shortFlag, longFlag)?.toUpperCase() === "GET"
}

function hasRestPullRequestMerge(args: string[], shortFlag: string, longFlag: string): boolean {
  const method = flagTarget(args, shortFlag, longFlag)?.toUpperCase()
  return method === "PUT" && args.some((arg) => PR_MERGE_REST_PATH_RE.test(arg))
}

function hasGraphqlPullRequestMerge(args: string[]): boolean {
  return args.some((arg) => PR_MERGE_GRAPHQL_MUTATION_RE.test(arg))
}

function isGhPullRequestMerge(tokens: string[]): boolean {
  if (tokens[0] !== "gh") return false
  if (tokens[1] === "pr" && tokens[2] === "merge") return true
  if (tokens[1] !== "api") return false

  const args = tokens.slice(2)
  if (hasRestPullRequestMerge(args, "-X", "--method")) return true
  if (!args.some((arg) => arg === "graphql")) return false
  if (hasExplicitGetMethod(args, "-X", "--method")) return false
  return hasGraphqlPullRequestMerge(args)
}

function isCurlPullRequestMerge(tokens: string[]): boolean {
  if (tokens[0] !== "curl") return false
  const args = tokens.slice(1)
  if (hasRestPullRequestMerge(args, "-X", "--request")) return true
  if (!args.some((arg) => GRAPHQL_ENDPOINT_RE.test(arg))) return false
  if (hasExplicitGetMethod(args, "-X", "--request") || args.includes("--get")) return false
  return hasGraphqlPullRequestMerge(args)
}

/**
 * Detect shell commands that can merge a pull request now or enqueue an
 * eventual merge. Covers native GitHub CLI merges, the REST merge endpoint,
 * and GraphQL merge/auto-merge/merge-queue mutations via `gh api` or `curl`.
 */
export function isPullRequestMergeCommand(command: string): boolean {
  const normalized = command.replace(/\\\r?\n/g, " ")
  return splitShellSegments(normalized).some((segment) => {
    const tokens = commandTokens(segment)
    return isGhPullRequestMerge(tokens) || isCurlPullRequestMerge(tokens)
  })
}

/** Matches `gh pr create` anywhere in a shell command string. */
export const GH_PR_CREATE_RE = shellStatementCommandRe("gh\\s+pr\\s+create\\b")

/** Matches `git [opts] checkout` anywhere in a shell command string. */
export const GIT_CHECKOUT_RE = gitSubcommandRe("checkout\\b")

/** Matches `git [opts] switch` anywhere in a shell command string. */
export const GIT_SWITCH_RE = gitSubcommandRe("switch\\b")

/** Matches `gh pr checkout` anywhere in a shell command string. */
export const GH_PR_CHECKOUT_RE = shellStatementCommandRe("gh\\s+pr\\s+checkout\\b")

/** Matches `gh pr review ... --dismiss` anywhere in a shell command string.
 * Handles newlines and complex whitespace by using [\s\S]* (match any char including newlines).
 * Excludes statement terminators (|, ;, &) that would break the command. */
export const GH_PR_REVIEW_DISMISS_RE = /\bgh\s+pr\s+review\b[\s\S]*?--dismiss\b/

/** Matches `git [opts] checkout -b` or `git [opts] switch -c` — create new branch. */
export const GIT_CHECKOUT_NEW_BRANCH_RE = gitSubcommandRe(
  "(?:checkout\\s+-[bcB]|switch\\s+-[cC])\\b"
)

/** Matches any `git` invocation in a shell command string. */
export const GIT_ANY_CMD_RE = shellTokenCommandRe("git\\s")

/** Extract the PR number from a native or REST API pull-request merge command. */
export function extractPrNumber(command: string): string | null {
  const nativeMatch = command.match(/gh\s+pr\s+merge\s+(\d+)/)
  if (nativeMatch?.[1]) return nativeMatch[1]
  const restMatch = command.match(
    /(?:^|[\s/])(?:api\/v3\/)?repos\/[^/\s]+\/[^/\s]+\/pulls\/(\d+)\/merge(?:[?#\s]|$)/i
  )
  return restMatch?.[1] ?? null
}

/** Extract the branch name from a `git [opts] merge <branch>` command. */
export function extractMergeBranch(command: string): string | null {
  const match = command.match(
    new RegExp(`git\\s+${GIT_GLOBAL_OPTS}merge\\s+(?:--\\S+\\s+)*([^\\s;|&]+)`)
  )
  if (!match?.[1]) return null
  const branch = match[1]
  if (branch.startsWith("-")) return null
  return branch
}

/** Extract the target branch from `git [opts] checkout <branch>` (non -b form). */
export function extractCheckoutBranch(command: string): string | null {
  const match = command.match(
    new RegExp(`\\bgit\\s+${GIT_GLOBAL_OPTS}checkout\\s+(?!-[bcBC](?:\\s|$))([^\\s;|&-][^\\s;|&]*)`)
  )
  return match?.[1] ?? null
}

/** Extract target branch from `git [opts] switch <branch>` (non -c/-C form). */
export function extractSwitchBranch(command: string): string | null {
  const match = command.match(
    new RegExp(`\\bgit\\s+${GIT_GLOBAL_OPTS}switch\\s+(?!-[cC](?:\\s|$))([^\\s;|&-][^\\s;|&]*)`)
  )
  return match?.[1] ?? null
}

/** Extract the start-point from `git [opts] checkout -b <new> [start]` or `git [opts] switch -c <new> [start]`. */
export function extractCheckoutStartPoint(command: string): string | null {
  const checkoutMatch = command.match(
    new RegExp(
      `\\bgit\\s+${GIT_GLOBAL_OPTS}checkout\\s+-[bB]\\s+[^\\s;|&]+(?:\\s+([^\\s;|&-][^\\s;|&]*))?`
    )
  )
  if (checkoutMatch?.[1]) return checkoutMatch[1]

  const switchMatch = command.match(
    new RegExp(
      `\\bgit\\s+${GIT_GLOBAL_OPTS}switch\\s+-[cC]\\s+[^\\s;|&]+(?:\\s+([^\\s;|&-][^\\s;|&]*))?`
    )
  )
  if (switchMatch?.[1]) return switchMatch[1]

  return null
}

/** Collect all capture-group-1 matches from checkout and switch regex patterns. */
function collectGitRefMatches(
  command: string,
  checkoutPattern: string,
  switchPattern: string
): string[] {
  const results: string[] = []
  for (const m of command.matchAll(new RegExp(checkoutPattern, "g"))) {
    if (m[1]) results.push(m[1])
  }
  for (const m of command.matchAll(new RegExp(switchPattern, "g"))) {
    if (m[1]) results.push(m[1])
  }
  return results
}

/** All new branch names from `checkout -b|-B` / `switch -c|-C` in a compound shell command. */
export function collectCheckoutNewBranchNames(command: string): string[] {
  return collectGitRefMatches(
    command,
    `\\bgit\\s+${GIT_GLOBAL_OPTS}checkout\\s+-[bB]\\s+([^\\s;|&]+)`,
    `\\bgit\\s+${GIT_GLOBAL_OPTS}switch\\s+-[cC]\\s+([^\\s;|&]+)`
  )
}

export type GitBranchChangeKind =
  | "create"
  | "force-create"
  | "orphan"
  | "copy"
  | "rename"
  | "worktree-add"

export interface GitBranchChange {
  kind: GitBranchChangeKind
  target: string | null
}

const SAFE_BRANCH_LONG_OPTIONS = new Set([
  "--all",
  "--color",
  "--column",
  "--contains",
  "--edit-description",
  "--format",
  "--ignore-case",
  "--list",
  "--merged",
  "--no-color",
  "--no-column",
  "--no-contains",
  "--no-merged",
  "--omit-empty",
  "--points-at",
  "--remotes",
  "--set-upstream-to",
  "--show-current",
  "--sort",
  "--unset-upstream",
])

function flagTarget(args: string[], shortFlag: string, longFlag: string): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") break
    if (arg === shortFlag || arg === longFlag) return args[index + 1] ?? null
    if (arg.startsWith(`${longFlag}=`)) return arg.slice(longFlag.length + 1) || null
    if (arg.startsWith(shortFlag) && arg.length > shortFlag.length) {
      return arg.slice(shortFlag.length)
    }
  }
  return null
}

function checkoutOrSwitchChange(command: ParsedGitInvocationTokens): GitBranchChange | null {
  const { subcommand } = command
  const separator = command.args.indexOf("--")
  const options = separator === -1 ? command.args : command.args.slice(0, separator)
  const args = options.map((arg) => arg.replace(/^-[qfdl]+(?=[bBcC])/, "-"))
  if (subcommand === "checkout") {
    const orphan = flagTarget(args, "--orphan", "--orphan")
    if (orphan) return { kind: "orphan", target: orphan }
    const forceCreate = flagTarget(args, "-B", "--force-create")
    if (forceCreate) return { kind: "force-create", target: forceCreate }
    const create = flagTarget(args, "-b", "--create")
    if (create) return { kind: "create", target: create }
  }

  if (subcommand === "switch") {
    const orphan = flagTarget(args, "--orphan", "--orphan")
    if (orphan) return { kind: "orphan", target: orphan }
    const forceCreate = flagTarget(args, "-C", "--force-create")
    if (forceCreate) return { kind: "force-create", target: forceCreate }
    const create = flagTarget(args, "-c", "--create")
    if (create) return { kind: "create", target: create }
  }

  return null
}

function hasShortBranchFlag(args: string[], flag: string): boolean {
  return args.some((arg) => /^-[^-]/.test(arg) && arg.slice(1).includes(flag))
}

function hasLongBranchFlag(args: string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
}

function branchPositionals(args: string[]): string[] {
  return args.filter((arg) => arg !== "--" && !arg.startsWith("-"))
}

function isBranchDeletion(args: string[]): boolean {
  return (
    hasShortBranchFlag(args, "d") ||
    hasShortBranchFlag(args, "D") ||
    hasLongBranchFlag(args, "--delete")
  )
}

function branchRenameChange(args: string[], positionals: string[]): GitBranchChange | null {
  if (hasShortBranchFlag(args, "m") || hasShortBranchFlag(args, "M")) {
    return { kind: "rename", target: positionals.at(-1) ?? null }
  }
  if (hasLongBranchFlag(args, "--move")) {
    return { kind: "rename", target: positionals.at(-1) ?? null }
  }
  return null
}

function branchCopyChange(args: string[], positionals: string[]): GitBranchChange | null {
  if (hasShortBranchFlag(args, "c") || hasShortBranchFlag(args, "C")) {
    return { kind: "copy", target: positionals.at(-1) ?? null }
  }
  if (hasLongBranchFlag(args, "--copy")) {
    return { kind: "copy", target: positionals.at(-1) ?? null }
  }
  return null
}

function branchForceChange(args: string[], positionals: string[]): GitBranchChange | null {
  if (hasShortBranchFlag(args, "f") || hasLongBranchFlag(args, "--force")) {
    return { kind: "force-create", target: positionals[0] ?? null }
  }
  return null
}

function hasSafeBranchAction(args: string[]): boolean {
  return (
    hasShortBranchFlag(args, "a") ||
    hasShortBranchFlag(args, "l") ||
    hasShortBranchFlag(args, "r") ||
    hasShortBranchFlag(args, "u") ||
    args.some((arg) => {
      const option = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg
      return SAFE_BRANCH_LONG_OPTIONS.has(option)
    })
  )
}

function branchChange(args: string[]): GitBranchChange | null {
  const positionals = branchPositionals(args)
  if (positionals.length === 0 || isBranchDeletion(args)) return null

  const mutation =
    branchRenameChange(args, positionals) ??
    branchCopyChange(args, positionals) ??
    branchForceChange(args, positionals)
  if (mutation) return mutation
  if (hasSafeBranchAction(args)) return null

  return { kind: "create", target: positionals[0] ?? null }
}

export function gitBranchChange(invocation: ParsedGitInvocationTokens): GitBranchChange | null {
  if (invocation.subcommand === "branch") return branchChange(invocation.args)
  if (invocation.subcommand === "worktree" && invocation.args[0] === "add")
    return { kind: "worktree-add", target: null }
  return checkoutOrSwitchChange(invocation)
}

export async function trunkBranchChange(
  invocation: ParsedGitInvocationTokens,
  cwd: string
): Promise<GitBranchChange | null> {
  const change = gitBranchChange(invocation)
  if (change) return change
  return (await checkoutCreatesImplicitBranch(invocation, cwd))
    ? { kind: "create", target: null }
    : null
}

/**
 * Collect branch/worktree operations that can move a repository away from trunk compliance.
 * Plain checkout/switch commands and cleanup operations are intentionally excluded.
 */
export function collectGitBranchChanges(command: string): GitBranchChange[] {
  const changes: GitBranchChange[] = []

  for (const segment of splitShellSegments(command)) {
    const parsed = parseGitInvocationTokens(segment)
    if (!parsed) continue

    const change = gitBranchChange(parsed)
    if (change) changes.push(change)
  }

  return changes
}

/**
 * Plain `checkout <ref>` / `switch <ref>` targets (excludes `-b`/`-c` forms), in order.
 */
export function collectPlainCheckoutSwitchTargets(command: string): string[] {
  return collectGitRefMatches(
    command,
    `\\bgit\\s+${GIT_GLOBAL_OPTS}checkout\\s+(?!-[bcBC](?:\\s|$))([^\\s;|&-][^\\s;|&]*)`,
    `\\bgit\\s+${GIT_GLOBAL_OPTS}switch\\s+(?!-[cC](?:\\s|$))([^\\s;|&-][^\\s;|&]*)`
  )
}

/**
 * Extract the first new branch name from `git [opts] checkout -b|-B <name>` or
 * `git [opts] switch -c|-C <name>`.
 */
export function extractCheckoutNewBranchName(command: string): string | null {
  return collectCheckoutNewBranchNames(command)[0] ?? null
}

/**
 * Matches any force-push flag on a `git [opts] push` command:
 *   --force, --force-with-lease, --force-with-lease=<ref>, --force-if-includes, -f
 */
export const FORCE_PUSH_RE = new RegExp(
  `\\bgit\\s+${GIT_GLOBAL_OPTS}push\\b.*(?:--force(?:-with-lease(?:=[^\\s]+)?|-if-includes)?(?!\\S)|-[a-zA-Z]*f)`
)

/** Matches `ls`, `rg`, `grep`, `curl`, or `wget` — pure read commands. */
export const READ_CMD_RE = shellStatementCommandRe("(ls|rg|grep|curl|wget)\\b")

/**
 * File-inspection commands: the shared `SHELL_FILE_READ_COMMANDS` vocabulary (`cat`, `head`,
 * `tail`, `sed -n`, `bat`, `nl`, ...) via `isShellFileReadSegment`.
 *
 * Separate from READ_CMD_RE because these need a redirect check. Reading a file is how an agent
 * decides what to plan, so gating it behind "you must already have a task" forces the plan to be
 * written before the code is read — which is how fabricated tasks get created. Reported by
 * another session that wrote two task descriptions before reading the files they described; its
 * operating instructions tell it to read via `cat`/`sed -n`/`head`, and every one of those was
 * gated while `grep` and `rg` were already exempt. That split was arbitrary.
 *
 * `sed` is admitted only in its `-n` form: bare `sed` can carry `-i` and edit in place.
 */
function hasInspectStatement(command: string): boolean {
  return splitShellSegments(command).some(isShellFileReadSegment)
}

/**
 * Any redirect or pipe-to-write that would turn an inspection command into a write.
 * `cat > file` reads like a read and is not one.
 */
const WRITE_REDIRECT_RE = /(^|[^0-9<>])>{1,2}[^&]|\|\s*tee\b/

/** True for a file-inspection command that cannot write. */
function isReadOnlyInspectCommand(command: string): boolean {
  return hasInspectStatement(command) && !WRITE_REDIRECT_RE.test(command)
}

/** Matches diagnostic/cleanup commands recommended by other hooks (e.g., index-lock recovery). */
export const RECOVERY_CMD_RE = shellStatementCommandRe("(ps|lsof|trash|wc)\\b")

/** Matches setup, install, lint, build, format, test, and typecheck commands — safe to run without tasks. */
export const SETUP_CMD_RE = shellStatementCommandRe(
  "(bun|pnpm|npm|yarn|npx)\\s+(?:run\\s+)?(install|add|i|ci|lint|lint-staged|build|format|test|typecheck|type-check|check|biome|eslint|prettier|tsc)\\b"
)

/** Matches any `gh` CLI invocation. */
export const GH_CMD_RE = shellStatementCommandRe("gh\\b")

/** Matches `swiz issue close` or `swiz issue comment`. */
export const SWIZ_ISSUE_RE = shellStatementCommandRe("swiz\\s+issue\\s+(close|comment)\\b")

/** Matches `gh issue edit ... --add-label ...triaged` — adding the triaged label.
 * Handles newlines and complex whitespace by using [\s\S]* (match any char including newlines).
 * Uses non-greedy matching [\s\S]*? to avoid excessive backtracking. */
export const GH_ISSUE_ADD_TRIAGED_LABEL_RE =
  /\bgh\b[\s\S]*?\bissue\b[\s\S]*?\bedit\b[\s\S]*?--add-label\b[\s\S]*?\btriaged\b/

/** Matches `gh issue edit ... --remove-label ...backlog` — removing the backlog label.
 * Handles newlines and complex whitespace by using [\s\S]* (match any char including newlines).
 * Uses non-greedy matching [\s\S]*? to avoid excessive backtracking. */
export const GH_ISSUE_REMOVE_BACKLOG_LABEL_RE =
  /\bgh\b[\s\S]*?\bissue\b[\s\S]*?\bedit\b[\s\S]*?--remove-label\b[\s\S]*?\bbacklog\b/

/** Matches `gh issue edit` with ANY `--add-label` or `--remove-label` flag. */
export const GH_ISSUE_LABEL_CHANGE_RE =
  /\bgh\b[\s\S]*?\bissue\b[\s\S]*?\bedit\b[\s\S]*?--(?:add|remove)-label\b/

/** Matches `gh issue edit ... --add-assignee @me` — claiming issue ownership. */
export const GH_ISSUE_SELF_ASSIGN_RE =
  /\bgh\b[\s\S]*?\bissue\b[\s\S]*?\bedit\b[\s\S]*?--add-assignee(?:=|\s+)(?:"|')?(?:[^\s,;"'`]+,)*@me(?:$|[\s,;"'`])/

/** Matches CI verification commands. */
export const CI_WAIT_RE = shellStatementCommandRe("(?:swiz|bun\\b[^|;]*)\\s+ci-wait\\b")

/** Matches `git [opts] branch --show-current`. */
export const BRANCH_CHECK_RE = new RegExp(
  `\\bgit\\s+${GIT_GLOBAL_OPTS}branch\\s+--show-current(?!\\S)`
)

/** Matches `gh pr list --head`. */
export const PR_CHECK_RE = /\bgh\s+pr\s+list\b.*--head\b/

// ── GitHub identity helpers ───────────────────────────────────────────────────

import { gh } from "../git-helpers.ts"

export {
  isGitHubHost,
  parseRemoteUrl,
  type RemoteInfo,
} from "../git-helpers.ts"

/**
 * Extract the repository owner login from a git remote URL.
 * Handles both SSH and HTTPS GitHub remote formats.
 */
export function extractOwnerFromUrl(remoteUrl: string): string | null {
  const sshMatch = remoteUrl.match(/git@github\.com:([^/]+)\//)
  if (sshMatch?.[1]) return sshMatch[1]

  const httpsMatch = remoteUrl.match(/github\.com\/([^/]+)\//)
  if (httpsMatch?.[1]) return httpsMatch[1]

  return null
}

/** Return the login of the currently-authenticated GitHub user via `gh api user`. */
export async function getCurrentGitHubUser(cwd: string): Promise<string | null> {
  const login = await gh(["api", "user", "--jq", ".login"], cwd)
  return login || null
}

/** Return the `owner/repo` slug for the GitHub remote at `cwd`. */
export async function getRepoNameWithOwner(cwd: string): Promise<string | null> {
  const name = await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], cwd)
  return name || null
}

// ── Source file classification ────────────────────────────────────────────────

/** Source file extensions worth scanning for code issues. */
export const SOURCE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|java|kt|swift|php|cs|cpp|c|rs|vue|svelte)$/

/** Test file pattern — skip these in debug and suppression pattern checks. */
export const TEST_FILE_RE = /\.test\.|\.spec\.|__tests__|\/test\//

function isExemptGitCommand(command: string): boolean {
  return GIT_READ_RE.test(command) || GIT_WRITE_RE.test(command)
}

function isExemptUtilityCommand(command: string): boolean {
  return (
    READ_CMD_RE.test(command) ||
    isReadOnlyInspectCommand(command) ||
    RECOVERY_CMD_RE.test(command) ||
    GH_CMD_RE.test(command) ||
    SWIZ_CMD_RE.test(command) ||
    SETUP_CMD_RE.test(command)
  )
}

/**
 * True when any statement of a shell command is one that should not count as task drift
 * (weight 0 in `classifyShellCommandWeight`, src/commands/daemon/divergence.ts). The
 * require-tasks gate does not use this: it needs every statement to be read-only and calls
 * `isReadOnlyInspectionCommand` in src/utils/shell-patterns.ts instead (#957).
 */
export function isTaskTrackingExemptShellCommand(command: string): boolean {
  return isExemptGitCommand(command) || isExemptUtilityCommand(command)
}
