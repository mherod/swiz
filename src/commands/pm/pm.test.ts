import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parse, stringify } from "yaml"
import { acquireEnvLock, releaseEnvLockFn } from "../../utils/test-utils.ts"
import { PmService } from "../daemon/pm-routes.ts"
import { readLockfile } from "./lockfile.ts"
import type { Lockfile, Manifest } from "./model.ts"
import { authorization, type RegistryConfig } from "./project.ts"
import { parsePmArgs, runPm } from "./runner.ts"
import { withPmRuntime } from "./runtime.ts"
import { ScriptFailure } from "./scripts.ts"
import { extractPackage, verifyIntegrity } from "./store.ts"

interface FixturePackage {
  manifest: Manifest & { name: string; version: string }
  files?: Record<string, string>
  archiveRoot?: string
}
let root: string
let server: ReturnType<typeof Bun.serve> | undefined
let daemonServer: ReturnType<typeof Bun.serve> | undefined
let daemonService: PmService | undefined
let registry: string
let previousHome: string | undefined
let requests: string[]
const packages = new Map<string, FixturePackage>()
const tarballs = new Map<string, Uint8Array>()

beforeEach(async () => {
  await acquireEnvLock()
  previousHome = process.env.HOME
  root = mkdtempSync(join(tmpdir(), "swiz-pm-test-"))
  process.env.HOME = join(root, "home")
  await mkdir(process.env.HOME, { recursive: true })
  packages.clear()
  tarballs.clear()
  requests = []
  await manifest({ name: "app", version: "1.0.0", private: true })
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname.slice(1))
      requests.push(path)
      if (path.startsWith("tarballs/")) {
        const bytes = tarballs.get(path.slice("tarballs/".length))
        return bytes
          ? new Response(bytes as Uint8Array<ArrayBuffer>)
          : new Response("missing", { status: 404 })
      }
      const matching = [...packages.values()].filter((entry) => entry.manifest.name === path)
      if (!matching.length) return new Response("missing", { status: 404 })
      const versions = Object.fromEntries(
        matching.map(({ manifest: pkg }) => {
          const key = `${pkg.name}@${pkg.version}`
          const bytes = tarballs.get(key)!
          return [
            pkg.version,
            {
              ...pkg,
              dist: {
                tarball: `${registry}tarballs/${encodeURIComponent(key)}`,
                integrity: integrity(bytes),
              },
            },
          ]
        })
      )
      const latest = Object.keys(versions).sort((a, b) => Bun.semver.order(b, a))[0]
      return Response.json({ name: path, "dist-tags": { latest }, versions })
    },
  })
  registry = `http://127.0.0.1:${server.port}/`
})

afterEach(async () => {
  try {
    await daemonService?.close()
    await daemonServer?.stop(true)
    daemonService = undefined
    daemonServer = undefined
    await server?.stop(true)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    releaseEnvLockFn()
    rmSync(root, { recursive: true, force: true })
  }
})

function integrity(bytes: Uint8Array): string {
  return `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`
}

async function publish(pkg: FixturePackage): Promise<void> {
  const key = `${pkg.manifest.name}@${pkg.manifest.version}`
  const archiveRoot = pkg.archiveRoot ?? "package"
  packages.set(key, pkg)
  tarballs.set(
    key,
    await new Bun.Archive(
      {
        [`${archiveRoot}/package.json`]: JSON.stringify(pkg.manifest),
        [`${archiveRoot}/index.js`]: `module.exports = ${JSON.stringify(key)}`,
        ...Object.fromEntries(
          Object.entries(pkg.files ?? {}).map(([name, value]) => [`${archiveRoot}/${name}`, value])
        ),
      },
      { compress: "gzip" }
    ).bytes()
  )
}

async function manifest(value: Manifest, dir = root): Promise<void> {
  await Bun.write(join(dir, "package.json"), `${JSON.stringify(value, null, 2)}\n`)
}

async function pm(args: string[], dir = root): Promise<void> {
  await runPm(
    ["--registry", registry, "--store-dir", join(root, "cache"), "--no-frozen-lockfile", ...args],
    dir
  )
}

async function lockfile(): Promise<Lockfile> {
  return parse(await Bun.file(join(root, "pnpm-lock.yaml")).text()) as Lockfile
}

async function evaluate(source: string, cwd = root): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", source], {
    cwd,
    env: { ...process.env, HOME: join(root, "home") },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(await child.exited, stderr).toBe(0)
  return stdout.trim()
}

async function pnpmOracle(
  frozen: boolean,
  installFiles = false
): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(
    [
      process.env.SWIZ_PM_PNPM_ORACLE!,
      "--dir",
      root,
      "--registry",
      registry,
      "--store-dir",
      join(root, "pnpm-cache"),
      "--state-dir",
      join(root, "pnpm-state"),
      "install",
      ...(installFiles ? [] : ["--lockfile-only"]),
      frozen ? "--frozen-lockfile" : "--no-frozen-lockfile",
      "--ignore-scripts",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: join(root, "home"),
        CI: "true",
        npm_config_registry: registry,
        BUN_CONFIG_REGISTRY: registry,
        NO_UPDATE_NOTIFIER: "1",
        PNPM_SELF_UPDATE_CHECK: "false",
        XDG_CACHE_HOME: join(root, "xdg-cache"),
        PNPM_HOME: join(root, "pnpm-home"),
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { exitCode, output: `${stdout}\n${stderr}` }
}

describe("native swiz pm", () => {
  it("privately hoists undeclared transitive imports without exposing them to the project", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await publish({
      manifest: { name: "child", version: "1.0.0", dependencies: { leaf: "1.0.0" } },
    })
    await publish({
      manifest: { name: "parent", version: "1.0.0", dependencies: { child: "1.0.0" } },
      files: { "index.js": "module.exports = require('leaf')" },
    })
    await manifest({ name: "app", dependencies: { parent: "1.0.0" } })
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('parent'))")).toBe("leaf@1.0.0")
    expect(existsSync(join(root, "node_modules/leaf"))).toBe(false)
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/leaf"))).toBe(true)
    await Bun.write(join(root, "pnpm-workspace.yaml"), "hoistPattern: ['*', '!leaf']\n")
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/leaf"))).toBe(false)
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/child"))).toBe(true)
    await Bun.write(join(root, "pnpm-workspace.yaml"), "hoist: false\n")
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/leaf"))).toBe(false)
  })

  it("keeps declared versions isolated while privately hoisting the nearest version", async () => {
    for (const version of ["1.0.0", "2.0.0"]) await publish({ manifest: { name: "leaf", version } })
    await publish({
      manifest: { name: "child", version: "1.0.0", dependencies: { leaf: "1.0.0" } },
      files: { "index.js": "module.exports = require('leaf')" },
    })
    await publish({
      manifest: { name: "parent", version: "1.0.0", dependencies: { child: "1.0.0" } },
      files: { "index.js": "module.exports = [require('leaf'), require('child')].join(',')" },
    })
    await manifest({ name: "app", dependencies: { parent: "1.0.0", leaf: "2.0.0" } })
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('parent'))")).toBe("leaf@2.0.0,leaf@1.0.0")
  })

  it("installs registry tarballs with a single named root such as DefinitelyTyped packages", async () => {
    await publish({ manifest: { name: "@types/demo", version: "1.0.0" }, archiveRoot: "demo" })
    await manifest({ name: "app", dependencies: { "@types/demo": "1.0.0" } })
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('@types/demo'))")).toBe("@types/demo@1.0.0")
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect((await Bun.file(join(root, "node_modules/@types/demo/package.json")).json()).name).toBe(
      "@types/demo"
    )
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/@types/demo"))).toBe(true)
    await Bun.write(join(root, "pnpm-workspace.yaml"), "hoistPattern: ['*types*']\n")
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/@types/demo"))).toBe(true)
    await Bun.write(join(root, "pnpm-workspace.yaml"), "hoistPattern: ['*', '!@types/*']\n")
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(existsSync(join(root, "node_modules/.pnpm/node_modules/@types/demo"))).toBe(false)
  })

  it("rejects mixed tarball roots before extracting any files", async () => {
    const bytes = await new Bun.Archive({
      "demo/package.json": JSON.stringify({ name: "@types/demo", version: "1.0.0" }),
      "other/injected.js": "bad",
    }).bytes()
    const destination = join(root, "unpack")
    await expect(extractPackage(bytes, destination)).rejects.toThrow("archive path")
    expect(existsSync(destination)).toBe(false)
  })

  it("accepts legacy array-form engines in published tarballs", async () => {
    const archived = { name: "leaf", version: "1.0.0", engines: ["node >= 0.2.0"] }
    await publish({
      manifest: { name: "leaf", version: "1.0.0" },
      files: { "package.json": JSON.stringify(archived) },
    })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    expect(await Bun.file(join(root, "node_modules/leaf/package.json")).json()).toEqual(archived)
  })

  it("accepts semver-normalized tarball versions without rewriting package manifests", async () => {
    const archived = { name: "leaf", version: "v1.0.0" }
    await publish({
      manifest: { name: "leaf", version: "1.0.0" },
      files: { "package.json": JSON.stringify(archived) },
    })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    expect(await Bun.file(join(root, "node_modules/leaf/package.json")).json()).toEqual(archived)
    expect((await lockfile()).importers["."]!.dependencies!.leaf!.version).toBe("1.0.0")
  })

  it("rejects tarball version mismatches after semver normalization", async () => {
    await publish({
      manifest: { name: "leaf", version: "1.0.0" },
      files: { "package.json": '{"name":"leaf","version":"v2.0.0"}' },
    })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await expect(pm(["install"])).rejects.toThrow("Tarball identity")
    expect(existsSync(join(root, "node_modules"))).toBe(false)
  })

  it("installs transitive scoped dependencies with isolated links and usable binaries", async () => {
    await publish({ manifest: { name: "@demo/leaf", version: "1.2.0" } })
    await publish({
      manifest: {
        name: "tool",
        version: "2.0.0",
        dependencies: { "@demo/leaf": "^1.0.0" },
        bin: { hello: "cli.js" },
      },
      files: {
        "index.js": "module.exports = require('@demo/leaf')",
        "cli.js": "#!/usr/bin/env bun\nprocess.stdout.write('hello-bin')\n",
      },
    })
    await manifest({ name: "app", dependencies: { tool: "^2.0.0" } })
    await pm(["install", "--ignore-scripts"])
    expect(await evaluate("process.stdout.write(require('tool'))")).toBe("@demo/leaf@1.2.0")
    expect(lstatSync(join(root, "node_modules/tool")).isSymbolicLink()).toBe(true)
    expect(existsSync(join(root, "node_modules/@demo/leaf"))).toBe(false)
    const command = Bun.spawn([join(root, "node_modules/.bin/hello")], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await new Response(command.stdout).text()).toBe("hello-bin")
    expect(await command.exited).toBe(0)
    const lock = await lockfile()
    expect(lock.lockfileVersion).toBe("9.0")
    expect(lock.importers["."]?.dependencies?.tool).toEqual({
      specifier: "^2.0.0",
      version: "2.0.0",
    })
    expect(lock.snapshots["tool@2.0.0"]?.dependencies?.["@demo/leaf"]).toBe("1.2.0")
    expect(existsSync(join(root, "bun.lock"))).toBe(false)
  })

  it("exposes executable dependency contexts and private hoists like pnpm", async () => {
    await publish({ manifest: { name: "hidden", version: "1.0.0" } })
    await publish({ manifest: { name: "provider", version: "1.0.0" } })
    await publish({
      manifest: { name: "container", version: "1.0.0", dependencies: { hidden: "1.0.0" } },
    })
    await publish({
      manifest: {
        name: "@scope/tool",
        version: "1.0.0",
        dependencies: { provider: "1.0.0" },
        bin: { inspect: "cli.cjs" },
      },
      files: {
        "cli.cjs": `#!/usr/bin/env node
const req = require('node:module').createRequire(require('node:path').join(process.cwd(), 'package.json'));
console.log(JSON.stringify([req('hidden'), req('provider'), req('provided'), process.argv.slice(2)]));
`,
      },
    })
    await manifest({ name: "app", dependencies: { "@scope/tool": "1.0.0", container: "1.0.0" } })
    let extra = join(root, "user modules")
    await Bun.write(join(extra, "provided/index.js"), "module.exports = 'user-provided'")
    const args = ["space value", "$(not executed)", "quote'\"value"]
    const check = async (binary = join(root, "node_modules/.bin/inspect")) => {
      const child = Bun.spawn([binary, ...args], {
        cwd: root,
        env: { ...process.env, NODE_PATH: extra },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      expect(JSON.parse(stdout)).toEqual(["hidden@1.0.0", "provider@1.0.0", "user-provided", args])
    }
    if (process.env.SWIZ_PM_PNPM_ORACLE) {
      const native = await pnpmOracle(false, true)
      expect(native.exitCode, native.output).toBe(0)
      await check()
    }
    await pm(["install", "--ignore-scripts"])
    expect(existsSync(join(root, "node_modules/hidden"))).toBe(false)
    await check()
    const moved = `${root} spaces'quote$`
    renameSync(root, moved)
    root = moved
    extra = join(root, "user modules")
    await check()
    const alias = join(root, "linked-tool")
    symlinkSync("node_modules/.bin/inspect", alias)
    await check(alias)
  }, 30_000)

  it("reuses exact lock bytes and cached tarballs with the registry stopped", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", type: "module", dependencies: { leaf: "^1.0.0" } })
    const originalManifest = await Bun.file(join(root, "package.json")).text()
    await pm(["install", "--ignore-scripts"])
    const original = `# keep this comment\n${await Bun.file(join(root, "pnpm-lock.yaml")).text()}`
    await Bun.write(join(root, "pnpm-lock.yaml"), original)
    await server!.stop(true)
    await pm(["install", "--frozen-lockfile", "--offline", "--ignore-scripts"])
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    expect(await Bun.file(join(root, "package.json")).text()).toBe(originalManifest)
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
  })

  it("rejects frozen manifest drift without changing an existing installation", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await manifest({ name: "app", dependencies: { leaf: "^1.0.0" } })
    requests.length = 0
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("Frozen lockfile")
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
    expect(requests).toEqual([])
    expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
  })

  it("applies pnpmfile readPackage hooks without rewriting package manifests", async () => {
    await publish({ manifest: { name: "api", version: "1.0.0" } })
    await publish({
      manifest: { name: "plugin", version: "1.0.0", peerDependencies: { missing: "*" } },
      files: { "index.js": "module.exports = require('missing')" },
    })
    await manifest({ name: "app", dependencies: { plugin: "1.0.0" } })
    const original = await Bun.file(join(root, "package.json")).text()
    const hook = `module.exports = { hooks: { async readPackage(pkg) {
      if (pkg.name === 'plugin') {
        delete pkg.peerDependencies.missing;
        pkg.dependencies = { missing: 'npm:api@1.0.0' };
      }
      return pkg;
    } } };\n`
    await Bun.write(join(root, ".pnpmfile.cjs"), hook)
    await pm(["install", "--ignore-scripts"])
    expect(await evaluate("process.stdout.write(require('plugin'))")).toBe("api@1.0.0")
    expect(await Bun.file(join(root, "package.json")).text()).toBe(original)
    expect(
      (await Bun.file(join(root, "node_modules/plugin/package.json")).json()).peerDependencies
    ).toEqual({ missing: "*" })
    expect((await lockfile()).pnpmfileChecksum).toBe(
      `sha256-${new Bun.CryptoHasher("sha256").update(hook).digest("base64")}`
    )
    const locked = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await Bun.write(join(root, ".pnpmfile.cjs"), hook.replaceAll("\n", "\r\n"))
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(locked)
  })

  it("rejects frozen pnpmfile drift before requests or installation changes", async () => {
    for (const version of ["1.0.0", "2.0.0"]) await publish({ manifest: { name: "leaf", version } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    const original = await Bun.file(join(root, "package.json")).text()
    const hook = (version: string) => `module.exports = { hooks: { readPackage(pkg) {
      if (pkg.name === 'app') pkg.dependencies.leaf = '${version}'; return pkg;
    } } };\n`
    await Bun.write(join(root, ".pnpmfile.cjs"), hook("1.0.0"))
    await pm(["install"])
    const locked = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await Bun.write(join(root, ".pnpmfile.cjs"), hook("2.0.0"))
    requests.length = 0
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("pnpmfileChecksum")
    expect(requests).toEqual([])
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(locked)
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@2.0.0")
    expect(await Bun.file(join(root, "package.json")).text()).toBe(original)
    await pm(["install", "--frozen-lockfile", "--offline"])
    rmSync(join(root, ".pnpmfile.cjs"))
    requests.length = 0
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("pnpmfileChecksum")
    expect(requests).toEqual([])
    await pm(["install"])
    expect((await lockfile()).pnpmfileChecksum).toBeUndefined()
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
  })

  it("prefers an ESM pnpmfile and preserves checksums for empty hooks", async () => {
    await Bun.write(join(root, ".pnpmfile.cjs"), "throw new Error('CJS must not load')")
    const source = "export const hooks = {};\n"
    await Bun.write(join(root, ".pnpmfile.mjs"), source)
    await pm(["install", "--lockfile-only"])
    expect((await lockfile()).pnpmfileChecksum).toBe(
      `sha256-${new Bun.CryptoHasher("sha256").update(source).digest("base64")}`
    )
    await Bun.write(join(root, ".pnpmfile.mjs"), "export const description = 'no hooks';\n")
    await pm(["install", "--lockfile-only"])
    expect((await lockfile()).pnpmfileChecksum).toBeUndefined()
    await pm(["install", "--frozen-lockfile", "--lockfile-only"])
  })

  it("reloads pnpmfile imports in isolated processes with the request environment", async () => {
    const source = `const fs = require('fs'); const value = require('./hook-value.cjs');
      let calls = 0;
      module.exports = { hooks: { readPackage(pkg) {
        fs.writeFileSync('hook-observation.json', JSON.stringify({
          value, calls: ++calls, pid: process.pid, ppid: process.ppid,
          cwd: process.cwd(), marker: process.env.SWIZ_PNPMFILE_TEST_MARKER
        }));
        process.env.SWIZ_PNPMFILE_TEST_MARKER = 'hook-only'; return pkg;
      } } };`
    await Bun.write(join(root, ".pnpmfile.cjs"), source)
    const parentMarker = process.env.SWIZ_PNPMFILE_TEST_MARKER
    for (const value of ["first", "second"]) {
      await Bun.write(join(root, "hook-value.cjs"), `module.exports = '${value}'`)
      await withPmRuntime(
        {
          cwd: root,
          env: { ...process.env, SWIZ_PNPMFILE_TEST_MARKER: value },
          signal: new AbortController().signal,
          stdout: async () => {},
          stderr: async () => {},
        },
        () => pm(["install", "--lockfile-only"])
      )
      const observed = await Bun.file(join(root, "hook-observation.json")).json()
      expect(observed).toMatchObject({
        value,
        calls: 1,
        ppid: process.pid,
        cwd: realpathSync(root),
        marker: value,
      })
      expect(observed.pid).not.toBe(process.pid)
      expect(() => process.kill(observed.pid, 0)).toThrow()
      expect(process.env.SWIZ_PNPMFILE_TEST_MARKER).toBe(parentMarker)
    }
  })

  it("preserves installations when pnpmfile hooks fail or exit unexpectedly", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    for (const source of [
      "module.exports = { hooks: { afterAllResolved() {} } }",
      "module.exports = { resolvers: [] }",
      "module.exports = { hooks: { readPackage() {} } }",
      "module.exports = { hooks: { readPackage() { throw new Error('hook failed') } } }",
      "module.exports = { hooks: { readPackage() { process.exit(0) } } }",
      "module.exports = { hooks: { readPackage(pkg) { return { ...pkg, name: 'other' } } } }",
    ]) {
      await Bun.write(join(root, ".pnpmfile.cjs"), source)
      requests.length = 0
      await expect(pm(["install"])).rejects.toThrow()
      expect(requests).toEqual([])
      expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
      expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
    }
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
  })

  it("cancels a pending pnpmfile hook without retaining its process or install guard", async () => {
    await Bun.write(
      join(root, ".pnpmfile.cjs"),
      `module.exports = { hooks: {
      async readPackage() {
        require('fs').writeFileSync('hook-started', String(process.pid));
        await new Promise(() => {});
      }
    } }`
    )
    const controller = new AbortController()
    const execution = withPmRuntime(
      {
        cwd: root,
        env: process.env,
        signal: controller.signal,
        stdout: async () => {},
        stderr: async () => {},
      },
      () => pm(["install"])
    )
    const settled = execution.then(
      () => undefined,
      (error: unknown) => error
    )
    try {
      for (let attempt = 0; attempt < 100 && !existsSync(join(root, "hook-started")); attempt++)
        await Bun.sleep(10)
      expect(existsSync(join(root, "hook-started"))).toBe(true)
    } finally {
      controller.abort()
    }
    expect(String(await settled)).toContain("pnpmfile process exited")
    const pid = Number(await Bun.file(join(root, "hook-started")).text())
    expect(() => process.kill(pid, 0)).toThrow()
    expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it("closes pnpmfile child processes when the hook exits while they hold output pipes", async () => {
    await Bun.write(
      join(root, ".pnpmfile.cjs"),
      `module.exports = { hooks: { readPackage() {
      require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'inherit', 'inherit']
      });
      process.exit(3);
    } } };`
    )
    await expect(pm(["install", "--lockfile-only"])).rejects.toThrow("pnpmfile process exited (3)")
    expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it("rejects pnpmfile changes during resolution before saving the lockfile", async () => {
    await Bun.write(
      join(root, ".pnpmfile.cjs"),
      `module.exports = { hooks: { readPackage(pkg) {
      require('fs').appendFileSync(__filename, '\\n// changed'); return pkg;
    } } };`
    )
    await expect(pm(["install", "--lockfile-only"])).rejects.toThrow(
      "pnpmfile changed during installation"
    )
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
    expect(existsSync(join(root, ".swiz-pm-install-lock"))).toBe(false)
  })

  it.skipIf(!process.env.SWIZ_PM_PNPM_ORACLE)(
    "exchanges pnpmfile locks with native pnpm and rejects the same checksum drift",
    async () => {
      for (const version of ["1.0.0", "2.0.0"])
        await publish({ manifest: { name: "api", version } })
      await publish({
        manifest: { name: "plugin", version: "1.0.0", peerDependencies: { missing: "*" } },
        files: { "index.js": "module.exports = require('missing')" },
      })
      await manifest({ name: "app", dependencies: { plugin: "1.0.0" } })
      await Bun.write(join(root, "pnpm-workspace.yaml"), "minimumReleaseAge: 0\n")
      const hook = (version: string) => `module.exports = { hooks: { readPackage(pkg) {
        if (pkg.name === 'plugin') {
          delete pkg.peerDependencies.missing;
          pkg.dependencies = { missing: 'npm:api@${version}' };
        }
        if (pkg.name === 'app') pkg.dependencies.direct = 'npm:api@${version}';
        return pkg;
      } } };\n`
      await Bun.write(join(root, ".pnpmfile.cjs"), hook("1.0.0"))
      await pm(["install"])
      let native = await pnpmOracle(true)
      expect(native.exitCode, native.output).toBe(0)
      await Bun.write(join(root, ".pnpmfile.cjs"), hook("2.0.0").replaceAll("\n", "\r\n"))
      native = await pnpmOracle(true)
      expect(native.exitCode).not.toBe(0)
      expect(native.output).toContain("pnpmfileChecksum")
      await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("pnpmfileChecksum")
      native = await pnpmOracle(false)
      expect(native.exitCode, native.output).toBe(0)
      const locked = await Bun.file(join(root, "pnpm-lock.yaml")).text()
      await pm(["install", "--frozen-lockfile"])
      expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(locked)
      expect(await evaluate("process.stdout.write(require('plugin'))")).toBe("api@2.0.0")
      expect(await evaluate("process.stdout.write(require('direct'))")).toBe("api@2.0.0")
    },
    30_000
  )

  it("preserves pnpm's package-manager document through frozen installs and dependency edits", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    const environment =
      "# pnpm owns this document\n---\n" +
      stringify({
        lockfileVersion: "9.0",
        importers: {
          ".": {
            configDependencies: {},
            packageManagerDependencies: {
              pnpm: { specifier: "12.13.0", version: "12.13.0" },
            },
          },
        },
        packages: { "pnpm@12.13.0": { resolution: { integrity: "sha512-unavailable" } } },
        snapshots: { "pnpm@12.13.0": {} },
      }) +
      "\n"
    const original = `${environment}---\n${await Bun.file(join(root, "pnpm-lock.yaml")).text()}`
    await Bun.write(join(root, "pnpm-lock.yaml"), original)
    requests.length = 0
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
    await pm(["remove", "leaf", "--offline"])
    const edited = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    expect(edited.startsWith(`${environment}---\n`)).toBe(true)
    expect((await readLockfile(root)).lock?.importers["."]?.dependencies).toBeUndefined()
    expect(existsSync(join(root, "node_modules/leaf"))).toBe(false)
    expect(requests).toEqual([])
  })

  it("rejects ambiguous lock documents and unresolved config dependencies without mutation", async () => {
    await pm(["install"])
    const project = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    for (const original of [
      `---\n${project}---\n${project}`,
      `---\n${project}---\n${project}---\n${project}`,
      `---\n${stringify({
        lockfileVersion: "9.0",
        importers: {
          ".": {
            configDependencies: { policy: { specifier: "1.0.0", version: "1.0.0" } },
          },
        },
      })}---\n${project}`,
    ]) {
      await Bun.write(join(root, "pnpm-lock.yaml"), original)
      await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("lockfile")
      expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    }
    expect(requests).toEqual([])
  })

  it("applies root overrides to direct, transitive, optional, and peer dependencies", async () => {
    for (const version of ["1.0.0", "2.0.0"]) await publish({ manifest: { name: "leaf", version } })
    await publish({
      manifest: {
        name: "parent",
        version: "1.0.0",
        dependencies: { leaf: "^1.0.0" },
      },
      files: { "index.js": "module.exports = require('leaf')" },
    })
    await publish({
      manifest: {
        name: "plugin",
        version: "1.0.0",
        peerDependencies: { leaf: "^1.0.0" },
      },
      files: { "index.js": "module.exports = require('leaf')" },
    })
    await manifest({
      name: "app",
      dependencies: { parent: "1.0.0", plugin: "1.0.0" },
      optionalDependencies: { leaf: "^1.0.0" },
    })
    await Bun.write(join(root, "pnpm-workspace.yaml"), "overrides: {leaf: '2.0.0'}\n")
    const originalManifest = await Bun.file(join(root, "package.json")).text()
    await pm(["install"])
    for (const name of ["leaf", "parent", "plugin"])
      expect(await evaluate(`process.stdout.write(require('${name}'))`)).toBe("leaf@2.0.0")
    expect(await Bun.file(join(root, "package.json")).text()).toBe(originalManifest)
    expect((await lockfile()).overrides).toEqual({ leaf: "2.0.0" })
    await pm(["install", "--frozen-lockfile", "--offline"])
  })

  it("rejects frozen override drift before requests or installation changes", async () => {
    for (const version of ["1.0.0", "2.0.0"]) await publish({ manifest: { name: "leaf", version } })
    await manifest({ name: "app", dependencies: { leaf: "*" } })
    await Bun.write(join(root, "pnpm-workspace.yaml"), "overrides: {leaf: '1.0.0'}\n")
    await pm(["install"])
    const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await Bun.write(join(root, "pnpm-workspace.yaml"), "overrides: {leaf: '2.0.0'}\n")
    requests.length = 0
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("Frozen lockfile")
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
    expect(requests).toEqual([])
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@2.0.0")
  })

  it("applies parent and version overrides once without leaking them to other consumers", async () => {
    for (const version of ["1.0.0", "2.0.0", "3.0.0"])
      await publish({ manifest: { name: "leaf", version } })
    await publish({ manifest: { name: "@demo/fork", version: "1.0.0" } })
    for (const version of ["1.0.0", "2.0.0"])
      await publish({
        manifest: { name: "parent", version, dependencies: { leaf: `^${version}` } },
        files: { "index.js": "module.exports = require('leaf')" },
      })
    await manifest({
      name: "app",
      version: "1.0.0",
      dependencies: { leaf: "^1.0.0", parent: "1.0.0", newer: "npm:parent@2.0.0" },
    })
    await Bun.write(
      join(root, "pnpm-workspace.yaml"),
      stringify({
        minimumReleaseAge: 0,
        overrides: {
          leaf: "3.0.0",
          "parent@^1>leaf@>=1 <2": "2.0.0",
          "parent@>=2>leaf": "npm:@demo/fork@1.0.0",
        },
      })
    )
    const originalManifest = await Bun.file(join(root, "package.json")).text()
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@3.0.0")
    expect(await evaluate("process.stdout.write(require('parent'))")).toBe("leaf@2.0.0")
    expect(await evaluate("process.stdout.write(require('newer'))")).toBe("@demo/fork@1.0.0")
    expect(await Bun.file(join(root, "package.json")).text()).toBe(originalManifest)
    await pm(["install", "--frozen-lockfile", "--offline"])
    if (process.env.SWIZ_PM_PNPM_ORACLE) {
      const swizLock = await lockfile()
      let oracle = await pnpmOracle(true)
      expect(oracle.exitCode, oracle.output).toBe(0)
      rmSync(join(root, "pnpm-lock.yaml"))
      oracle = await pnpmOracle(false)
      expect(oracle.exitCode, oracle.output).toBe(0)
      const nativeLock = await lockfile()
      expect(swizLock.importers).toEqual(nativeLock.importers)
      expect(swizLock.snapshots).toEqual(nativeLock.snapshots)
      const originalLock = await Bun.file(join(root, "pnpm-lock.yaml")).text()
      await pm(["install", "--frozen-lockfile", "--offline"])
      expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(originalLock)
    }
  })

  it("supports scoped replacement overrides from the root manifest", async () => {
    await publish({ manifest: { name: "@demo/fork", version: "2.0.0" } })
    await manifest({
      name: "app",
      dependencies: { leaf: "^1.0.0" },
      pnpm: { overrides: { leaf: "npm:@demo/fork@2.0.0" } },
    })
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("@demo/fork@2.0.0")
    expect((await lockfile()).importers["."]?.dependencies?.leaf).toEqual({
      specifier: "npm:@demo/fork@2.0.0",
      version: "@demo/fork@2.0.0",
    })
    await pm(["install", "--frozen-lockfile", "--offline"])
  })

  it("rejects unsupported override values and workspace configuration dependencies", async () => {
    for (const spec of ["$leaf", "file:../leaf", "workspace:*", ""]) {
      await Bun.write(join(root, "pnpm-workspace.yaml"), stringify({ overrides: { leaf: spec } }))
      await expect(pm(["install"])).rejects.toThrow("Unsupported pnpm override")
    }
    await Bun.write(join(root, "pnpm-workspace.yaml"), "configDependencies: {policy: '1.0.0'}\n")
    await expect(pm(["install"])).rejects.toThrow("does not yet support pnpm configDependencies")
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
    expect(existsSync(join(root, "node_modules"))).toBe(false)
    expect(requests).toEqual([])
  })

  it("discovers pnpm workspaces from a child and links workspace protocols", async () => {
    await Bun.write(
      join(root, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n  - '!packages/excluded'\n"
    )
    await manifest(
      { name: "library", version: "1.2.0", main: "index.js" },
      join(root, "packages/library")
    )
    await Bun.write(join(root, "packages/library/index.js"), "module.exports = 'workspace-library'")
    await manifest(
      { name: "consumer", version: "1.0.0", dependencies: { library: "workspace:^" } },
      join(root, "packages/consumer")
    )
    await manifest(
      { name: "excluded", dependencies: { nonexistent: "*" } },
      join(root, "packages/excluded")
    )
    await pm(["install"], join(root, "packages/consumer"))
    const lock = await lockfile()
    expect(Object.keys(lock.importers).sort()).toEqual([
      ".",
      "packages/consumer",
      "packages/library",
    ])
    expect(lock.importers["packages/consumer"]?.dependencies?.library?.version).toBe(
      "link:../library"
    )
    expect(
      await evaluate("process.stdout.write(require('library'))", join(root, "packages/consumer"))
    ).toBe("workspace-library")
    expect(requests).toEqual([])
  })

  it("installs locked local workspace packages with copied files and root-relative snapshot links", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { lib: "file:packages/lib" } })
    await manifest(
      {
        name: "lib",
        version: "1.0.0",
        main: "dist/index.js",
        files: ["dist"],
        dependencies: { helper: "workspace:*", leaf: "1.0.0" },
      },
      join(root, "packages/lib")
    )
    await manifest(
      { name: "helper", version: "1.0.0", main: "index.js" },
      join(root, "packages/helper")
    )
    await Bun.write(join(root, "packages/helper/index.js"), "module.exports = 'helper'")
    await Bun.write(
      join(root, "packages/lib/dist/index.js"),
      "module.exports = require('helper') + ':' + require('leaf')"
    )
    await Bun.write(join(root, "packages/lib/src/private.ts"), "not packed")
    await Bun.write(join(root, "packages/lib/README.md"), "readme")
    await Bun.write(join(root, "packages/lib/.gitignore"), "dist\n")
    await Bun.write(join(root, "packages/lib/.npmignore"), "dist\nREADME.md\n")
    await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
    const bytes = tarballs.get("leaf@1.0.0")!
    const fixture: Lockfile = {
      lockfileVersion: "9.0",
      importers: {
        ".": {
          dependencies: { lib: { specifier: "file:packages/lib", version: "file:packages/lib" } },
        },
        "packages/lib": {
          dependencies: {
            helper: { specifier: "workspace:*", version: "link:../helper" },
            leaf: { specifier: "1.0.0", version: "1.0.0" },
          },
        },
        "packages/helper": {},
      },
      packages: {
        "lib@file:packages/lib": { resolution: { type: "directory", directory: "packages/lib" } },
        "leaf@1.0.0": {
          resolution: { integrity: integrity(bytes), tarball: `${registry}tarballs/leaf%401.0.0` },
        },
      },
      snapshots: {
        "lib@file:packages/lib": {
          dependencies: { helper: "link:packages/helper", leaf: "1.0.0" },
        },
        "leaf@1.0.0": {},
      },
    }
    await Bun.write(join(root, "pnpm-lock.yaml"), stringify(fixture))
    if (process.env.SWIZ_PM_PNPM_ORACLE) {
      const native = await pnpmOracle(false)
      expect(native.exitCode, native.output).toBe(0)
      const installed = await pnpmOracle(true, true)
      expect(installed.exitCode, installed.output).toBe(0)
      expect(await evaluate("console.log(require('lib'))")).toBe("helper:leaf@1.0.0")
      expect(existsSync(join(root, "node_modules/lib/README.md"))).toBe(true)
      expect(existsSync(join(root, "node_modules/lib/src/private.ts"))).toBe(false)
    }
    const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await pm(["install", "--frozen-lockfile"])
    expect(await evaluate("console.log(require('lib'))")).toBe("helper:leaf@1.0.0")
    expect(existsSync(join(root, "node_modules/lib/README.md"))).toBe(true)
    expect(existsSync(join(root, "node_modules/lib/src/private.ts"))).toBe(false)
    await Bun.write(join(root, "node_modules/lib/dist/index.js"), "changed copy")
    expect(await Bun.file(join(root, "packages/lib/dist/index.js")).text()).toContain(
      "require('helper')"
    )
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(await evaluate("console.log(require('lib'))")).toBe("helper:leaf@1.0.0")
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    const invalid = await lockfile()
    invalid.packages["lib@file:packages/lib"]!.resolution.directory = "../outside"
    await Bun.write(join(root, "pnpm-lock.yaml"), stringify(invalid))
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("local package resolution")
    expect(await evaluate("console.log(require('lib'))")).toBe("helper:leaf@1.0.0")
  }, 30_000)

  it("adds dev dependencies then removes their links and binaries", async () => {
    await publish({
      manifest: { name: "tool", version: "1.0.0", bin: { tool: "cli.js" } },
      files: { "cli.js": "#!/usr/bin/env bun\n" },
    })
    await pm(["add", "tool", "-D", "-E"])
    expect((await Bun.file(join(root, "package.json")).json()).devDependencies).toEqual({
      tool: "1.0.0",
    })
    expect(existsSync(join(root, "node_modules/.bin/tool"))).toBe(true)
    await pm(["add", "tool@^1.0.0"])
    const edited = await Bun.file(join(root, "package.json")).json()
    expect(edited.devDependencies).toEqual({ tool: "^1.0.0" })
    expect(edited.dependencies?.tool).toBeUndefined()
    await pm(["remove", "tool"])
    expect(existsSync(join(root, "node_modules/tool"))).toBe(false)
    expect(existsSync(join(root, "node_modules/.bin/tool"))).toBe(false)
    expect(Object.keys((await lockfile()).snapshots)).toEqual([])
  })

  it("runs aliased workspace dependencies before consumers", async () => {
    await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
    await manifest(
      {
        name: "consumer",
        dependencies: { alias: "workspace:provider@*" },
        scripts: { build: "printf 'consumer\\n' >> ../../order" },
      },
      join(root, "packages/a-consumer")
    )
    await manifest(
      {
        name: "provider",
        version: "1.0.0",
        scripts: { build: "printf 'provider\\n' >> ../../order" },
      },
      join(root, "packages/z-provider")
    )
    await pm(["-r", "run", "build"])
    expect(await Bun.file(join(root, "order")).text()).toBe("provider\nconsumer\n")
  })

  it("writes a lockfile without installing and excludes dev packages in production", async () => {
    await publish({ manifest: { name: "runtime", version: "1.0.0" } })
    await publish({ manifest: { name: "devtool", version: "1.0.0" } })
    await manifest({
      name: "app",
      dependencies: { runtime: "1.0.0" },
      devDependencies: { devtool: "1.0.0" },
    })
    await pm(["install", "--lockfile-only"])
    expect(existsSync(join(root, "node_modules"))).toBe(false)
    expect(requests.some((path) => path.startsWith("tarballs/"))).toBe(false)
    await pm(["install", "--prod", "--frozen-lockfile"])
    expect(existsSync(join(root, "node_modules/runtime"))).toBe(true)
    expect(existsSync(join(root, "node_modules/devtool"))).toBe(false)
    expect((await lockfile()).importers["."]?.devDependencies?.devtool).toBeDefined()
  })

  it("resolves npm aliases and ordinary auto-installed peers", async () => {
    await publish({ manifest: { name: "peer", version: "1.0.0" } })
    await publish({
      manifest: { name: "plugin", version: "1.0.0", peerDependencies: { peer: "^1.0.0" } },
      files: { "index.js": "module.exports = require('peer')" },
    })
    await manifest({ name: "app", dependencies: { alias: "npm:plugin@1.0.0" } })
    await pm(["install"])
    expect(await evaluate("process.stdout.write(require('alias'))")).toBe("peer@1.0.0")
    expect((await lockfile()).importers["."]?.dependencies?.alias?.version).toBe(
      "plugin@1.0.0(peer@1.0.0)"
    )
  })

  it("records auto-installed workspace peers while preserving declared providers", async () => {
    await publish({ manifest: { name: "peer", version: "1.0.0" } })
    await publish({ manifest: { name: "provided", version: "1.0.0" } })
    await publish({ manifest: { name: "absent", version: "1.0.0" } })
    await manifest({
      name: "app",
      peerDependencies: { peer: "^1", provided: "*", absent: "*" },
      peerDependenciesMeta: { absent: { optional: true } },
      devDependencies: { provided: "1.0.0" },
    })
    await pm(["install"])
    const expected = await lockfile()
    expect(expected.importers["."]!.dependencies!.peer!.specifier).toBe("^1")
    expect(expected.importers["."]!.dependencies!.provided).toBeUndefined()
    expect(expected.importers["."]!.dependencies!.absent!.specifier).toBe("*")
    if (process.env.SWIZ_PM_PNPM_ORACLE) {
      const frozen = await pnpmOracle(true)
      expect(frozen.exitCode, frozen.output).toBe(0)
      rmSync(join(root, "pnpm-lock.yaml"))
      const fresh = await pnpmOracle(false)
      expect(fresh.exitCode, fresh.output).toBe(0)
      expect((await lockfile()).importers).toEqual(expected.importers)
    }
    await pm(["install", "--offline", "--frozen-lockfile"])
    expect(await evaluate("console.log(require('peer'))")).toBe("peer@1.0.0")
  })

  it("consumes pnpm peer snapshots without registry metadata resolution", async () => {
    await publish({ manifest: { name: "peer", version: "1.0.0" } })
    await publish({
      manifest: { name: "plugin", version: "1.0.0", peerDependencies: { peer: "*" } },
      files: { "index.js": "module.exports = require('peer')" },
    })
    await manifest({ name: "app", dependencies: { plugin: "1.0.0", peer: "1.0.0" } })
    const pkg = (name: string) => ({
      resolution: {
        integrity: integrity(tarballs.get(`${name}@1.0.0`)!),
        tarball: `${registry}tarballs/${name}@1.0.0`,
      },
    })
    await Bun.write(
      join(root, "pnpm-lock.yaml"),
      stringify({
        lockfileVersion: "9.0",
        settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
        importers: {
          ".": {
            dependencies: {
              plugin: { specifier: "1.0.0", version: "1.0.0(peer@1.0.0)" },
              peer: { specifier: "1.0.0", version: "1.0.0" },
            },
          },
        },
        packages: {
          "plugin@1.0.0": { ...pkg("plugin"), peerDependencies: { peer: "*" } },
          "peer@1.0.0": pkg("peer"),
        },
        snapshots: {
          "plugin@1.0.0(peer@1.0.0)": { dependencies: { peer: "1.0.0" } },
          "peer@1.0.0": {},
        },
      })
    )
    await pm(["install", "--frozen-lockfile"])
    expect(await evaluate("process.stdout.write(require('plugin'))")).toBe("peer@1.0.0")
    expect(requests.every((path) => path.startsWith("tarballs/"))).toBe(true)
  })

  it("preserves installed files and manifests on integrity failure", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    const lock = await lockfile()
    lock.packages["leaf@1.0.0"]!.resolution.integrity = integrity(
      new TextEncoder().encode("different")
    )
    const original = stringify(lock)
    await Bun.write(join(root, "pnpm-lock.yaml"), original)
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("integrity mismatch")
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
  })

  it("runs script arguments literally and propagates failures", async () => {
    await manifest({ name: "app", scripts: { record: "bun record.js", fail: "exit 7" } })
    await Bun.write(
      join(root, "record.js"),
      "await Bun.write('args.json', JSON.stringify(process.argv.slice(2)))"
    )
    const literal = "$(touch should-not-exist) with 'quote'"
    await pm(["run", "record", "--", literal, "--help"])
    expect(await Bun.file(join(root, "args.json")).json()).toEqual([literal, "--help"])
    expect(existsSync(join(root, "should-not-exist"))).toBe(false)
    try {
      await pm(["run", "fail"])
      throw new Error("script unexpectedly succeeded")
    } catch (error) {
      expect(error).toBeInstanceOf(ScriptFailure)
      expect((error as ScriptFailure).exitCode).toBe(7)
    }
  })

  it("runs dependency builds only when explicitly allowed", async () => {
    await publish({
      manifest: {
        name: "buildable",
        version: "1.0.0",
        scripts: { postinstall: "bun -e \"await Bun.write('built.txt', 'yes')\"" },
      },
    })
    await manifest({ name: "app", dependencies: { buildable: "1.0.0" } })
    await pm(["install"])
    expect(existsSync(join(root, "node_modules/buildable/built.txt"))).toBe(false)
    await manifest({
      name: "app",
      dependencies: { buildable: "1.0.0" },
      pnpm: { onlyBuiltDependencies: ["buildable"] },
    })
    await pm(["install", "--frozen-lockfile"])
    expect(await Bun.file(join(root, "node_modules/buildable/built.txt")).text()).toBe("yes")
  })

  it("interchanges patched extension graphs with pnpm and honors public hoists and build policies", async () => {
    await publish({ manifest: { name: "extra", version: "1.0.0" } })
    await publish({
      manifest: {
        name: "leaf",
        version: "1.0.0",
        scripts: { postinstall: "bun -e \"await Bun.write('built.txt', 'yes')\"" },
      },
      files: { "index.js": "module.exports = 'before'\n" },
    })
    await publish({
      manifest: { name: "parent", version: "1.0.0", dependencies: { leaf: "1.0.0" } },
    })
    await manifest({
      name: "app",
      dependencies: { parent: "1.0.0" },
    })
    const patch =
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-module.exports = 'before'\n+module.exports = 'patched:' + require('extra')\n"
    const config = {
      packages: [],
      patchedDependencies: { "leaf@1.0.0": "patches/leaf.patch" },
      packageExtensions: { "leaf@^1": { dependencies: { extra: "1.0.0" } } },
      publicHoistPattern: ["leaf"],
      onlyBuiltDependencies: [],
      allowBuilds: { leaf: true },
    }
    await Bun.write(join(root, "patches/leaf.patch"), patch)
    await Bun.write(join(root, "pnpm-workspace.yaml"), stringify(config))
    await pm(["install"])
    expect(await evaluate("console.log(require('leaf'))")).toBe("patched:extra@1.0.0")
    expect(await Bun.file(join(root, "node_modules/leaf/built.txt")).text()).toBe("yes")
    expect(existsSync(join(root, "node_modules/extra"))).toBe(false)
    const swizLock = await lockfile()
    if (process.env.SWIZ_PM_PNPM_ORACLE) {
      const accepted = await pnpmOracle(true)
      expect(accepted.exitCode, accepted.output).toBe(0)
      rmSync(join(root, "pnpm-lock.yaml"))
      const resolved = await pnpmOracle(false)
      expect(resolved.exitCode, resolved.output).toBe(0)
      const nativeLock = await lockfile()
      expect(nativeLock.packageExtensionsChecksum).toBe(swizLock.packageExtensionsChecksum)
      expect(nativeLock.patchedDependencies).toEqual(swizLock.patchedDependencies)
      expect(nativeLock.snapshots).toEqual(swizLock.snapshots)
      expect(nativeLock.importers).toEqual(swizLock.importers)
    }
    const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
    await pm(["install", "--frozen-lockfile", "--offline"])
    expect(await evaluate("console.log(require('leaf'))")).toBe("patched:extra@1.0.0")
    expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
    await Bun.write(join(root, "patches/leaf.patch"), patch.replace(/\n/g, "\r\n"))
    await pm(["install", "--frozen-lockfile", "--offline"])
    await Bun.write(join(root, "patches/leaf.patch"), patch.replace("patched:", "changed:"))
    const before = requests.length
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("patchedDependencies")
    expect(requests.length).toBe(before)
    expect(await evaluate("console.log(require('leaf'))")).toBe("patched:extra@1.0.0")
    await Bun.write(join(root, "patches/leaf.patch"), patch)
    config.packageExtensions["leaf@^1"].dependencies.extra = "2.0.0"
    await Bun.write(join(root, "pnpm-workspace.yaml"), stringify(config))
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("packageExtensionsChecksum")
    expect(requests.length).toBe(before)
  })

  it("filters workspace adds without touching sibling manifests", async () => {
    await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
    await manifest({ name: "one", version: "1.0.0" }, join(root, "packages/one"))
    await manifest({ name: "two", version: "1.0.0" }, join(root, "packages/two"))
    const original = await Bun.file(join(root, "packages/two/package.json")).text()
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await pm(["--filter", "one", "add", "leaf", "--lockfile-only"])
    expect((await Bun.file(join(root, "packages/one/package.json")).json()).dependencies).toEqual({
      leaf: "^1.0.0",
    })
    expect(await Bun.file(join(root, "packages/two/package.json")).text()).toBe(original)
  })

  it("rejects unsupported settings and malicious archive paths", async () => {
    await Bun.write(
      join(root, "pnpm-workspace.yaml"),
      "packages: []\noverrides: {'parent>middle>leaf': '1.0.0'}\n"
    )
    await expect(pm(["install"])).rejects.toThrow("Unsupported pnpm override selector")
    const bytes = await new Bun.Archive({
      "package/package.json": "{}",
      "package/../../escape": "bad",
    }).bytes()
    await expect(extractPackage(bytes, join(root, "unpack"))).rejects.toThrow("archive path")
    expect(existsSync(join(root, "escape"))).toBe(false)
  })

  it("validates integrity with the strongest supported digest", () => {
    const bytes = new TextEncoder().encode("content")
    expect(() => verifyIntegrity(bytes, integrity(bytes))).not.toThrow()
    const weak = new Bun.CryptoHasher("sha1").update(bytes).digest("base64")
    expect(() => verifyIntegrity(bytes, `sha512-wrong sha1-${weak}`)).toThrow("integrity mismatch")
  })

  it("keeps registry tokens within their configured URL path", () => {
    const config: RegistryConfig = {
      registry,
      storeDir: root,
      values: { "//registry.example/private/:_authToken": "test-placeholder" },
    }
    expect(authorization(new URL("https://registry.example/private/pkg"), config)).toBe(
      "Bearer test-placeholder"
    )
    expect(authorization(new URL("https://registry.example/public/pkg"), config)).toBeUndefined()
    expect(authorization(new URL("https://other.example/private/pkg"), config)).toBeUndefined()
  })

  it("parses pnpm aliases and forwards executable flags untouched", () => {
    expect(parsePmArgs(["-C", "child", "i", "--frozen-lockfile"], root)).toMatchObject({
      cwd: join(root, "child"),
      command: "install",
      frozen: true,
    })
    expect(parsePmArgs(["--filter=app", "exec", "tool", "--help", "-x"])).toMatchObject({
      command: "exec",
      filters: ["app"],
      args: ["tool", "--help", "-x"],
    })
    expect(() => parsePmArgs(["install", "--made-up"])).toThrow("Unsupported swiz pm option")
  })

  it("registers the CLI command and preserves a script's exit status", async () => {
    await manifest({ name: "app", scripts: { failure: "exit 9" } })
    daemonService = new PmService()
    const service = daemonService
    daemonServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (req) => service.handle(req),
    })
    // PROCESS_CONTRACT_TEST: the public CLI must propagate the package script's exit status.
    const index = resolve(import.meta.dir, "../../..", "index.ts")
    const child = Bun.spawn([process.execPath, index, "pm", "run", "failure"], {
      cwd: root,
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        HOME: join(root, "home"),
        AI_TEST_NO_BACKEND: "1",
        SWIZ_DAEMON_ORIGIN: `http://127.0.0.1:${daemonServer.port}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(await child.exited, `${stdout}\n${stderr}`).toBe(9)
  })

  it("skips incompatible optional subtrees while retaining them in the lockfile", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await publish({
      manifest: {
        name: "optional",
        version: "1.0.0",
        os: [`!${process.platform}`],
        dependencies: { leaf: "1.0.0" },
      },
    })
    await manifest({ name: "app", optionalDependencies: { optional: "1.0.0" } })
    await pm(["install"])
    expect((await lockfile()).snapshots["optional@1.0.0"]).toBeDefined()
    expect(existsSync(join(root, "node_modules/optional"))).toBe(false)
    expect(requests.some((path) => path.startsWith("tarballs/"))).toBe(false)
  })

  it("rejects required platform mismatches before replacing node_modules", async () => {
    await publish({ manifest: { name: "native", version: "1.0.0", os: [`!${process.platform}`] } })
    await manifest({ name: "app", dependencies: { native: "1.0.0" } })
    await Bun.write(join(root, "node_modules/keep.txt"), "keep")
    await expect(pm(["install"])).rejects.toThrow("Unsupported platform")
    expect(await Bun.file(join(root, "node_modules/keep.txt")).text()).toBe("keep")
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
    await pm(["install", "--lockfile-only"])
    expect((await lockfile()).snapshots["native@1.0.0"]).toBeDefined()
  })

  it("honors ignore-scripts from npmrc for project lifecycle scripts", async () => {
    await Bun.write(join(root, ".npmrc"), "ignore-scripts=true\n")
    await manifest({
      name: "app",
      scripts: { postinstall: "bun -e \"await Bun.write('ran.txt', 'yes')\"" },
    })
    await pm(["install"])
    expect(existsSync(join(root, "ran.txt"))).toBe(false)
  })

  it("fails an incomplete lockfile without touching installed packages", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "1.0.0" } })
    await pm(["install"])
    const lock = await lockfile()
    delete lock.snapshots["leaf@1.0.0"]
    await Bun.write(join(root, "pnpm-lock.yaml"), stringify(lock))
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow("Incomplete pnpm lockfile")
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.0.0")
  })

  it("checks changed workspace versions even when dependency specifiers did not change", async () => {
    await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
    await manifest({ name: "library", version: "1.0.0" }, join(root, "packages/library"))
    await manifest(
      { name: "consumer", dependencies: { library: "workspace:^1.0.0" } },
      join(root, "packages/consumer")
    )
    await pm(["install"])
    await manifest({ name: "library", version: "2.0.0" }, join(root, "packages/library"))
    await expect(pm(["install", "--frozen-lockfile"])).rejects.toThrow(
      "Workspace version does not satisfy"
    )
  })

  it("updates registry versions within the original manifest range", async () => {
    await publish({ manifest: { name: "leaf", version: "1.0.0" } })
    await manifest({ name: "app", dependencies: { leaf: "^1.0.0" } })
    await pm(["install"])
    await publish({ manifest: { name: "leaf", version: "1.1.0" } })
    await publish({ manifest: { name: "leaf", version: "2.0.0" } })
    await pm(["update"])
    expect(await evaluate("process.stdout.write(require('leaf'))")).toBe("leaf@1.1.0")
    expect((await Bun.file(join(root, "package.json")).json()).dependencies.leaf).toBe("^1.0.0")
  })

  it("does not save an add when resolution fails", async () => {
    const original = await Bun.file(join(root, "package.json")).text()
    await expect(pm(["add", "missing"])).rejects.toThrow("HTTP 404")
    expect(await Bun.file(join(root, "package.json")).text()).toBe(original)
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it("rejects a binary escaping its package before replacing installed files", async () => {
    await publish({ manifest: { name: "badbin", version: "1.0.0", bin: { bad: "../../outside" } } })
    await manifest({ name: "app", dependencies: { badbin: "1.0.0" } })
    await Bun.write(join(root, "node_modules/keep.txt"), "keep")
    await expect(pm(["install"])).rejects.toThrow("Unsafe or missing binary path")
    expect(await Bun.file(join(root, "node_modules/keep.txt")).text()).toBe("keep")
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it("rejects conflicting transitive peer contexts instead of silently reusing one graph", async () => {
    for (const version of ["1.0.0", "2.0.0"]) await publish({ manifest: { name: "peer", version } })
    await publish({
      manifest: { name: "plugin", version: "1.0.0", peerDependencies: { peer: "*" } },
    })
    await publish({
      manifest: { name: "wrapper", version: "1.0.0", dependencies: { plugin: "1.0.0" } },
    })
    await Bun.write(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n")
    for (const version of ["1.0.0", "2.0.0"])
      await manifest(
        { name: `app-${version}`, dependencies: { wrapper: "1.0.0", peer: version } },
        join(root, `packages/app-${version}`)
      )
    await expect(pm(["install", "--lockfile-only"])).rejects.toThrow("Multiple peer contexts")
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false)
  })

  it.skipIf(!process.env.SWIZ_PM_PNPM_ORACLE)(
    "exchanges frozen v9 workspace lockfiles with an installed pnpm",
    async () => {
      await publish({ manifest: { name: "leaf", version: "1.0.0" } })
      await publish({ manifest: { name: "leaf", version: "2.0.0" } })
      await publish({
        manifest: { name: "parent", version: "1.0.0", dependencies: { leaf: "^1.0.0" } },
        files: { "index.js": "module.exports = require('leaf')" },
      })
      await manifest({ name: "app", dependencies: { parent: "^1.0.0", leaf: "^1.0.0" } })
      await Bun.write(
        join(root, "pnpm-workspace.yaml"),
        "packages: ['packages/*']\nminimumReleaseAge: 0\noverrides: {leaf: '2.0.0'}\n"
      )
      await manifest({ name: "library", version: "1.0.0" }, join(root, "packages/library"))
      await manifest(
        { name: "consumer", dependencies: { library: "workspace:^" } },
        join(root, "packages/consumer")
      )
      await pm(["install"])
      const oracle = async (frozen: boolean) => {
        const child = Bun.spawn(
          [
            process.env.SWIZ_PM_PNPM_ORACLE!,
            "--dir",
            root,
            "--registry",
            registry,
            "--store-dir",
            join(root, "pnpm-cache"),
            "install",
            "--lockfile-only",
            frozen ? "--frozen-lockfile" : "--no-frozen-lockfile",
            "--ignore-scripts",
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              HOME: join(root, "home"),
              CI: "true",
              npm_config_registry: registry,
              BUN_CONFIG_REGISTRY: registry,
              NO_UPDATE_NOTIFIER: "1",
              PNPM_SELF_UPDATE_CHECK: "false",
              XDG_CACHE_HOME: join(root, "xdg-cache"),
              PNPM_HOME: join(root, "pnpm-home"),
            },
            stdout: "pipe",
            stderr: "pipe",
          }
        )
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect(await child.exited, `${stdout}\n${stderr}`).toBe(0)
      }
      await oracle(true)
      rmSync(join(root, "pnpm-lock.yaml"))
      await oracle(false)
      const original = await Bun.file(join(root, "pnpm-lock.yaml")).text()
      await pm(["install", "--frozen-lockfile", "--offline"])
      expect(await Bun.file(join(root, "pnpm-lock.yaml")).text()).toBe(original)
      expect(await evaluate("process.stdout.write(require('parent'))")).toBe("leaf@2.0.0")
      expect(
        (await lockfile()).importers["packages/consumer"]?.dependencies?.library?.version
      ).toBe("link:../library")
    }
  )
})
