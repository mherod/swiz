/** Local preflight shared by direct Git, the sourced shim and Swiz delivery. */
import { defaultRemote } from "../github-git-transport.ts"
import {
  type EffectiveSwizSettings,
  getEffectiveSwizSettings,
  readProjectSettings,
  readSwizSettings,
} from "../settings.ts"
import { pushArguments, pushDestination } from "./git-push-target.ts"
import { spawnWithTimeout } from "./process-utils.ts"

type Run = (args: string[], stdin?: string) => Promise<string>
interface Range {
  source: string
  base?: string
  revisions: string[]
}
export interface PushInspection {
  denial?: string
  warnings: string[]
  source?: string
}
export interface PushInspectionOptions {
  spawn?: typeof spawnWithTimeout
  settings?: EffectiveSwizSettings
  allowedPaths?: string[]
}

function gitReader(cwd: string, spawn: typeof spawnWithTimeout): Run {
  return async (args, stdin) => {
    const result = await spawn(["git", ...args], { cwd, stdin, timeoutMs: 10000 })
    if (result.exitCode === 0) return result.stdout
    // A first push has no tracking ref. Git exits 1 for an absent config key or ref.
    if (result.exitCode === 1 && ["config", "rev-parse", "symbolic-ref"].includes(args[0]!))
      return ""
    if (result.stderr.includes("not a git repository")) return ""
    throw new Error(
      `Git could not inspect outgoing history (${args[0]}). Check the remote and refspec before retrying.`
    )
  }
}

async function resolveRef(run: Run, ref: string): Promise<string> {
  return (
    await run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])
  ).trim()
}

async function defaultRefspec(run: Run, remote: string, branch: string): Promise<string[]> {
  const configured = await run(["config", "--get-all", `remote.${remote}.push`])
  if (configured.trim()) return configured.trim().split("\n")
  const mode = (await run(["config", "--get", "push.default"])).trim()
  if (mode === "matching") return [":"]
  if (mode === "upstream" || mode === "tracking") {
    const merge = (await run(["config", "--get", `branch.${branch}.merge`])).trim()
    if (merge) return [`HEAD:${merge}`]
  }
  return ["HEAD"]
}

async function rangeFor(
  run: Run,
  remote: string,
  spec: string,
  branch: string
): Promise<Range | null> {
  const ref = spec.replace(/^\+/, "")
  const name = ref.split(":")[0]!
  if (!name) return null
  const source = await resolveRef(run, name)
  if (!source) return null
  const destination = pushDestination(ref)
  const target = destination === "HEAD" ? branch : destination
  const tracking = `refs/remotes/${remote}/${target}`
  const base = await resolveRef(run, tracking)
  return {
    source,
    base,
    revisions: base ? [`${base}..${source}`] : [source, "--not", `--remotes=${remote}`],
  }
}

async function localRefs(run: Run, prefix: string) {
  return (await run(["for-each-ref", "--format=%(refname)", "--", prefix]))
    .split("\n")
    .filter(Boolean)
}

async function expandRefspec(run: Run, remote: string, spec: string): Promise<string[]> {
  if (spec === ":" || spec === "+:") {
    const prefix = `refs/remotes/${remote}/`
    const tracked = new Set((await localRefs(run, prefix)).map((ref) => ref.slice(prefix.length)))
    return (await localRefs(run, "refs/heads/")).filter((ref) => tracked.has(pushDestination(ref)))
  }
  if (!spec.includes("*")) return [spec]
  const [source, destination] = spec.replace(/^\+/, "").split(":")
  const [prefix, suffix] = source!.split("*")
  const refs = await localRefs(run, prefix || "refs/")
  return refs
    .filter((ref) => ref.startsWith(prefix!) && ref.endsWith(suffix ?? ""))
    .map((ref) => {
      const wildcard = ref.slice(prefix!.length, ref.length - (suffix?.length ?? 0))
      return destination ? `${ref}:${destination.replace("*", wildcard)}` : ref
    })
}

async function pushSpecs(
  run: Run,
  remote: string,
  branch: string,
  parsed: ReturnType<typeof pushArguments>
) {
  const specs = [...parsed.refs]
  if (parsed.flags.includes("--mirror")) specs.push("refs/*")
  if (parsed.flags.some((flag) => ["--all", "--branches"].includes(flag)))
    specs.push("refs/heads/*")
  if (parsed.flags.includes("--tags")) specs.push("refs/tags/*")
  if (!specs.length) specs.push(...(await defaultRefspec(run, remote, branch)))
  const expanded = await Promise.all(specs.map((spec) => expandRefspec(run, remote, spec)))
  return new Set(expanded.flat())
}

async function outgoingRanges(
  run: Run,
  cwd: string,
  parsed: ReturnType<typeof pushArguments>
): Promise<Range[]> {
  const remote = parsed.remote ?? (await defaultRemote({ command: "push", args: [] }, { cwd }))
  const branch = (await run(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim()
  const specs = await pushSpecs(run, remote, branch, parsed)
  const ranges: Range[] = []
  for (const spec of specs) {
    const range = await rangeFor(run, remote, spec, branch)
    if (range) ranges.push(range)
  }
  return ranges
}

const PEM_HEADER = /-----BEGIN\s+(?:RSA |EC |DSA |OPENSSH |)PRIVATE KEY-----/
const API_KEY_PREFIXES = new RegExp(
  [
    "sk-live-[A-Za-z0-9]{20,}",
    "sk-proj-[A-Za-z0-9]{20,}",
    "ghp_[A-Za-z0-9]{36,}",
    "gho_[A-Za-z0-9]{36,}",
    "ghs_[A-Za-z0-9]{36,}",
    "AKIA[0-9A-Z]{16}",
  ].join("|")
)

function looksSensitive(line: string): boolean {
  return PEM_HEADER.test(line) || API_KEY_PREFIXES.test(line)
}

async function subjectProblem(run: Run, revisions: string[]): Promise<string | undefined> {
  const log = await run(["log", "--no-show-signature", "--format=%s", ...revisions, "--"])
  const temporary = log
    .split("\n")
    .filter((subject) => /^(?:wip(?:[:\s]|$)|fixup!|squash!)/i.test(subject))
  if (!temporary.length) return
  const safe = temporary.map((line) => (looksSensitive(line) ? "[redacted subject]" : line))
  return `Push blocked. Outgoing commits contain temporary subjects.\n${safe.join("\n")}\nOnly rewrite your own unpublished commits with authorization. Use an interactive rebase to reword WIP subjects and fold fixups into their intended commits.`
}

async function historyProblem(run: Run, range: Range, force: boolean): Promise<string | undefined> {
  if (!force && range.base) {
    const count = Number(await run(["rev-list", "--count", `${range.source}..${range.base}`]))
    if (count > 0)
      return `Remote is ahead by ${count} commit${count === 1 ? "" : "s"}. Inspect git status --short --branch and leave peer files untouched. Once the checkout is clean and the upstream verified, use git pull --rebase --no-autostash.`
  }
  return await subjectProblem(run, range.revisions)
}

function globToRegex(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\u2B1B")
      .replace(/\*/g, "[^/]*")
      .replace(/\u2B1B/g, ".*")
      .replace(/\?/g, "[^/]")}$`
  )
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.floor(bytes / 1024)} KB`
}

const SHOW_CHANGES = [
  "log",
  "--no-show-signature",
  "--format=",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--diff-merges=first-parent",
  "--diff-filter=AMT",
]

/** Walk all outgoing commits, including files added and then removed before the tip. */
async function changedBlobs(
  run: Run,
  revisions: string[],
  allowed: RegExp[]
): Promise<Map<string, Set<string>>> {
  const raw = await run([...SHOW_CHANGES, "--raw", "-z", "--no-abbrev", ...revisions, "--"])
  const records = raw.split("\0")
  const paths = new Map<string, Set<string>>()
  for (let i = 0; i + 1 < records.length; i += 2) {
    const [, mode, , oid] = records[i]!.trim().split(" ")
    const path = records[i + 1]!
    if (!oid || mode === "160000" || allowed.some((pattern) => pattern.test(path))) continue
    const values = paths.get(oid) ?? new Set<string>()
    values.add(path)
    paths.set(oid, values)
  }
  return paths
}

async function inspectSizes(
  run: Run,
  paths: Map<string, Set<string>>,
  settings: EffectiveSwizSettings
): Promise<PushInspection> {
  const warnings: string[] = []
  if (!paths.size) return { warnings }
  const sizes = await run(
    ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
    `${[...paths.keys()].join("\n")}\n`
  )
  const blocked: string[] = []
  for (const row of sizes.trim().split("\n")) {
    const [oid, value] = row.split(" ")
    const size = Number(value)
    if (!Number.isFinite(size)) throw new Error("Could not verify the size of an outgoing file.")
    for (const path of paths.get(oid!) ?? []) {
      const label = `${formatSize(size)} — ${path}`
      if (size >= settings.largeFileSizeBlockKb * 1024) blocked.push(label)
      else if (size >= settings.largeFileSizeKb * 1024)
        warnings.push(`Large file advisory (>${settings.largeFileSizeKb} KB): ${label}`)
    }
  }
  if (!blocked.length) return { warnings }
  return {
    warnings,
    denial: `Large file(s) in outgoing batch exceed the ${settings.largeFileSizeBlockKb} KB block threshold.\n${blocked.join("\n")}\nInspect git log @{upstream}..HEAD --stat for a tracked branch. Add generated files to .gitignore or use the project's large-file storage. With authorization, correct all affected outgoing commits before /push.`,
  }
}

async function inspectChanges(
  run: Run,
  revisions: string[],
  settings: EffectiveSwizSettings,
  allowed: RegExp[]
): Promise<PushInspection> {
  const sizes = await inspectSizes(run, await changedBlobs(run, revisions, allowed), settings)
  if (sizes.denial || settings.skipSecretScan) return sizes
  const diff = await run([...SHOW_CHANGES, "-p", "--unified=0", ...revisions, "--"])
  if (diff.split("\n").some((line) => line.startsWith("+") && looksSensitive(line))) {
    return {
      warnings: [],
      denial:
        "Potential secret or credential detected in outgoing diff. Push blocked. Rotate exposed credentials and remove them from every affected outgoing commit before retrying.",
    }
  }
  return sizes
}

async function scanSettings(cwd: string, options: PushInspectionOptions) {
  const project = options.allowedPaths === undefined ? await readProjectSettings(cwd) : null
  const settings =
    options.settings ?? getEffectiveSwizSettings(await readSwizSettings(), null, project)
  const allowed = (options.allowedPaths ?? project?.largeFileAllowPatterns ?? []).map(globToRegex)
  return { settings, allowed }
}

async function inspect(
  cwd: string,
  args: string[],
  options: PushInspectionOptions
): Promise<PushInspection> {
  const parsed = pushArguments(args)
  if (parsed.deletion) return { warnings: [] }
  const run = gitReader(cwd, options.spawn ?? spawnWithTimeout)
  const ranges = await outgoingRanges(run, cwd, parsed)
  const { settings, allowed } = await scanSettings(cwd, options)
  const warnings = new Set<string>()
  for (const range of ranges) {
    const denial = await historyProblem(run, range, parsed.force)
    if (denial) return { denial, warnings: [] }
    const files = await inspectChanges(run, range.revisions, settings, allowed)
    if (files.denial) return files
    for (const warning of files.warnings) warnings.add(warning)
  }
  return { warnings: [...warnings], source: ranges[0]?.source }
}

export async function inspectOutgoingPush(
  cwd: string,
  args: string[],
  options: PushInspectionOptions = {}
): Promise<PushInspection> {
  try {
    return await inspect(cwd, args, options)
  } catch (error) {
    return {
      denial: error instanceof Error ? error.message : "Could not verify outgoing Git history.",
      warnings: [],
    }
  }
}
