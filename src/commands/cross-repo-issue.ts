import { homedir } from "node:os"
import { acquireGhSlot, observeGhApiIncludeOutput } from "../gh-rate-limit.ts"
import { githubEnvironment } from "../github-identity.ts"
import { getIssueStore, isGraphQLRateLimited } from "../issue-store.ts"
import type { Command } from "../types.ts"

// Known sandbox-to-repo mappings for auto-inferring --repo from a blocked file path.
const SANDBOX_REPO_MAP: Array<{ prefix: string; repo: string }> = [
  { prefix: `${homedir()}/.claude/skills/`, repo: "mherod/skills" },
  { prefix: `${homedir()}/.cursor/skills/`, repo: "mherod/skills" },
  { prefix: `${homedir()}/.claude/hooks/`, repo: "mherod/.claude" },
]

export function inferRepo(filePath: string): string | null {
  for (const { prefix, repo } of SANDBOX_REPO_MAP) {
    if (filePath.startsWith(prefix)) return repo
  }
  return null
}

export function relativeFilePath(filePath: string): string {
  for (const { prefix } of SANDBOX_REPO_MAP) {
    if (filePath.startsWith(prefix)) return filePath.slice(prefix.length)
  }
  return filePath
}

function buildIssueBody(opts: {
  filePath: string
  line: number | null
  snippet: string | null
  successCriteria: string[]
  context: string | null
}): string {
  const { filePath, line, snippet, successCriteria, context } = opts
  const relPath = relativeFilePath(filePath)

  const locationLine = line != null ? `**Line:** ${line}` : ""
  const locationBlock = [`**File:** \`${relPath}\``, locationLine].filter(Boolean).join("  \n")

  const snippetBlock = snippet
    ? `\n## Exact change\n\n${locationBlock}\n\n\`\`\`\n${snippet}\n\`\`\``
    : `\n## Location\n\n${locationBlock}`

  const contextBlock = context ? `\n## Context\n\n${context}` : ""

  const criteriaBlock =
    successCriteria.length > 0
      ? `\n## Success criteria\n\n${successCriteria.map((c) => `- [ ] ${c}`).join("\n")}`
      : ""

  return (
    `## What needs changing\n\nEdit \`${relPath}\` is blocked by the session sandbox.\n` +
    `The owning repository must apply this change directly.` +
    snippetBlock +
    contextBlock +
    criteriaBlock
  )
}

interface ParsedArgs {
  filePath: string | null
  line: number | null
  snippet: string | null
  repo: string | null
  title: string | null
  successCriteria: string[]
  context: string | null
}

type StringField = "filePath" | "snippet" | "repo" | "title" | "context"

const STRING_FLAGS: Record<string, StringField> = {
  "--file": "filePath",
  "-f": "filePath",
  "--snippet": "snippet",
  "-s": "snippet",
  "--repo": "repo",
  "-r": "repo",
  "--title": "title",
  "-t": "title",
  "--context": "context",
}

const CRITERIA_FLAGS = new Set(["--success-criteria", "--criteria", "-c"])

function parseFlag(flag: string | undefined, next: string | undefined, state: ParsedArgs): number {
  if (!flag) return 0

  const stringField = STRING_FLAGS[flag]
  if (stringField) {
    state[stringField] = next ?? null
    return 1
  }

  if (flag === "--line" || flag === "-l") {
    state.line = next != null ? parseInt(next, 10) : null
    return 1
  }

  if (CRITERIA_FLAGS.has(flag)) {
    if (next) {
      state.successCriteria.push(next)
      return 1
    }
    return 0
  }

  return 0
}

function parseArgs(args: string[]): ParsedArgs {
  const state: ParsedArgs = {
    filePath: null,
    line: null,
    snippet: null,
    repo: null,
    title: null,
    successCriteria: [],
    context: null,
  }

  for (let i = 0; i < args.length; i++) {
    i += parseFlag(args[i], args[i + 1], state)
  }

  return state
}

async function handleCreateFailure(opts: {
  repo: string
  title: string
  body: string
  stderr: string
  cwd: string
  fileRef: string
}): Promise<void> {
  const { repo, title, body, stderr, cwd, fileRef } = opts
  const filed = isGraphQLRateLimited(stderr)
    ? await tryRestFallbackCreate(repo, title, body, cwd)
    : false

  if (filed) {
    console.log(`  Issue filed (REST fallback): ${filed}`)
    console.log(`  Repo: ${repo}`)
    console.log(`  File: ${fileRef}`)
    return
  }

  try {
    getIssueStore().queueMutation(repo, { type: "create", number: 0, title, body })
  } catch {}
  throw new Error(`gh issue create failed`)
}

async function tryRestFallbackCreate(
  repo: string,
  title: string,
  body: string,
  cwd: string
): Promise<string | false> {
  const restProc = Bun.spawn(
    ["gh", "api", "--include", `repos/${repo}/issues`, "-X", "POST", "--input", "-"],
    {
      cwd,
      env: await githubEnvironment(["api", `repos/${repo}/issues`], cwd),
      stdout: "pipe",
      stderr: "pipe",
      stdin: new Response(JSON.stringify({ title, body })),
    }
  )
  const [restOut] = await Promise.all([
    new Response(restProc.stdout).text(),
    new Response(restProc.stderr).text(),
  ])
  await restProc.exited
  if (restProc.exitCode !== 0) return false
  const restBody = observeGhApiIncludeOutput(restOut)
  try {
    const parsed = JSON.parse(restBody) as { html_url?: string }
    return parsed.html_url ?? restBody.trim()
  } catch {
    return false
  }
}

export const crossRepoIssueCommand: Command = {
  name: "cross-repo-issue",
  description:
    "File a GitHub issue with exact change details when a sandbox edit is blocked. " +
    "Auto-infers --repo from known sandbox paths (~/.claude/skills/ → mherod/skills, ~/.cursor/skills/ → mherod/skills, ~/.claude/hooks/ → mherod/.claude).",
  usage:
    "swiz cross-repo-issue --file <path> --title <title> [--line <n>] [--snippet <text>] [--repo <owner/repo>] [--criteria <text>]... [--context <text>]",
  options: [
    { flags: "--file, -f <path>", description: "Absolute path of the blocked file" },
    { flags: "--title, -t <text>", description: "Issue title" },
    { flags: "--line, -l <n>", description: "Line number of the insertion/change point" },
    { flags: "--snippet, -s <text>", description: "Exact code snippet to insert or replace" },
    {
      flags: "--repo, -r <owner/repo>",
      description: "Target repo (inferred from --file if in a known sandbox path)",
    },
    {
      flags: "--criteria, -c <text>",
      description: "Success criterion (repeatable)",
    },
    { flags: "--context <text>", description: "Additional context or background" },
  ],
  async run(args) {
    const opts = parseArgs(args)
    if (!opts.filePath) {
      throw new Error(`--file is required.\n${this.usage}`)
    }
    if (!opts.title) {
      throw new Error(`--title is required.\n${this.usage}`)
    }

    // Auto-infer repo from file path if not provided
    const repo = opts.repo ?? inferRepo(opts.filePath)
    if (!repo) {
      throw new Error(
        `--repo is required: could not infer repo from path "${opts.filePath}".\n` +
          `Known sandbox paths: ${SANDBOX_REPO_MAP.map((m) => m.prefix).join(", ")}`
      )
    }

    const body = buildIssueBody({
      filePath: opts.filePath,
      line: opts.line,
      snippet: opts.snippet,
      successCriteria: opts.successCriteria,
      context: opts.context,
    })

    const cwd = process.cwd()
    await acquireGhSlot()
    const proc = Bun.spawn(
      ["gh", "issue", "create", "--repo", repo, "--title", opts.title, "--body", body],
      {
        cwd,
        env: await githubEnvironment(["issue", "create", "--repo", repo], cwd),
        stdout: "pipe",
        stderr: "pipe",
      }
    )
    const [output, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    const fileRef = `${relativeFilePath(opts.filePath)}${opts.line != null ? `:${opts.line}` : ""}`

    if (proc.exitCode !== 0) {
      await handleCreateFailure({ repo, title: opts.title, body, stderr, cwd, fileRef })
      return
    }

    console.log(`  Issue filed: ${output.trim()}`)
    console.log(`  Repo: ${repo}`)
    console.log(`  File: ${fileRef}`)
  },
}
