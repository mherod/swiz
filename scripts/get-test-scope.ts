import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { preProcessFile } from "typescript"

/**
 * Script to determine which tests to run pre-push, mirroring CI logic.
 * Pre-push reads Git's ref updates. CI compares its base with HEAD.
 */

function getGitOutput(args: string[]): string {
  const proc = spawnSync("git", args, { encoding: "utf8", timeout: 20_000 })
  if (proc.status !== 0) return ""
  return args.includes("-z") ? proc.stdout : proc.stdout.trim()
}

function resolveBase(): string {
  // CI passes its base sha explicitly via CI_BASE so we honor the event
  // context (previous push head for `push`, PR base for `pull_request`).
  // The raw zero-sha that GitHub sends for brand-new branches is treated
  // the same as "no base" so we drop through to the local fallbacks.
  const envBase = process.env.CI_BASE
  if (
    envBase &&
    envBase.trim() !== "" &&
    envBase !== "0000000000000000000000000000000000000000" &&
    getGitOutput(["rev-parse", "--verify", `${envBase}^{commit}`]) !== ""
  ) {
    return envBase
  }
  // If we have origin/main, use it as the base
  const hasOriginMain = getGitOutput(["rev-parse", "--verify", "origin/main"])
  if (hasOriginMain) {
    return "origin/main"
  }
  // Fallback to a few commits back
  return "HEAD~4"
}

function pushRange(line: string): [string, string] {
  const [source, local, destination, remote, extra] = line.split(" ")
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
  if (!source || !destination || !local || !remote || extra !== undefined) {
    throw new Error("Malformed Git pre-push ref update")
  }
  if (local.length !== remote.length || !oid.test(local) || !oid.test(remote)) {
    throw new Error("Invalid Git pre-push object ID")
  }
  return [local, remote]
}

/** null means we cannot narrow the suite. An empty list means no changed paths. */
function pushedFiles(updates: string): string[] | null {
  const files = new Set<string>()
  for (const line of updates.split("\n").filter(Boolean)) {
    const [local, remote] = pushRange(line)
    if (/^0+$/.test(local)) continue // deletion
    const base = /^0+$/.test(remote) ? getGitOutput(["merge-base", "origin/main", local]) : remote
    if (!base) return null
    const args = ["diff", "--name-only", "-z", "--no-renames", base, local, "--"]
    const diff = spawnSync("git", args, {
      encoding: "utf8",
      timeout: 20_000,
    })
    if (diff.status !== 0) return null
    for (const file of diff.stdout.split("\0")) {
      if (file) files.add(file)
    }
  }
  return [...files]
}

const args = process.argv.slice(2).filter(Boolean)
const prePush = args.length === 1 && args[0] === "--pre-push"

function explicitOrCiFiles(): string[] {
  if (args.length) return args
  return getGitOutput(["diff", "--name-only", resolveBase(), "HEAD"]).split("\n").filter(Boolean)
}

const changes = prePush ? pushedFiles(await Bun.stdin.text()) : explicitOrCiFiles()
const changedFiles = changes ?? []

const testFiles = new Set<string>()
// Edits and actual import paths override the exclusions for name-based matches.
const requiredTests = new Set<string>()
const invariantTests = new Set<string>()
const changedSources = new Set<string>()
const TEST_SUFFIXES = [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"]

function isTestFile(file: string): boolean {
  return TEST_SUFFIXES.some((suffix) => file.endsWith(suffix))
}

/** Include the implementation modules between a test and the changed source. */
function listModules(): string[] {
  const options = { cwd: process.cwd(), onlyFiles: true }
  return [
    ...new Bun.Glob("*.{ts,tsx}").scanSync(options),
    ...new Bun.Glob("{src,hooks,scripts}/**/*.{ts,tsx}").scanSync(options),
  ]
    .filter((file) => !file.split("/").includes("node_modules"))
    .sort()
}

function resolveImport(file: string, specifier: string, modules: Set<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const path = resolve(dirname(file), specifier)
  const candidates = [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`]
  return candidates.find((candidate) => modules.has(candidate))
}

/** Discover repository checks in the same pass as importers. Docs and test edits need no graph. */
async function findAffectedTests(sources: Set<string>): Promise<void> {
  const files = listModules()
  // Deleted sources can still have live importers.
  const modules = new Set([...sources, ...files.map((file) => resolve(file))])
  const importers = new Map<string, Set<string>>()
  for (const file of files) {
    const test = isTestFile(file)
    if (!test && sources.size === 0) continue
    const source = await Bun.file(file).text()
    if (test && /^[ \t]*\/\/[ \t]*REPO_INVARIANT_TEST:[ \t]*\S/m.test(source)) {
      invariantTests.add(file)
    }
    if (sources.size === 0) continue
    const imports = preProcessFile(source, true, true).importedFiles
    for (const { fileName } of imports) {
      const dependency = resolveImport(file, fileName, modules)
      if (!dependency) continue
      const parents = importers.get(dependency) ?? new Set<string>()
      parents.add(file)
      importers.set(dependency, parents)
    }
  }

  addImportingTests(sources, importers)
}

/** Walk the reverse import graph from changed sources to the tests that exercise them. */
function addImportingTests(sources: Set<string>, importers: Map<string, Set<string>>): void {
  // Set iteration visits newly added modules exactly once, including in cycles.
  const affected = new Set(sources)
  for (const dependency of affected) {
    for (const file of importers.get(dependency) ?? []) {
      if (isTestFile(file)) requiredTests.add(file)
      affected.add(resolve(file))
    }
  }
}

/**
 * Locate test files associated with a sub-module entry by walking up to its
 * parent directory and looking for a `<parent-dir>.test.ts` (and any siblings
 * matching `<parent-dir>*.test.ts`). This is the convention for hook bundles
 * like `hooks/stop-personal-repo-issues/issues.ts` whose tests live at
 * `hooks/stop-personal-repo-issues.test.ts` and
 * `hooks/stop-personal-repo-issues-e2e.test.ts`. Without this lookup the
 * sibling-only check returns nothing and the pre-push test step falls back
 * to its multi-thousand-file safe-subset path, which is the source of every
 * concurrent-mode flake we have hit on push.
 */
function findParentBundleTests(file: string): string[] {
  const parentDir = dirname(file) // hooks/stop-personal-repo-issues
  const grandparent = dirname(parentDir) // hooks
  const bundleName = basename(parentDir) // stop-personal-repo-issues
  if (!bundleName || bundleName === "." || bundleName === "/") return []

  const found: string[] = []
  try {
    for (const entry of readdirSync(grandparent)) {
      if (entry.startsWith(bundleName) && isTestFile(entry)) {
        found.push(join(grandparent, entry))
      }
    }
  } catch {
    // Non-fatal: missing grandparent directory just means no parent bundle tests.
  }
  return found
}

// Explicit source→test mappings for files whose test names don't match the
// standard sibling convention (e.g. governance bundle → thin-wrapper tests).
const TEST_ALIASES: Record<string, string[]> = {
  "scripts/install-git-hooks.ts": ["src/git-hooks-prepare.test.ts"],
  "scripts/git-hooks.sh": [
    "src/git-hooks.test.ts",
    "src/git-hooks-prepare.test.ts",
    "src/commitlint-runtime.test.ts",
  ],
  "hooks/pretooluse-task-governance.ts": [
    "hooks/pretooluse-enforce-taskupdate.test.ts",
    "src/pretooluse-require-tasks.test.ts",
  ],
}

for (const file of changedFiles) {
  if (file.includes("node_modules/")) continue

  if (isTestFile(file)) {
    if (existsSync(file)) requiredTests.add(file)
    continue
  }
  // 0) Explicit alias mapping for non-standard source→test associations
  const aliases = TEST_ALIASES[file]
  if (aliases) {
    for (const alias of aliases) {
      if (existsSync(alias)) testFiles.add(alias)
    }
  }
  if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue
  changedSources.add(resolve(file))

  // 1) Sibling test file: src/foo.ts → src/foo.test.ts
  const baseName = file.replace(/\.tsx?$/, "")
  for (const ext of TEST_SUFFIXES) {
    const testCandidate = baseName + ext
    if (existsSync(testCandidate)) {
      testFiles.add(testCandidate)
    }
  }

  // 2) Parent-bundle test files: hooks/foo/bar.ts → hooks/foo.test.ts,
  //    hooks/foo-e2e.test.ts, etc. The grandparent directory listing finds
  //    every test file whose basename starts with the parent dir name.
  for (const t of findParentBundleTests(file)) {
    testFiles.add(t)
  }
}

// Slow or flaky suites have a separate scheduled CI run.
const SKIP_PATTERNS = [
  "stop-auto-continue",
  "commands/dispatch.test",
  "commands/dispatch-formats.test",
  "commands/cleanup.test",
  "commands/skill.test",
  "commands/status.test",
  "stop-personal-repo-issues-e2e",
  "stop-secret-scanner",
  "commands/state.test",
  "commands/doctor.test",
  "positive-path-integration",
  "commands/manage.test",
  "commands/tasks.test",
  "commands/issue.test",
  "transcript-session-gemini",
  "commands/settings.test",
  "commands/ci-wait.test",
  "commands/daemon.test",
  "commands/memory.test",
  "commands/reflect.test",
  "commands/usage.test",
  "commands/idea.test",
  "scripts/get-test-scope",
]

if (args.includes("--excluded")) {
  process.stdout.write(
    listModules()
      .filter(isTestFile)
      .filter((f) => SKIP_PATTERNS.some((p) => f.includes(p)))
      .join(" ")
  )
  process.exit(0)
}

// Dependencies, the runner and preloads can affect any suite, including
// runtime imports such as the TypeScript parser used by scripted edit detection.
const suiteInfrastructure = new Set([
  "package.json",
  "bun.lock",
  "scripts/run-test-batches.ts",
  "bunfig.toml",
  "src/utils/test-preload.ts",
  ".github/workflows/ci.yml",
])
const fullSuite = changedFiles.some((file) => suiteInfrastructure.has(file))
if (fullSuite && !prePush) process.exit(0)

if (!fullSuite && changedFiles.length) await findAffectedTests(changedSources)

for (const file of testFiles) {
  if (!SKIP_PATTERNS.some((pattern) => file.includes(pattern))) requiredTests.add(file)
}
// A marked suite might also be changed or import a changed module. Count it only once,
// outside the ordinary test limit, in both CI and pre-push.
for (const file of invariantTests) requiredTests.delete(file)
const broad = fullSuite || changes === null || requiredTests.size > 30
const targeted = [...requiredTests].sort().concat([...invariantTests])

function broadPushTests(): string[] {
  // Only run tracked tests on a broad push. Untracked work may belong to another session.
  const files = getGitOutput(["ls-files", "-z", "--", "*.test.ts"]).split("\0")
  const excluded = SKIP_PATTERNS.filter((pattern) => pattern !== "scripts/get-test-scope")
  return files.filter(
    (file) =>
      file &&
      existsSync(file) &&
      !file.includes(".fuzz.test") &&
      !excluded.some((pattern) => file.includes(pattern))
  )
}

if (prePush) {
  // Keep one path per line for the Git hook. The existing CI output stays space-separated.
  const tests = broad ? broadPushTests() : targeted
  if (broad && !tests.length) throw new Error("Cannot determine pre-push test suite")
  if (tests.some((file) => file.includes("\n"))) throw new Error("Unexpected newline in test path")
  process.stdout.write(tests.length ? tests.join("\n") : "no-tests-affected")
} else if (!broad && changedFiles.length) {
  // Empty stdout still requests the full suite when the diff is unknown (#680).
  process.stdout.write(targeted.length ? targeted.join(" ") : "no-tests-affected")
}
