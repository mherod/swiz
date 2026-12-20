import { debugLog } from "./debug.ts"
import { git, gitAttempt } from "./git-helpers.ts"
import {
  type IdentityOptions,
  type IdentityRunner,
  identityCommandOutput,
  runIdentityCommand,
} from "./github-identity.ts"
import { type GitRepoResolver, isGitRepoForHookPayload } from "./repository-capability.ts"

interface GitIdentity {
  name: string
  email: string
}

interface GitIdentityCheck {
  ok: boolean
  isGitRepo: boolean
  identity: GitIdentity
  problems: string[]
  /** False when git config could not be read at all, making the result inconclusive. */
  readable?: boolean
}

interface HeadCommitIdentityCheck extends GitIdentityCheck {
  head?: {
    author: GitIdentity
    committer: GitIdentity
  }
}

const PLACEHOLDER_NAMES = new Set([
  "test",
  "test user",
  "example",
  "example user",
  "fake",
  "fake user",
  "dummy",
  "dummy user",
  "unknown",
  "your name",
])

const PLACEHOLDER_EMAIL_RE = [
  /^test@/i,
  /@test\./i,
  /@example\./i,
  /\.invalid$/i,
  /^you@example\./i,
  /^user@example\./i,
  /^dummy@/i,
  /^fake@/i,
]

function normalize(value: string): string {
  return value.trim()
}

function normalizeEmail(value: string): string {
  return normalize(value).toLowerCase()
}

function isPlaceholderName(name: string): boolean {
  return PLACEHOLDER_NAMES.has(normalize(name).toLowerCase())
}

function isPlaceholderEmail(email: string): boolean {
  const normalized = normalizeEmail(email)
  return PLACEHOLDER_EMAIL_RE.some((pattern) => pattern.test(normalized))
}

function validateGitIdentity(identity: GitIdentity, label = "git config"): string[] {
  const problems: string[] = []
  const name = normalize(identity.name)
  const email = normalize(identity.email)

  if (!name) problems.push(`${label} user.name is missing`)
  else if (isPlaceholderName(name)) problems.push(`${label} user.name is a placeholder`)

  if (!email) problems.push(`${label} user.email is missing`)
  else if (!email.includes("@")) problems.push(`${label} user.email is not an email address`)
  else if (isPlaceholderEmail(email)) problems.push(`${label} user.email is a placeholder`)

  return problems
}

async function readGitIdentity(cwd: string): Promise<{ identity: GitIdentity; readable: boolean }> {
  const [name, email] = await Promise.all([
    gitAttempt(["config", "--get", "user.name"], cwd),
    gitAttempt(["config", "--get", "user.email"], cwd),
  ])
  return {
    identity: { name: normalize(name.stdout), email: normalize(email.stdout) },
    readable: name.ran && email.ran,
  }
}

export async function checkGitIdentity(
  cwd: string,
  input: object = {},
  resolveGitRepo?: GitRepoResolver
): Promise<GitIdentityCheck> {
  const repo = await isGitRepoForHookPayload(input, cwd, resolveGitRepo)
  if (!repo) {
    return { ok: true, isGitRepo: false, identity: { name: "", email: "" }, problems: [] }
  }

  const { identity, readable } = await readGitIdentity(cwd)
  if (!readable) {
    // git could not run here — an unusable cwd or a failed spawn, not absent configuration.
    // Reporting "user.name is missing" would block the caller over a condition it cannot fix
    // and that no config change resolves, so treat an unreadable config as inconclusive.
    debugLog("[git-identity] git config unreadable; skipping identity validation for", cwd)
    return { ok: true, isGitRepo: true, identity, problems: [], readable: false }
  }

  const problems = validateGitIdentity(identity)
  return { ok: problems.length === 0, isGitRepo: true, identity, problems, readable: true }
}

/** Check the configured author separately from repository access and signing. */
export async function commitIdentityProblem(
  globals: string[],
  cwd: string,
  input: object = {}
): Promise<string | null> {
  for (let i = 0; i < globals.length; i++) {
    const flag = globals[i]!
    if (["-C", "--git-dir", "--work-tree", "--namespace"].includes(flag)) {
      i++
      continue
    }
    const entry =
      flag === "-c" || flag === "--config-env"
        ? globals[++i]
        : flag.replace(/^(?:-c|--config-env=)/, "")
    if (/^user\.(?:name|email)=/i.test(entry ?? "")) {
      return (
        "BLOCKED: git commit cannot override user.name or user.email with `git -c`.\n\n" +
        "Use the repository or global git config identity for commits, then retry without per-command author overrides."
      )
    }
  }
  const result = await checkGitIdentity(cwd, input)
  if (!result.isGitRepo || result.ok) return null
  return (
    "BLOCKED: git commit author identity is not valid.\n\n" +
    `Problems:\n${result.problems.map((problem) => `  - ${problem}`).join("\n")}\n\n` +
    "Fix the repository or global git config user.name/user.email, then retry the commit."
  )
}

function identitiesMatch(left: GitIdentity, right: GitIdentity): boolean {
  return (
    normalize(left.name) === normalize(right.name) &&
    normalizeEmail(left.email) === normalizeEmail(right.email)
  )
}

function parseHeadIdentity(raw: string): HeadCommitIdentityCheck["head"] | null {
  const [authorName, authorEmail, committerName, committerEmail] = raw.split("\0")
  if (!authorName || !authorEmail || !committerName || !committerEmail) return null
  return {
    author: { name: normalize(authorName), email: normalize(authorEmail) },
    committer: { name: normalize(committerName), email: normalize(committerEmail) },
  }
}

async function effectiveIdentity(
  options: IdentityOptions,
  kind: "AUTHOR" | "COMMITTER",
  run: IdentityRunner
): Promise<GitIdentity> {
  const result = await run(["git", ...(options.gitArgs ?? []), "var", `GIT_${kind}_IDENT`], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  const match = identityCommandOutput(
    result,
    `Read effective Git ${kind.toLowerCase()} identity`
  ).match(/^(.*?) <([^<>]+)> \d+ [+-]\d+$/)
  if (!match) throw new Error(`Effective Git ${kind.toLowerCase()} identity could not be read`)
  return { name: normalize(match[1]!), email: normalizeEmail(match[2]!) }
}

async function createdCommitMetadata(
  options: IdentityOptions,
  sha: string,
  run: IdentityRunner
): Promise<NonNullable<HeadCommitIdentityCheck["head"]>> {
  const result = await run(
    ["git", ...(options.gitArgs ?? []), "log", "-1", "--format=%an%x00%ae%x00%cn%x00%ce", sha],
    {
      cwd: options.cwd,
      env: options.env ?? process.env,
      signal: options.signal,
    }
  )
  const head = parseHeadIdentity(identityCommandOutput(result, "Read created commit identity"))
  if (!head) throw new Error("Created commit identity could not be read")
  return head
}

/** Validate the immutable result with the same -C, -c and environment as the actual commit. */
export async function checkCreatedCommitIdentity(
  options: IdentityOptions,
  sha: string,
  preserveAuthor = false,
  run: IdentityRunner = runIdentityCommand
): Promise<HeadCommitIdentityCheck> {
  if (!/^[a-f0-9]{7,64}$/i.test(sha)) throw new Error("An exact created commit SHA is required")
  const [identity, author, head] = await Promise.all([
    effectiveIdentity(options, "COMMITTER", run),
    preserveAuthor ? Promise.resolve(null) : effectiveIdentity(options, "AUTHOR", run),
    createdCommitMetadata(options, sha, run),
  ])
  const problems = [
    ...validateGitIdentity(identity, "effective committer"),
    ...validateGitIdentity(head.author, "commit author"),
    ...validateGitIdentity(head.committer, "commit committer"),
  ]
  if (!identitiesMatch(head.committer, identity))
    problems.push("Commit committer does not match the command's effective Git identity")
  if (author && !identitiesMatch(head.author, author))
    problems.push("Commit author does not match the command's effective Git identity")
  return { ok: !problems.length, isGitRepo: true, identity, head, problems, readable: true }
}

export async function checkHeadCommitIdentity(
  cwd: string,
  input: object = {},
  resolveGitRepo?: GitRepoResolver
): Promise<HeadCommitIdentityCheck> {
  const config = await checkGitIdentity(cwd, input, resolveGitRepo)
  if (!config.isGitRepo) return { ...config, ok: true }

  const raw = await git(["log", "-1", "--format=%an%x00%ae%x00%cn%x00%ce", "HEAD"], cwd)
  const head = parseHeadIdentity(raw)
  if (!head) return { ...config, ok: false, problems: ["HEAD commit identity could not be read"] }

  const problems = [
    ...config.problems,
    ...validateGitIdentity(head.author, "HEAD author"),
    ...validateGitIdentity(head.committer, "HEAD committer"),
  ]

  if (!identitiesMatch(head.author, config.identity)) {
    problems.push("HEAD author does not match git config user.name/user.email")
  }
  if (!identitiesMatch(head.committer, config.identity)) {
    problems.push("HEAD committer does not match git config user.name/user.email")
  }

  return { ...config, head, ok: problems.length === 0, problems }
}
