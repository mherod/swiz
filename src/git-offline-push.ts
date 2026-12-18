import { z } from "zod"
import { OFFLINE_SIGNERS, signingGit, verifyOfflineCommit } from "./git-offline-signing.ts"
import { verifyUploadedCommitSignatures } from "./git-signing.ts"
import {
  githubIdentities,
  githubRemoteHost,
  type IdentityOptions,
  identityCommandOutput,
} from "./github-identity.ts"
import { isGithubIncidentError } from "./github-incident.ts"

const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/
const zero = /^0+$/
const signerSchema = z.tuple([z.string().regex(/^[^\s<>@]+@[^\s<>@]+$/), z.string().min(1)])

function refUpdates(input: string) {
  const tips = new Set<string>()
  const previous = new Set<string>()
  let createsRef = false
  for (const line of input.trim().split("\n").filter(Boolean)) {
    const parts = line.split(/\s+/)
    const [, local = "", , remote = ""] = parts
    if (parts.length !== 4 || !oid.test(local) || !oid.test(remote))
      throw new Error("Git supplied an invalid pre-push ref update.")
    if (zero.test(local)) continue
    tips.add(local)
    if (zero.test(remote)) createsRef = true
    else previous.add(remote)
  }
  return { tips, previous, createsRef }
}

async function publishedBoundaries(
  options: IdentityOptions,
  url: string,
  updates: ReturnType<typeof refUpdates>
) {
  const previous = new Set(updates.previous)
  if (updates.createsRef) {
    const remote = await signingGit(options, ["ls-remote", "--refs", "--", url])
    for (const line of identityCommandOutput(
      remote,
      "Read published refs before pushing a new ref"
    ).split("\n")) {
      const sha = line.split("\t")[0]!
      if (oid.test(sha)) previous.add(sha)
    }
  }
  if (!previous.size) return []
  const locallyAvailable = await signingGit(
    options,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    `${[...previous].join("\n")}\n`
  )
  return identityCommandOutput(locallyAvailable, "Check published commit objects")
    .split("\n")
    .filter((row) => row.endsWith(" commit"))
    .map((row) => `^${row.split(" ")[0]}`)
}

async function outgoingCommits(
  url: string,
  updates: ReturnType<typeof refUpdates>,
  options: IdentityOptions
) {
  const excluded = await publishedBoundaries(options, url, updates)
  const refs = `${[...updates.tips, ...excluded].join("\n")}\n`
  const result = await signingGit(
    options,
    ["log", "--no-show-signature", "--format=%H%x09%ce", "--stdin"],
    refs
  )
  const byEmail = new Map<string, string[]>()
  for (const line of identityCommandOutput(result, "Enumerate outgoing commits")
    .split("\n")
    .filter(Boolean)) {
    const [sha, email] = line.split("\t")
    if (!sha || !email || !oid.test(sha)) throw new Error("Cannot identify an outgoing commit.")
    const key = email.toLowerCase()
    const group = byEmail.get(key) ?? []
    group.push(sha)
    byEmail.set(key, group)
  }
  return byEmail
}

/** Called by Git itself with its immutable source/destination object IDs, including tags and forced updates. */
export async function verifyOfflinePush(
  url: string,
  input: string,
  options: IdentityOptions
): Promise<boolean> {
  const updates = refUpdates(input)
  if (!updates.tips.size) return false
  const enrolled = await signingGit(options, ["config", "--local", "--get-all", OFFLINE_SIGNERS])
  const signers = identityCommandOutput(enrolled, "Read repository offline signing identities")
    .split("\n")
    .map((item) => signerSchema.parse(JSON.parse(item)))
  const commits = await outgoingCommits(url, updates, options)
  const destination = await githubRemoteHost(url, options)
  let deferred = false
  for (const [email, host] of signers) {
    const shas = commits.get(email)
    if (!shas) continue
    const scoped = {
      ...options,
      refresh: true,
      signing: true,
      env: {
        ...(options.env ?? process.env),
        GH_REPO: undefined,
        GIT_COMMITTER_EMAIL: email,
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    }
    try {
      const account = await githubIdentities.resolve(["--hostname", destination ?? host], scoped)
      await verifyUploadedCommitSignatures(account, scoped, shas)
    } catch (error) {
      if (!isGithubIncidentError(error)) throw error
      for (const sha of shas) await verifyOfflineCommit(scoped, sha)
      deferred = true
    }
  }
  return deferred
}

if (import.meta.main) {
  const url = process.argv[3]
  void (async () => {
    if (!url) throw new Error("Expected Git's pre-push destination URL.")
    if (await verifyOfflinePush(url, await Bun.stdin.text(), { cwd: process.cwd() }))
      process.stderr.write(
        "GitHub API verification is unavailable; outgoing signatures verified locally. GitHub account and uploaded-key verification is deferred.\n"
      )
  })().catch((error: Error) => {
    process.stderr.write(`Push blocked: ${error.message}\n`)
    process.exitCode = 1
  })
}
