import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

async function configuredHooksPaths(cwd: string): Promise<string[]> {
  const proc = Bun.spawn(["git", "config", "--null", "--path", "--get-all", "core.hooksPath"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0 && exitCode !== 1) {
    throw new Error(`Cannot inspect Git hook configuration: ${stderr.trim()}`)
  }
  return exitCode === 1 ? [] : stdout.split("\0").slice(0, -1)
}

async function preserveConfiguredHooks(cwd: string, path: string): Promise<void> {
  console.warn(`prepare: preserving configured core.hooksPath ${JSON.stringify(path)}.`)
  try {
    const info = await stat(resolve(cwd, path))
    if (info.isDirectory()) return
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
  }
  console.warn(`prepare: configured hook directory is missing: ${path}`)
  console.warn("Repair the external hook manager; this prepare step does not install Git hooks.")
}

async function main(): Promise<void> {
  const cwd = process.cwd()
  const paths = await configuredHooksPaths(cwd)
  if (paths.length > 0) {
    for (const path of new Set(paths)) await preserveConfiguredHooks(cwd, path)
    console.warn("prepare: Lefthook installation skipped to preserve configured Git hooks.")
    return
  }

  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(import.meta.resolve("lefthook")), "install"],
    { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" }
  )
  process.exitCode = await proc.exited
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
