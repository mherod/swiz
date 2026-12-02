/** Read-only dependency-copy preflight and evidence-based setup recovery advice. */
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { packageInstall, type ShellInvocation, shellInvocations } from "./dependency-commands.ts"

const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "package-lock.json",
  "npm-shrinkwrap.json",
]
const INPUT_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "resolutions",
  "packageManager",
]
const MAX_INPUT_BYTES = 8 * 1024 * 1024

export interface DependencyCopy {
  source: string
  destination: string
}

function literalPath(value: string, cwd: string, changedDirectory: boolean): string | null {
  if (!value || /[$`*?{}~]/.test(value)) return null
  if (changedDirectory && !isAbsolute(value)) return null
  return resolve(cwd, value)
}

/** Only inspect directory-to-directory copies with unambiguous literal paths. */
export function dependencyCopies(command: string, cwd: string): DependencyCopy[] {
  const invocations = shellInvocations(command)
  const changedDirectory =
    invocations.some(({ args }) => ["cd", "pushd"].includes(args[0] ?? "")) ||
    /\benv\b[^\n;]*(?:\s-C\b|\s--chdir(?:\s|=))/.test(command)
  return invocations.flatMap(({ args }) => {
    if (basename(args[0] ?? "") !== "ditto") return []
    if (args.some((arg) => ["-c", "-x", "-k", "--help", "--version"].includes(arg))) return []
    const paths = args.slice(1).filter((arg) => !arg.startsWith("-"))
    if (paths.length !== 2) return []
    const source = literalPath(paths[0]!, cwd, changedDirectory)
    const destination = literalPath(paths[1]!, cwd, changedDirectory)
    if (
      !source ||
      !destination ||
      basename(source) !== "node_modules" ||
      basename(destination) !== "node_modules"
    )
      return []
    return [{ source, destination }]
  })
}

async function readInput(path: string): Promise<string | null> {
  try {
    const file = Bun.file(path)
    if (!(await file.exists()) || file.size > MAX_INPUT_BYTES) return null
    return Buffer.from(await file.arrayBuffer()).toString("base64")
  } catch {
    return null
  }
}

async function nearestLocks(start: string): Promise<Map<string, string>> {
  let dir = start
  for (let depth = 0; depth < 20; depth++) {
    const values = await Promise.all(
      LOCKFILES.map(async (name) => [name, await readInput(join(dir, name))] as const)
    )
    const found = new Map(
      values.filter((entry): entry is readonly [string, string] => entry[1] !== null)
    )
    if (found.size) return found
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return new Map()
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stableValue(item)])
    )
  return value
}

async function dependencyManifest(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const file = Bun.file(join(dir, "package.json"))
    if (file.size > MAX_INPUT_BYTES) return null
    const manifest: unknown = await file.json()
    return manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Unknown inputs remain unknown; deny only differences actually read from both checkouts. */
function manifestMismatches(
  source: Record<string, unknown> | null,
  destination: Record<string, unknown> | null
): string[] {
  if (!source || !destination) return []
  return INPUT_FIELDS.filter((field) => {
    if (field === "packageManager" && (!source[field] || !destination[field])) return false
    return (
      JSON.stringify(stableValue(source[field] ?? {})) !==
      JSON.stringify(stableValue(destination[field] ?? {}))
    )
  }).map((field) => `package.json ${field} differs`)
}

export async function dependencyCopyMismatches(copy: DependencyCopy): Promise<string[]> {
  const source = dirname(copy.source)
  const destination = dirname(copy.destination)
  const [sourceLocks, destinationLocks, sourceManifest, destinationManifest] = await Promise.all([
    nearestLocks(source),
    nearestLocks(destination),
    dependencyManifest(source),
    dependencyManifest(destination),
  ])
  const mismatches: string[] = []
  const common = [...sourceLocks.keys()].filter((name) => destinationLocks.has(name))
  if (sourceLocks.size && destinationLocks.size && !common.length)
    mismatches.push("the checkouts use different lockfile formats")
  for (const name of common)
    if (sourceLocks.get(name) !== destinationLocks.get(name)) mismatches.push(`${name} differs`)
  mismatches.push(...manifestMismatches(sourceManifest, destinationManifest))
  return mismatches
}

export const COPY_RECOVERY =
  "Use a checkout with matching lockfile, dependency manifests, package-manager/runtime versions and platform. Copy whole node_modules directory trees with ditto; copying individual symlinks can dereference them. Verify workspace links resolve inside the destination, then run the project's normal frozen offline relink against its existing store if required. Preserve lifecycle scripts and Git hooks."

export const OFFLINE_INSTALL_FIRST =
  "Prefer offline installs or ditto first: use the project's pinned package manager with strict offline mode and its original lockfile constraints, or reuse compatible dependencies from an existing worktree checkout with ditto. Check the existing store and registry-specific metadata cache before fetching. --prefer-offline and --frozen-lockfile alone can still access the network. If these methods cannot supply the required dependencies, use an already-authorized command-scoped registry; do not repeat an offline attempt whose missing inputs have not changed."

/** Advice also reaches allowed online installs, before any registry access. */
export function dependencyInstallPreflightAdvice(command: string): string[] {
  const online = shellInvocations(command).some((invocation) => {
    const install = packageInstall(invocation)
    return install && !install.offline && install.explicitRegistry
  })
  return online ? [OFFLINE_INSTALL_FIRST, COPY_RECOVERY] : []
}

function dependencyInvocation(invocation: ShellInvocation): boolean {
  if (packageInstall(invocation)) return true
  const [exe, ...args] = invocation.args
  const name = basename(exe ?? "")
  if (
    ["node", "bun"].includes(name) &&
    args.some((arg) => /(?:husky|lefthook|node-gyp|next|swc)[/\\]/.test(arg))
  )
    return true
  if (["npm", "pnpm", "yarn", "bun", "corepack"].includes(name))
    return args.some((arg) =>
      ["run", "exec", "dlx", "rebuild", "prepare", "build", "dev", "test"].includes(arg)
    )
  if (["next", "vite", "vitest", "husky", "lefthook", "node-gyp"].includes(name))
    return !args.includes("--help") && !args.includes("--version")
  return name === "git" && args.some((arg) => ["commit", "push"].includes(arg))
}

/** Extract only output fields, never arbitrary nested tool inputs or credentials. */
export function dependencyOutputText(response: unknown, depth = 0): string {
  if (depth > 4) return ""
  if (typeof response === "string") return response.slice(-80_000)
  if (Array.isArray(response))
    return response
      .map((item) => dependencyOutputText(item, depth + 1))
      .join("\n")
      .slice(-80_000)
  if (!response || typeof response !== "object") return ""
  const record = response as Record<string, unknown>
  return ["stdout", "stderr", "output", "text", "content", "error", "message"]
    .map((field) => dependencyOutputText(record[field], depth + 1))
    .join("\n")
    .slice(-80_000)
}

const REGISTRY_AUTHORIZATION =
  "The install guard requires an explicit registry or offline mode; it is not a separate approval gate. Reuse existing session/project authorization instead of asking again. Ask only when a proposed registry or network action falls outside that authorization; host network denials remain binding."

function registryRecoveryAdvice(output: string): string[] {
  const advice: string[] = []
  if (
    /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|unable to (?:get local issuer|verify the first) certificate|certificate verify failed/i.test(
      output
    )
  ) {
    advice.push(
      `Registry TLS verification failed. Keep certificate verification enabled and inspect the configured registry/CA. ${OFFLINE_INSTALL_FIRST} A TLS failure alone is not evidence that sandbox escalation will help; do not retry unchanged or bypass a security-policy denial. ${REGISTRY_AUTHORIZATION}`
    )
  } else if (
    /ERR_PNPM_(?:RESOLVING_NPM_RESOLVER_NETWORK_ERROR|META_FETCH_FAIL)|fetch(?:ing)? metadata|registry/i.test(
      output
    ) &&
    /tls handshake eof|ECONNRESET|connection reset by peer|ETIMEDOUT|connect(?:ion)? timed? ?out/i.test(
      output
    )
  ) {
    advice.push(
      `Registry metadata transport failed. A TLS handshake EOF or connection reset does not by itself establish a certificate error or a sandbox denial. Check the effective registry and the failing host; avoid unchanged retries or disabling certificate checks. ${OFFLINE_INSTALL_FIRST} ${REGISTRY_AUTHORIZATION}`
    )
  }
  if (
    /ERR_PNPM_NO_OFFLINE_(?:META|TARBALL)|ENOTCACHED|not (?:available|found) in (?:the )?(?:local )?cache|offline.*(?:missing|not cached)/i.test(
      output
    )
  ) {
    const metadata = /ERR_PNPM_NO_OFFLINE_META\b/i.test(output)
      ? " Missing registry metadata is distinct from missing package tarballs: copied node_modules and a populated content store do not prove the pinned manager has metadata cached for this registry. Check the package-manager version and registry-specific metadata cache before selecting a repair."
      : " Reuse a compatible checkout or the correct existing store."
    advice.push(
      `The offline cache is incomplete.${metadata} Before fetching, check for a compatible existing worktree and copy its whole node_modules tree with ditto. ${COPY_RECOVERY} If a fetch is needed, retain the pinned versions and use the chosen explicit registry within existing authorization, then retry the intended operation with its original lockfile constraints. Do not silently switch an offline request to an online install. --lockfile-only can still need metadata and does not install dependencies or repair workspace links; verify the lockfile diff and normal dependency setup separately. ${REGISTRY_AUTHORIZATION}`
    )
  }
  return advice
}

export function dependencyRecoveryAdvice(command: string, response: unknown): string[] {
  const invocations = shellInvocations(command)
  if (!invocations.some(dependencyInvocation)) return []
  const output = Bun.stripANSI(dependencyOutputText(response)).normalize("NFKC")
  const install = invocations.some((invocation) => packageInstall(invocation))
  const advice: string[] = install ? registryRecoveryAdvice(output) : []
  if (
    /ERR_PNPM_(?:UNEXPECTED_STORE|UNEXPECTED_VIRTUAL_STORE|MODULES_BREAKING_CHANGE)|workspace[^\n]*(?:out[- ]of[- ]sync|out of sync)|symlink[^\n]*(?:outside|external)|outside[^\n]*(?:filesystem root|project root)/i.test(
      output
    )
  ) {
    advice.push(`Copied dependency layout is incompatible or stale. ${COPY_RECOVERY}`)
  }
  const nativePermission = output
    .split("\n")
    .some(
      (line) =>
        /swc|node-gyp|\.cache[/\\]/i.test(line) &&
        /EACCES|EPERM|permission denied|operation not permitted/i.test(line)
    )
  if (nativePermission) {
    advice.push(
      "Native dependency setup hit an unwritable cache. Choose a writable project/session cache and set SWC_NATIVE_BINDING_CACHE and, for node-gyp, npm_config_devdir on that command only. Preserve the requested registry/offline mode (including lifecycle children), rerun normal setup, and verify the actual native binding can load/compile before continuing."
    )
  }
  if (
    /could not lock config file[^\n]*(?:permission denied|operation not permitted)|core\.hooksPath is set globally|(?:husky|lefthook)[^\n]*(?:EACCES|EPERM|permission denied|operation not permitted)/i.test(
      output
    )
  ) {
    advice.push(
      "Git-hook preparation did not complete, even if the package command exited 0. Inspect the effective core.hooksPath and verify the expected hook launchers exist. Preserve managed hooks such as PushPatrol; never unset their path or use force/reset/no-verify to bypass them. Retry the normal prepare command with the exact required Git-config permission when authorized, then verify the generated entrypoints before committing. If an authorized command needs a same-user macOS LaunchAgent context, SwizBoomerang prepare returns an exact command for the normal native terminal approval path; collect its exit status and cleanup receipt afterward. It does not grant permissions or override a denial."
    )
  }
  if (
    /ERR_PNPM_LOCKFILE_WRITE_FILE|Failed to write lockfile content[^\n]*(?:permitted|denied)/i.test(
      output
    )
  ) {
    advice.push(
      "pnpm could not write its lockfile. Check the exact target and declared package-manager version; the launcher may be resolving the package manager itself. Use the supported version-manager workflow and verify permissions before retrying. Preserve the project lockfile and request only the write permission actually required."
    )
  }
  return advice
}
