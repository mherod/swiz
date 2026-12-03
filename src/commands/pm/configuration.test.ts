import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stringify } from "yaml"
import { buildAllowed, readBuildPolicy } from "./build-policy.ts"
import { PackageExtensions, readExtensions } from "./extensions.ts"
import { copyLocalPackage } from "./local-package.ts"
import type { Manifest } from "./model.ts"
import { Patches, readPatchSettings } from "./patches.ts"
import { loadRegistryConfig, loadWorkspace } from "./project.ts"
import { parsePmArgs } from "./runner.ts"
import { withPmRuntime } from "./runtime.ts"

let root: string
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "swiz-pm-config-"))
  await Bun.write(join(root, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }))
})
afterEach(() => rmSync(root, { force: true, recursive: true }))

async function configuredPatch(text: string): Promise<Patches> {
  await Bun.write(join(root, "fix.patch"), text)
  await Bun.write(
    join(root, "pnpm-workspace.yaml"),
    stringify({ packages: [], patchedDependencies: { "leaf@1.0.0": "fix.patch" } })
  )
  return Patches.load(await loadWorkspace(root))
}

describe("pnpm installation configuration", () => {
  it("does not bypass local ignore rules without a root files allowlist", async () => {
    const project = (await loadWorkspace(root)).current
    const destination = join(root, "node_modules/copied")
    const runtime = {
      cwd: root,
      env: {},
      signal: new AbortController().signal,
      stdout: async () => {},
      stderr: async () => {},
    }
    await Bun.write(join(root, ".gitignore"), "private\n")
    await expect(
      withPmRuntime(runtime, () => copyLocalPackage(project, destination))
    ).rejects.toThrow("ignore files")
    project.manifest.files = ["dist"]
    await Bun.write(join(root, "dist/.npmignore"), "private\n")
    await expect(
      withPmRuntime(runtime, () => copyLocalPackage(project, destination))
    ).rejects.toThrow("dist/.npmignore")
  })

  it("keeps npmrc registry settings while using pnpm 11+ workspace linker settings", async () => {
    const workspace = await loadWorkspace(root)
    workspace.current.manifest.packageManager = "pnpm@12.10.1"
    await Bun.write(
      join(root, ".npmrc"),
      "registry=https://registry.npmjs.org/\n@fixture:registry=https://example.invalid/\nnode-linker=hoisted\nshamefully-hoist=true\n"
    )
    const run = () =>
      withPmRuntime(
        {
          cwd: root,
          env: { HOME: root },
          signal: new AbortController().signal,
          stdout: async () => {},
          stderr: async () => {},
        },
        () => loadRegistryConfig(workspace, parsePmArgs([], root))
      )
    const config = await run()
    expect(config.registry).toBe("https://registry.npmjs.org/")
    expect(config.values["@fixture:registry"]).toBe("https://example.invalid/")
    expect(config.values["node-linker"]).toBeUndefined()
    workspace.current.manifest.packageManager = "pnpm@10.0.0"
    await expect(run()).rejects.toThrow("node-linker")
  })

  it("fills extension entries without replacing declarations or peer metadata", () => {
    const extensions = new PackageExtensions({
      "@scope/leaf@^1": {
        dependencies: { kept: "2", added: "1" },
        peerDependenciesMeta: { peer: { optional: true } },
      },
    })
    const manifest: Manifest = {
      name: "@scope/leaf",
      version: "1.2.0",
      dependencies: { kept: "1" },
      peerDependenciesMeta: { peer: { optional: false } },
    }
    expect(extensions.apply(manifest)).toEqual({
      ...manifest,
      dependencies: { kept: "1", added: "1" },
    })
    expect(extensions.apply({ ...manifest, version: "2.0.0" })).toEqual({
      ...manifest,
      version: "2.0.0",
    })
    expect(manifest.dependencies).toEqual({ kept: "1" })
    expect(() => readExtensions({ "leaf@not-a-range": {} })).toThrow("selector")
    expect(() => readExtensions({ leaf: { scripts: { install: "bad" } } })).toThrow()
  })

  it("matches Plugg's pnpm extension checksum independently of key order", () => {
    const value = {
      "react-native-appsflyer": { dependencies: { "@expo/config-plugins": "^10.1.2" } },
      "aws-sdk-client-mock@4.1.0": { dependencies: { "@smithy/types": "4.16.1" } },
    }
    const expected = "sha256-TEEGTp4BF7uzE7GttvMwx1rFRfuqcuiaguv3cjPJqEU="
    expect(new PackageExtensions(value).checksum).toBe(expected)
    expect(
      new PackageExtensions(Object.fromEntries(Object.entries(value).reverse())).checksum
    ).toBe(expected)
    expect(new PackageExtensions({}).checksum).toBeUndefined()
  })

  it("uses allowBuilds deny precedence and does not merge legacy approvals", async () => {
    const workspace = await loadWorkspace(root)
    workspace.config = {
      onlyBuiltDependencies: ["legacy"],
      allowBuilds: { leaf: true, "leaf@1.0.0": false, "@scope/lib@1.0.0 || 2.0.0": true },
    }
    const allowed = buildAllowed(workspace)
    expect(allowed({ name: "leaf", version: "1.0.0" })).toBe(false)
    expect(allowed({ name: "leaf", version: "2.0.0" })).toBe(true)
    expect(allowed({ name: "legacy", version: "1.0.0" })).toBe(false)
    expect(allowed({ name: "@scope/lib", version: "2.0.0" })).toBe(true)
    expect(allowed({ name: "@scope/lib", version: "3.0.0" })).toBe(false)
    expect(() => readBuildPolicy({ "leaf@^1": true })).toThrow("selector")
  })

  it("applies text edits, file creation and deletion without a Git subprocess", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-before\n+after\n--- /dev/null\n+++ b/new/file.txt\n@@ -0,0 +1 @@\n+created\n--- a/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "before\n")
    await Bun.write(join(target, "deleted.txt"), "gone\n")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("after\n")
    expect(await Bun.file(join(target, "new/file.txt")).text()).toBe("created\n")
    expect(existsSync(join(target, "deleted.txt"))).toBe(false)
  })

  it("supports explicit newline markers and relocated context", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "prefix\nbefore")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("prefix\nafter")
  })

  it("retains a missing final newline when removing an unannotated source map footer", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1,2 +1 @@\n first\n-//# sourceMappingURL=index.js.map\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "first\n//# sourceMappingURL=index.js.map")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("first")
  })

  it("matches trailing whitespace while preserving untouched CRLF context", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1,3 +1,3 @@\n first\n-before\n+after\n last\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "first  \r\nbefore\r\nlast\r\n")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("first  \r\nafter\nlast\r\n")
  })

  it("uses deletion and insertion annotations to add or remove a final newline", async () => {
    const target = join(root, "package")
    for (const add of [true, false]) {
      const marker = "\\ No newline at end of file\n"
      const patch = await configuredPatch(
        `--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-before\n${add ? marker : ""}+after\n${add ? "" : marker}`
      )
      await Bun.write(join(target, "index.js"), add ? "before" : "before\n")
      await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
      expect(await Bun.file(join(target, "index.js")).text()).toBe(add ? "after\n" : "after")
    }
  })

  it("ignores context newline annotations before subsequent deletions", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1,2 +1 @@\n first\n\\ No newline at end of file\n-last\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "first\nlast")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("first")
  })

  it("limits relocated hunks to pnpm's twenty-line window", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-before\n+after\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), `${"pad\n".repeat(20)}before\n`)
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect((await Bun.file(join(target, "index.js")).text()).endsWith("after\n")).toBe(true)
    const outside = `${"pad\n".repeat(21)}before\n`
    await Bun.write(join(target, "index.js"), outside)
    await expect(
      patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    ).rejects.toThrow("20 lines")
    expect(await Bun.file(join(target, "index.js")).text()).toBe(outside)
  })

  it("locates all hunks against the original file before applying insertions", async () => {
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1,0 +2 @@\n+inserted\n@@ -3 +4 @@\n-third\n+THIRD\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "first\nsecond\nthird\n")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("first\ninserted\nsecond\nTHIRD\n")
  })

  it("inserts after the specified old line for zero-length ranges", async () => {
    const patch = await configuredPatch("--- a/index.js\n+++ b/index.js\n@@ -1,0 +2 @@\n+middle\n")
    const target = join(root, "package")
    await Bun.write(join(target, "index.js"), "first\nlast\n")
    await patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    expect(await Bun.file(join(target, "index.js")).text()).toBe("first\nmiddle\nlast\n")
  })

  it("rejects traversal, renames, symlinks and changed patch inputs", async () => {
    expect(() => readPatchSettings({ "leaf@1.0.0": "../escape" })).toThrow("Unsafe")
    expect(() => readPatchSettings({ "leaf@^1": "fix.patch" })).toThrow()
    await expect(
      configuredPatch("--- a/../../escape\n+++ b/../../escape\n@@ -1 +1 @@\n-a\n+b\n")
    ).rejects.toThrow("Unsafe")
    await expect(configuredPatch("--- a/old\n+++ b/new\n@@ -1 +1 @@\n-a\n+b\n")).rejects.toThrow(
      "renames"
    )
    const patch = await configuredPatch(
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-before\n+after\n"
    )
    const target = join(root, "package")
    await Bun.write(join(target, "other"), "before\n")
    symlinkSync("other", join(target, "index.js"))
    await expect(
      patch.apply(`leaf@1.0.0(patch_hash=${patch.hashes["leaf@1.0.0"]})`, target)
    ).rejects.toThrow("symlink")
    expect(() => patch.validateKey("leaf@1.0.0")).toThrow("hash")
    await Bun.write(join(root, "fix.patch"), "changed")
    await expect(patch.assertUnchanged()).rejects.toThrow("changed")
  })
})
