import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export interface TypecheckResult {
  exitCode: number
  stdout: string
  stderr: string
}

const NATIVE_TSC = join(
  dirname(fileURLToPath(import.meta.resolve("@typescript/native/package.json"))),
  "bin",
  "tsc"
)
const BUILD_INFO_REL = join(".cache", "tsconfig.native.tsbuildinfo")

/** Keep the old wrapper flags usable; native checking always reports all errors. */
function compilerArgs(root: string, args: string[]): string[] {
  const incremental = !args.includes("--no-incremental")
  const forwarded = args.filter(
    (arg) => !["--", "--all", "--no-fail-fast", "--no-incremental"].includes(arg)
  )
  return [
    "--noEmit",
    "--incremental",
    String(incremental),
    ...(incremental ? ["--tsBuildInfoFile", join(root, BUILD_INFO_REL)] : []),
    ...forwarded,
  ]
}

/** Run the native compiler through Bun, with a separate incremental cache. */
export async function runTypecheck(root: string, args: string[] = []): Promise<TypecheckResult> {
  if (!args.includes("--no-incremental")) {
    await mkdir(join(root, ".cache"), { recursive: true })
  }
  const proc = Bun.spawn([process.execPath, NATIVE_TSC, ...compilerArgs(root, args)], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

async function main(): Promise<void> {
  const result = await runTypecheck(resolve(import.meta.dir, ".."), process.argv.slice(2))
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
