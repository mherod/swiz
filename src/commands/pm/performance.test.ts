import { afterEach, beforeEach, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stringify } from "yaml"
import type { Manifest } from "./model.ts"
import { runPm } from "./runner.ts"
import { withPmRuntime } from "./runtime.ts"

let root: string
let registry: string
let server: ReturnType<typeof Bun.serve>
let output: string
let gate: ((name: string) => Promise<void>) | undefined
const packages = new Map<string, { manifest: Manifest; bytes: Uint8Array<ArrayBuffer> }>()

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "swiz-pm-performance-"))
  packages.clear()
  output = ""
  gate = undefined
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.slice(1)
      const pkg = packages.get(name.replace(/\.tgz$/, ""))
      if (!pkg) return new Response("missing", { status: 404 })
      if (name.endsWith(".tgz")) {
        await gate?.(name)
        return new Response(pkg.bytes)
      }
      return Response.json({
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            ...pkg.manifest,
            dist: {
              tarball: `${registry}${name}.tgz`,
              integrity: `sha512-${new Bun.CryptoHasher("sha512").update(pkg.bytes).digest("base64")}`,
            },
          },
        },
      })
    },
  })
  registry = `http://127.0.0.1:${server.port}/`
  await Bun.write(join(root, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }))
})

afterEach(async () => {
  await server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

async function publish(name: string, builds = false): Promise<void> {
  const manifest = {
    name,
    version: "1.0.0",
    ...(builds ? { scripts: { install: `"${process.execPath}" build.cjs` } } : {}),
  }
  const bytes = await new Bun.Archive(
    {
      "package/package.json": JSON.stringify(manifest),
      "package/index.js": "module.exports = 1\n",
      "package/build.cjs":
        "require('node:fs').appendFileSync(process.env.INIT_CWD + '/builds', 'built\\n')",
    },
    { compress: "gzip" }
  ).bytes()
  packages.set(name, { manifest, bytes })
}

async function pm(
  args: string[] = [],
  signal = new AbortController().signal,
  environment: NodeJS.ProcessEnv = {}
): Promise<void> {
  output = ""
  await withPmRuntime(
    {
      cwd: root,
      env: { ...process.env, HOME: join(root, "home"), CI: "false", ...environment },
      signal,
      stdout: async (data) => {
        output += String(data)
      },
      stderr: async () => {},
    },
    () =>
      runPm(["--registry", registry, "--store-dir", join(root, "cache"), "install", ...args], root)
  )
}

async function lifecycleProject(): Promise<void> {
  await publish("leaf", true)
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({
      name: "app",
      dependencies: { leaf: "1.0.0" },
      pnpm: { onlyBuiltDependencies: ["leaf"] },
      scripts: { prepare: `"${process.execPath}" prepare.cjs` },
    })
  )
  await Bun.write(
    join(root, "prepare.cjs"),
    "const fs = require('node:fs'); if (fs.existsSync('fail')) process.exit(7); fs.appendFileSync('prepares', 'prepared\\n')"
  )
}

it("downloads independent packages concurrently instead of waiting on the first response", async () => {
  for (const name of ["first", "second"]) await publish(name)
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({
      name: "app",
      dependencies: { first: "1.0.0", second: "1.0.0" },
    })
  )
  const together = Promise.withResolvers<void>()
  let started = 0
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error("Downloads did not overlap")), 3000)
  gate = async () => {
    if (++started === 2) together.resolve()
    await together.promise
  }
  try {
    await pm([], controller.signal)
    expect(started).toBe(2)
    expect(existsSync(join(root, "node_modules/first/index.js"))).toBe(true)
    expect(existsSync(join(root, "node_modules/second/index.js"))).toBe(true)
  } finally {
    clearTimeout(timeout)
    together.resolve()
  }
})

it("reuses unchanged files while rerunning workspace scripts, with --force rebuilding dependencies", async () => {
  await lifecycleProject()
  await pm()
  const file = join(root, "node_modules/leaf/index.js")
  const inode = lstatSync(file).ino
  await pm(["--frozen-lockfile", "--offline"])
  expect(output).toContain("reused 1 package")
  expect(lstatSync(file).ino).toBe(inode)
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\n")
  expect(await Bun.file(join(root, "prepares")).text()).toBe("prepared\nprepared\n")
  await pm(["--frozen-lockfile", "--offline", "--force"])
  expect(output).toContain("installed 1 package")
  expect(lstatSync(file).ino).not.toBe(inode)
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\nbuilt\n")
})

it("repairs changed and missing installed files from verified cached tarballs", async () => {
  await publish("leaf")
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ name: "app", dependencies: { leaf: "1.0.0" } })
  )
  await pm()
  const file = join(root, "node_modules/leaf/index.js")
  await Bun.write(file, "module.exports = 2\n")
  await pm(["--offline", "--frozen-lockfile"])
  expect(await Bun.file(file).text()).toBe("module.exports = 1\n")
  unlinkSync(file)
  await pm(["--offline", "--frozen-lockfile"])
  expect(await Bun.file(file).text()).toBe("module.exports = 1\n")
})

it("does not reuse a tree whose workspace lifecycle failed", async () => {
  await lifecycleProject()
  await pm()
  await Bun.write(join(root, "fail"), "yes")
  await expect(pm(["--offline"])).rejects.toThrow()
  expect(existsSync(join(root, "node_modules/.swiz-pm-state.json"))).toBe(false)
  unlinkSync(join(root, "fail"))
  await pm(["--offline"])
  expect(output).toContain("installed 1 package")
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\nbuilt\n")
})

it("repairs changed dependency links and executable permissions", async () => {
  await publish("leaf")
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ name: "app", dependencies: { leaf: "1.0.0" } })
  )
  await pm()
  const link = join(root, "node_modules/leaf")
  const file = join(link, "index.js")
  const mode = lstatSync(file).mode
  chmodSync(file, mode ^ 0o111)
  await pm(["--offline"])
  expect(lstatSync(file).mode).toBe(mode)
  unlinkSync(link)
  symlinkSync("missing", link)
  await pm(["--offline"])
  expect(await Bun.file(file).text()).toBe("module.exports = 1\n")
})

it("invalidates reuse when lifecycle policy changes", async () => {
  await lifecycleProject()
  await pm(["--ignore-scripts"])
  expect(existsSync(join(root, "builds"))).toBe(false)
  await pm(["--offline"])
  expect(output).toContain("installed 1 package")
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\n")
})

it("rebuilds when the caller's Node executable is replaced at the same PATH", async () => {
  await lifecycleProject()
  const executable = join(root, "bin/node")
  await Bun.write(executable, "#!/bin/sh\nexit 0\n")
  chmodSync(executable, 0o755)
  const environment = { PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}` }
  await pm([], undefined, environment)
  await pm(["--offline"], undefined, environment)
  expect(output).toContain("reused 1 package")
  await Bun.write(executable, "#!/bin/sh\nexit 1\n")
  await pm(["--offline"], undefined, environment)
  expect(output).toContain("installed 1 package")
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\nbuilt\n")
})

it("ignores request tracing for reuse while forwarding it and tracking custom build settings", async () => {
  await lifecycleProject()
  const script = join(root, "prepare.cjs")
  await Bun.write(
    script,
    `${await Bun.file(script).text()}; fs.appendFileSync('callers', process.env.CODEX_TOOL_CALL_ID + '\\n')`
  )
  await pm([], undefined, { CODEX_TOOL_CALL_ID: "first", BUILD_FLAVOR: "debug" })
  await pm(["--offline"], undefined, { CODEX_TOOL_CALL_ID: "second", BUILD_FLAVOR: "debug" })
  expect(output).toContain("reused 1 package")
  expect(await Bun.file(join(root, "callers")).text()).toBe("first\nsecond\n")
  await pm(["--offline"], undefined, { CODEX_TOOL_CALL_ID: "third", BUILD_FLAVOR: "release" })
  expect(output).toContain("installed 1 package")
  expect(await Bun.file(join(root, "builds")).text()).toBe("built\nbuilt\n")
})

it("refreshes locked local package copies when selected source bytes change", async () => {
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ name: "app", dependencies: { local: "file:packages/local" } })
  )
  await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
  await Bun.write(
    join(root, "packages/local/package.json"),
    JSON.stringify({ name: "local", version: "1.0.0", files: ["dist"] })
  )
  await Bun.write(join(root, "packages/local/dist/index.js"), "first")
  await Bun.write(
    join(root, "pnpm-lock.yaml"),
    stringify({
      lockfileVersion: "9.0",
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: {
        ".": {
          dependencies: {
            local: { specifier: "file:packages/local", version: "file:packages/local" },
          },
        },
        "packages/local": {},
      },
      packages: {
        "local@file:packages/local": {
          resolution: { type: "directory", directory: "packages/local" },
        },
      },
      snapshots: { "local@file:packages/local": {} },
    })
  )
  await pm(["--frozen-lockfile"])
  await pm(["--offline", "--frozen-lockfile"])
  expect(output).toContain("reused 1 package")
  await Bun.write(join(root, "packages/local/dist/index.js"), "second")
  await pm(["--offline", "--frozen-lockfile"])
  expect(await Bun.file(join(root, "node_modules/local/dist/index.js")).text()).toBe("second")
})
