import { describe, expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { HookDef, HookGroup } from "../../../hook-types.ts"
import { useTempDir } from "../../../utils/test-utils.ts"
import { checkInstalledConfigScripts } from "./config-scripts.ts"
import { checkHookScripts } from "./hook-scripts.ts"
import { checkManifestHandlers } from "./manifest-paths.ts"
import { checkScriptExecutePermissions } from "./script-permissions.ts"

const { create: createTempDir } = useTempDir("swiz-doctor-hooks-")

const DISPATCH = "command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch --agent claude stop Stop"
const SWIZ_PATH = "/fake/bin/swiz"

function inlineHook(name: string, run: unknown = () => ({})): HookDef {
  return { hook: { name, event: "stop", run } } as unknown as HookDef
}

function group(...hooks: HookDef[]): HookGroup {
  return { event: "stop", hooks }
}

describe("Hook scripts check", () => {
  test("counts the hooks registered in the real manifest", async () => {
    const result = await checkHookScripts({ projectGroups: [] })
    expect(result.status).toBe("pass")
    expect(result.detail).toMatch(/^[1-9]\d* hook registrations/)
  })

  test("fails when no hooks are registered", async () => {
    for (const groups of [[], [group()]]) {
      const result = await checkHookScripts({ groups, projectGroups: [] })
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("no hooks registered")
    }
  })

  test("fails when a file-based manifest hook is missing", async () => {
    const result = await checkHookScripts({
      groups: [group(inlineHook("present"), { file: "does-not-exist.ts" })],
      projectGroups: [],
    })
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("does-not-exist.ts")
  })

  test("resolves project hook files against the project root", async () => {
    const cwd = await createTempDir()
    await writeFile(join(cwd, "local-hook.ts"), "")
    const groups = [group(inlineHook("present"))]
    const found = await checkHookScripts({
      groups,
      projectGroups: [group({ file: "local-hook.ts" })],
      cwd,
    })
    expect(found.status).toBe("pass")
    expect(found.detail).toContain("1 project hook file")

    const missing = await checkHookScripts({
      groups,
      projectGroups: [group({ file: "gone.ts" })],
      cwd,
    })
    expect(missing.status).toBe("fail")
    expect(missing.detail).toContain("gone.ts")
  })
})

describe("Manifest handler check", () => {
  test("verifies the handlers in the real manifest", () => {
    const result = checkManifestHandlers()
    expect(result.status).toBe("pass")
    expect(result.detail).toMatch(/^all [1-9]\d* inline handlers/)
  })

  test("fails on an empty manifest", () => {
    expect(checkManifestHandlers([]).status).toBe("fail")
  })

  test("fails when a handler cannot be called", () => {
    const result = checkManifestHandlers([group(inlineHook("ok"), inlineHook("broken", null))])
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("broken")
  })

  test("fails when a hook has no name or no definition", () => {
    const undefinedImport = { hook: undefined } as unknown as HookDef
    for (const hook of [inlineHook(" "), undefinedImport]) {
      const result = checkManifestHandlers([group(hook)])
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("stop")
    }
  })

  test("allows one hook on several events but not two hooks sharing an id", () => {
    const shared = inlineHook("shared")
    expect(checkManifestHandlers([group(shared), group(shared)]).status).toBe("pass")

    const clash = checkManifestHandlers([group(shared), group(inlineHook("shared"))])
    expect(clash.status).toBe("fail")
    expect(clash.detail).toContain("shared")
  })
})

describe("installed hook command checks", () => {
  test("reports the dispatch command count and the swiz it resolves to", async () => {
    const options = { commands: [DISPATCH, DISPATCH], swizPath: SWIZ_PATH }
    const config = await checkInstalledConfigScripts(options)
    expect(config.status).toBe("pass")
    expect(config.detail).toContain("2 dispatch commands")
    expect(config.detail).toContain(SWIZ_PATH)

    const permissions = await checkScriptExecutePermissions(false, options.commands)
    expect(permissions.status).toBe("pass")
    expect(permissions.detail).toContain("2 dispatch commands")
  })

  test("warns when dispatch commands are installed but swiz is not on PATH", async () => {
    const result = await checkInstalledConfigScripts({ commands: [DISPATCH], swizPath: null })
    expect(result.status).toBe("warn")
    expect(result.detail).toContain("not on PATH")
  })

  test("does not pass when nothing is installed", async () => {
    const config = await checkInstalledConfigScripts({ commands: [], swizPath: SWIZ_PATH })
    expect(config.status).toBe("warn")
    expect(config.detail).toContain("swiz install")
    for (const fix of [false, true]) {
      expect((await checkScriptExecutePermissions(fix, [])).status).toBe("warn")
    }
  })

  test("still checks script files referenced beside dispatch commands", async () => {
    const script = join(await createTempDir(), "custom.ts")
    const commands = [DISPATCH, `bun ${script}`]
    const options = { commands, swizPath: SWIZ_PATH }
    expect((await checkInstalledConfigScripts(options)).status).toBe("fail")

    await writeFile(script, "", { mode: 0o644 })
    expect((await checkInstalledConfigScripts(options)).status).toBe("fail")
    expect((await checkScriptExecutePermissions(false, commands)).status).toBe("warn")

    await chmod(script, 0o755)
    expect((await checkInstalledConfigScripts(options)).status).toBe("pass")
    const permissions = await checkScriptExecutePermissions(false, commands)
    expect(permissions).toMatchObject({ status: "pass", detail: "all 1 scripts are executable" })
  })
})
