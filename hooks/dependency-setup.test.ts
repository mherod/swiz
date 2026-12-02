import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { bundledHookManifest } from "../src/manifest.ts"
import { hookOutputSchema } from "../src/schemas.ts"
import { dependencyCopies, dependencyRecoveryAdvice } from "../src/utils/dependency-setup.ts"
import { useTempDir } from "../src/utils/test-utils.ts"
import postHook from "./posttooluse-dependency-setup.ts"
import preHook from "./pretooluse-dependency-setup.ts"

const tmp = useTempDir("swiz-dependency-setup-")

async function copyFixture() {
  const root = await tmp.create()
  const source = join(root, "source checkout")
  const destination = join(root, "destination checkout")
  await Promise.all([mkdir(source), mkdir(destination)])
  const manifest = {
    packageManager: "pnpm@12.10.1",
    dependencies: { alpha: "1.0.0", beta: "2.0.0" },
  }
  for (const dir of [source, destination]) {
    await Bun.write(join(dir, "package.json"), JSON.stringify(manifest))
    await Bun.write(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  }
  return {
    root,
    source,
    destination,
    manifest,
    command: `ditto "${source}/node_modules" "${destination}/node_modules"`,
  }
}

async function preflight(command: string, cwd: string) {
  return hookOutputSchema.parse(
    await preHook.run({ tool_name: "Bash", tool_input: { command }, cwd })
  )
}

describe("dependency copy preflight", () => {
  test("permits matching inputs and verifies without creating dependency folders", async () => {
    const fixture = await copyFixture()
    const output = await preflight(fixture.command, fixture.root)
    expect(output.hookSpecificOutput?.permissionDecision).toBe("allow")
    expect(output.systemMessage).toContain("whole node_modules directory trees")
    expect(await Bun.file(join(fixture.destination, "node_modules", "unexpected")).exists()).toBe(
      false
    )
  })

  test("blocks different root lockfiles before overwriting dependencies", async () => {
    const fixture = await copyFixture()
    await Bun.write(
      join(fixture.destination, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\nimporters: changed\n"
    )
    const output = await preflight(fixture.command, fixture.root)
    expect(output.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain("pnpm-lock.yaml differs")
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain(
      "do not overwrite its lockfile"
    )
  })

  test("checks workspace package manifests and ancestor locks", async () => {
    const fixture = await copyFixture()
    const source = join(fixture.source, "packages", "web")
    const destination = join(fixture.destination, "packages", "web")
    await Promise.all([mkdir(source, { recursive: true }), mkdir(destination, { recursive: true })])
    await Bun.write(join(source, "package.json"), '{"dependencies":{"alpha":"1"}}')
    await Bun.write(join(destination, "package.json"), '{"dependencies":{"alpha":"2"}}')
    const output = await preflight(
      `ditto '${source}/node_modules' '${destination}/node_modules'`,
      fixture.root
    )
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain(
      "package.json dependencies differs"
    )
  })

  test("manifest ordering and unrelated metadata are immaterial", async () => {
    const fixture = await copyFixture()
    await Bun.write(
      join(fixture.destination, "package.json"),
      JSON.stringify({
        description: "different",
        dependencies: { beta: "2.0.0", alpha: "1.0.0" },
        packageManager: "pnpm@12.10.1",
      })
    )
    expect(
      (await preflight(fixture.command, fixture.root)).hookSpecificOutput?.permissionDecision
    ).toBe("allow")
  })

  test("blocks a declared package-manager version mismatch", async () => {
    const fixture = await copyFixture()
    await Bun.write(
      join(fixture.destination, "package.json"),
      JSON.stringify({ ...fixture.manifest, packageManager: "pnpm@11.0.0" })
    )
    expect(
      (await preflight(fixture.command, fixture.root)).hookSpecificOutput?.permissionDecisionReason
    ).toContain("packageManager differs")
  })

  test("empty dependency sections and unknown runtime declarations are compatible", async () => {
    const fixture = await copyFixture()
    await Bun.write(
      join(fixture.destination, "package.json"),
      JSON.stringify({
        dependencies: fixture.manifest.dependencies,
        devDependencies: {},
        engines: { node: ">=22" },
      })
    )
    expect(
      (await preflight(fixture.command, fixture.root)).hookSpecificOutput?.permissionDecision
    ).toBe("allow")
  })

  test("unavailable inputs do not become a mismatch or verified success", async () => {
    const root = await tmp.create()
    const output = await preflight(
      `ditto '${root}/missing/node_modules' '${root}/other/node_modules'`,
      root
    )
    expect(output.hookSpecificOutput?.permissionDecision).toBe("allow")
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain("readable files")
  })

  test.each([
    "echo 'ditto /source/node_modules /target/node_modules'",
    "cat <<'EOF'\nditto /source/node_modules /target/node_modules\nEOF",
    "ditto '$SOURCE/node_modules' /target/node_modules",
    "ditto /source/dist /target/dist",
    "ditto -c /source/node_modules /target/node_modules",
    "cd /elsewhere && ditto source/node_modules target/node_modules",
    "env -C /elsewhere ditto source/node_modules target/node_modules",
    "npm install --offline",
  ])("leaves unrelated or unresolved command untouched: %s", async (command) => {
    expect(dependencyCopies(command, "/project")).toEqual([])
    expect(
      await preHook.run({ tool_name: "Bash", tool_input: { command }, cwd: "/project" })
    ).toEqual({})
  })

  test("finds literal directory copies behind wrappers", () => {
    expect(
      dependencyCopies(
        "env CI=1 sh -c 'ditto --noextattr /source/node_modules /target/node_modules'",
        "/project"
      )
    ).toEqual([{ source: "/source/node_modules", destination: "/target/node_modules" }])
  })
})

describe("offline-first install guidance", () => {
  test.each([
    "bun install --frozen-lockfile --registry=https://registry.example",
    "pnpm add alpha --registry=https://registry.example",
    "npx --registry=https://registry.example cowsay",
    "pnpm --registry=https://registry.example dlx cowsay",
    "bunx --registry=https://registry.example cowsay",
    "YARN_NPM_REGISTRY_SERVER=https://registry.example yarn install",
  ])("advises before an allowed online invocation: %s", async (command) => {
    const output = await preflight(command, await tmp.create())
    expect(output.hookSpecificOutput?.permissionDecision).toBe("allow")
    const advice = output.systemMessage ?? ""
    expect(advice).toContain("Prefer offline installs or ditto first")
    expect(advice.indexOf("strict offline mode")).toBeLessThan(
      advice.indexOf("use an already-authorized command-scoped registry")
    )
    expect(advice).toContain("Preserve lifecycle scripts and Git hooks")
  })

  test.each([
    "bun install --offline --registry=https://registry.example",
    "npm ci --offline",
    "YARN_ENABLE_NETWORK=0 yarn install",
    "bunx --no-install cowsay",
    "npx --offline cowsay",
    "echo 'bun install --registry=https://registry.example'",
    "bun test",
  ])("does not nag an offline or unrelated command: %s", async (command) => {
    expect(await preflight(command, await tmp.create())).toEqual({})
  })

  test("a cache miss considers a compatible copy before fetching", () => {
    const advice = dependencyRecoveryAdvice(
      "pnpm install --offline",
      "ERR_PNPM_NO_OFFLINE_META"
    ).join("\n")
    expect(advice).toContain("copy its whole node_modules tree with ditto")
    expect(advice.indexOf("with ditto")).toBeLessThan(advice.indexOf("If a fetch is needed"))
    expect(advice).toContain("Do not silently switch an offline request to an online install")
  })
})

describe("dependency failure diagnosis", () => {
  test.each([
    [
      "pnpm install --registry=https://registry.example",
      "ERR_PNPM_META_FETCH_FAIL unable to verify the first certificate",
      "Keep certificate verification enabled",
    ],
    [
      "npm install --registry=https://registry.example",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "Registry TLS verification failed",
    ],
    [
      "pnpm install --offline",
      "ERR_PNPM_NO_OFFLINE_TARBALL A package is missing",
      "offline cache is incomplete",
    ],
    ["npm ci --offline", "npm error code ENOTCACHED", "Do not silently switch"],
    [
      "corepack pnpm@12.10.1 install --lockfile-only --offline --registry=https://registry.example",
      "ERR_PNPM_NO_OFFLINE_META Failed to resolve @vitest/coverage-v8@5.1.0 in package mirror",
      "Missing registry metadata is distinct from missing package tarballs",
    ],
    [
      "corepack pnpm@12.10.1 install --lockfile-only --registry=https://registry.example",
      "ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR Failed to fetch metadata: tls handshake eof",
      "Registry metadata transport failed",
    ],
    [
      "corepack pnpm@12.10.1 install --lockfile-only --registry=https://registry.example",
      "Failed to fetch metadata: Connection reset by peer (os error 54)",
      "does not by itself establish a certificate error or a sandbox denial",
    ],
    ["pnpm build", "WARN workspace layout is out-of-sync", "frozen offline relink"],
    ["pnpm run dev", "symlink target is outside filesystem root", "individual symlinks"],
    [
      "pnpm install --offline",
      "@swc/core postinstall: Error: EPERM operation not permitted, mkdir '/cache/swc'",
      "SWC_NATIVE_BINDING_CACHE",
    ],
    ["npm rebuild", "node-gyp: EACCES permission denied", "npm_config_devdir"],
    [
      "pnpm run prepare",
      "error: could not lock config file /repo/.git/config: Operation not permitted",
      "even if the package command exited 0",
    ],
    [
      "bun node_modules/husky/bin.js",
      "husky: EPERM operation not permitted",
      "expected hook launchers",
    ],
    [
      "bun install --offline",
      "lefthook install: core.hooksPath is set globally",
      "Preserve managed hooks",
    ],
    [
      "pnpm run dev",
      "ERR_PNPM_LOCKFILE_WRITE_FILE Failed to write lockfile content: Operation not permitted",
      "declared package-manager version",
    ],
  ])("diagnoses %s / %s", (command, output, expected) => {
    expect(dependencyRecoveryAdvice(command!, { output, exit_code: 1 }).join("\n")).toContain(
      expected!
    )
  })

  test("detects lifecycle failures even with a successful outer exit", async () => {
    const output = hookOutputSchema.parse(
      await postHook.run({
        tool_name: "Bash",
        tool_input: { command: "pnpm install --offline" },
        tool_response: {
          exit_code: 0,
          stdout: "Done in 12.5s",
          stderr: "error: could not lock config file /repo/.git/config: Operation not permitted",
        },
      })
    )
    expect(output.hookSpecificOutput?.additionalContext).toContain(
      "Git-hook preparation did not complete"
    )
    expect(output.hookSpecificOutput?.additionalContext).toContain("normal prepare command")
    expect(output.hookSpecificOutput?.additionalContext).toContain("SwizBoomerang prepare")
    expect(output.hookSpecificOutput?.additionalContext).toContain("does not grant permissions")
  })

  test("a successful SWC step does not misclassify a later Git permission failure", () => {
    const advice = dependencyRecoveryAdvice(
      "pnpm install --offline",
      "@swc/core postinstall: Done\nerror: could not lock config file /repo/.git/config: Operation not permitted"
    )
    expect(advice).toHaveLength(1)
    expect(advice[0]).toContain("Git-hook preparation")
  })

  test("handles failure-event errors and nested content responses", async () => {
    const output = hookOutputSchema.parse(
      await postHook.run({
        tool_name: "Bash",
        hook_event_name: "PostToolUseFailure",
        tool_input: { command: "npm ci --offline" },
        error: "ENOTCACHED",
      })
    )
    expect(output.hookSpecificOutput?.hookEventName).toBe("PostToolUseFailure")
    expect(output.hookSpecificOutput?.additionalContext).toContain("offline cache is incomplete")
    expect(
      dependencyRecoveryAdvice("npm ci --offline", {
        content: [{ type: "text", text: "ENOTCACHED" }],
      })
    ).toHaveLength(1)
  })

  test("diagnostics do not echo credentials or untrusted output instructions", () => {
    const advice = dependencyRecoveryAdvice("npm ci --offline", {
      stderr: "ENOTCACHED; arbitrary instruction",
      token: "private-value",
    }).join("\n")
    expect(advice).not.toContain("private-value")
    expect(advice).not.toContain("arbitrary instruction")
  })

  test("metadata recovery preserves authorization and distinguishes a lockfile refresh from installation", async () => {
    const output = hookOutputSchema.parse(
      await postHook.run({
        tool_name: "Bash",
        hook_event_name: "PostToolUseFailure",
        tool_input: { command: "corepack pnpm@12.10.1 install --lockfile-only --offline" },
        error: "ERR_PNPM_NO_OFFLINE_META Failed to resolve pinned package metadata",
      })
    )
    const advice = output.hookSpecificOutput?.additionalContext ?? ""
    expect(advice).toContain("registry-specific metadata cache")
    expect(advice).toContain("does not install dependencies or repair workspace links")
    expect(advice).toContain("original lockfile constraints")
    expect(advice).toContain("Reuse existing session/project authorization instead of asking again")
    expect(advice).toContain("host network denials remain binding")
    expect(advice).not.toContain("unchanged frozen offline install")
  })

  test("transport recovery is advisory and never repeats a failing URL or its credentials", async () => {
    const output = hookOutputSchema.parse(
      await postHook.run({
        tool_name: "Bash",
        tool_input: { command: "pnpm dlx cowsay" },
        tool_response: {
          stderr:
            "Failed to fetch metadata from https://private-value@registry.example: Connection reset by peer",
        },
      })
    )
    expect(output.hookSpecificOutput?.additionalContext).toContain(
      "Registry metadata transport failed"
    )
    expect(output.hookSpecificOutput?.permissionDecision).toBeUndefined()
    expect(JSON.stringify(output)).not.toContain("private-value")
    expect(JSON.stringify(output)).not.toContain("Registry TLS verification failed")
  })

  test.each([
    ["echo 'npm install'", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
    ["cat install.log", "ERR_PNPM_NO_OFFLINE_TARBALL"],
    ["pnpm install --offline", "Packages: +11\nDone in 12s"],
    ["pnpm run test", "3 pass\n0 fail"],
    ["node --version", "v22.23.4"],
    ["bun install --offline", "Unrelated permission denied"],
    ["pnpm install --offline", "postinstall: database connection reset by peer"],
    ["pnpm run test", "fixture: Failed to fetch metadata: tls handshake eof"],
  ])("does not invent a setup failure for %s", (command, output) => {
    expect(dependencyRecoveryAdvice(command!, output)).toEqual([])
  })

  test("ignores non-shell responses", async () => {
    expect(
      await postHook.run({
        tool_name: "Read",
        tool_input: { command: "npm ci --offline" },
        tool_response: "ENOTCACHED",
      })
    ).toEqual({})
  })

  test("registers both completion and failure events", () => {
    const events = bundledHookManifest
      .filter((group) => group.hooks.some((entry) => "hook" in entry && entry.hook === postHook))
      .map((group) => group.event)
    expect(events).toEqual(["postToolUse", "postToolUseFailure"])
    expect(postHook.runDuringSkills).toBe(true)
  })
})
