import { describe, expect, test } from "bun:test"
import { bundledHookManifest } from "../src/manifest.ts"
import { hookOutputSchema } from "../src/schemas.ts"
import { runHook } from "../src/utils/test-utils.ts"
import hook, { findInstallWithoutRegistry } from "./pretooluse-install-registry.ts"

describe("install registry requirement", () => {
  test.each([
    "npm install",
    "npm i lodash",
    "npm add lodash",
    "npm ci",
    "npm clean-install",
    "npm install-test",
    "npm -g install typescript",
    "npm --prefix packages/app install",
    "yarn",
    "yarn install",
    "yarn add lodash",
    "yarn --cwd packages/app install",
    "yarn global add typescript",
    "yarn workspace app add lodash",
    "pnpm install",
    "pnpm i",
    "pnpm add lodash",
    "pnpm --filter app install",
    "pnpm -r install",
    "pnpm -w install",
    "pnpm --workspace add lodash",
    "npm -w app install",
    "pnpm recursive install",
    "bun install",
    "bun i",
    "bun add lodash",
    "bun a lodash",
    "bun ci",
    "bun --cwd packages/app install",
    "CI=1 bun install",
    "env CI=1 npm install",
    "env -S 'bun install'",
    "command pnpm install",
    "sudo -u builder npm install",
    "corepack yarn install",
    "/usr/local/bin/bun install",
    "env -C /project command bun install",
    "nice -n 10 pnpm install",
    "if true; then bun install; fi",
    "(bun install)",
    "{ bun install; }",
    "sh -c 'npm install'",
    "bash -lc 'pnpm install'",
    "sh --command='bun install'",
    "npm_config_registry=https://registry.example env -i npm install",
    "npm_config_registry=https://registry.example env -u npm_config_registry npm install",
    "npm_config_registry=https://registry.example env --unset=npm_config_registry npm install",
    'echo "$(bun install)"',
    "result=$(npm install)",
    "echo `yarn install`",
    "bun \\\n install",
    "bun install --prefer-offline",
    "pnpm install --frozen-lockfile",
    "npm install --offline=false",
    "npm install --offline false",
    "bun install --no-offline",
    "npm install --offline --no-offline",
    "npm install --offline=true --offline=false",
    "npm_config_offline=true npm install --offline=false",
    "YARN_ENABLE_NETWORK=1 yarn install",
    "YARN_ENABLE_OFFLINE_MODE=0 yarn install",
    "npm install --registry",
    "npm install --registry=",
    'npm install --registry ""',
    'npm install --registry " "',
    "npm install --registry --ignore-scripts",
    "npm install --registry=https://registry.example --registry=",
    "npm_config_registry=https://registry.example npm install --registry=",
    "YARN_NPM_REGISTRY_SERVER= yarn install",
    "bun install # --registry=https://registry.example",
    "bun install # --offline",
    "bun install '--registry=https://registry.example --offline' --registry=",
    'npm install "--registry https://registry.example"',
    "npm install -- --registry=https://registry.example",
    "npm install -- --offline",
    "npm install --cache '--registry=https://registry.example'",
    "npm install > --registry=https://registry.example",
    "npm install 2> --offline",
    "npm install>--offline",
    "npm install> --registry=https://registry.example",
    "npm>install.log install",
    "npm install --registry=https://registry.example && bun install",
    "npm install --offline; yarn add lodash",
    "bun install | tee --offline",
    "echo --registry=https://registry.example && bun install",
    "npm_config_registry=https://registry.example true; npm install",
    "npm_config_offline=true true && npm install",
    "cat <<'EOF'\n--registry=https://registry.example\nEOF\nbun install",
    "sh <<'EOF'\nbun install\nEOF",
    "cat <<EOF\n$(bun install)\nEOF",
  ])("blocks %s", (command) => {
    expect(findInstallWithoutRegistry(command)).not.toBeNull()
  })

  test.each([
    "npm install --registry=https://registry.example",
    "npm --registry https://registry.example ci",
    "yarn install --registry='https://registry.example'",
    "pnpm --filter app add lodash --registry https://registry.example",
    'bun install --registry "https://registry.example"',
    'bun install --registry="$REGISTRY"',
    "npm_config_registry=https://registry.example npm install",
    "NPM_CONFIG_REGISTRY=https://registry.example pnpm install",
    "NPM_CONFIG_REGISTRY=https://registry.example bun install",
    "env YARN_NPM_REGISTRY_SERVER=https://registry.example yarn install",
    "YARN_REGISTRY=https://registry.example yarn add lodash",
    "npm install --offline",
    "yarn install --offline",
    "pnpm install --offline",
    "bun install --offline",
    "bun ci --offline",
    "npm install --offline=true",
    "npm install --no-offline --offline",
    "npm --offline install",
    "npm_config_offline=true npm ci",
    "NPM_CONFIG_OFFLINE=true pnpm install",
    "YARN_ENABLE_NETWORK=0 yarn install",
    "YARN_ENABLE_NETWORK=false yarn",
    "YARN_ENABLE_OFFLINE_MODE=1 yarn install",
    "bun install --registry=https://registry.example && npm ci --offline",
    "sh -c 'bun install --offline'",
    "corepack pnpm install --registry=https://registry.example",
    "env -S 'bun install --offline'",
    "npm install --offline>install.log",
    "npm install --registry=https://registry.example>install.log",
    "npm install 2>install.log --offline",
    "NPM_CONFIG_REGISTRY=https://registry.example sh -c 'npm install && pnpm install'",
    "YARN_ENABLE_NETWORK=0 sh -c 'yarn install'",
    "pnpm -w install --offline",
    "npm -w app install --registry=https://registry.example",
    "toString",
    "constructor",
    "hasOwnProperty",
    "npm test",
    "npm run install",
    "pnpm run install",
    "yarn run install",
    "bun run install",
    "bun test",
    "bun scripts/install.ts",
    "bun --version",
    "yarn --version",
    "npm install --help",
    "pnpm help install",
    "npm config set registry https://registry.example",
    "echo npm install",
    "printf '%s' 'bun install'",
    "rg 'npm install' README.md",
    "echo '$(bun install)'",
    "# bun install; npm install\nbun test",
    "cat <<'EOF'\nbun install\nEOF",
    "cat <<EOF\nnpm install\nEOF",
    'ditto "/worktree/node_modules" "/project/node_modules"',
    "command -v npm",
    "command -v yarn",
    "",
  ])("allows %s", (command) => {
    expect(findInstallWithoutRegistry(command)).toBeNull()
  })
})

describe("install registry hook integration", () => {
  test("is registered once as a synchronous shell hook", () => {
    const entries = bundledHookManifest.flatMap((group) =>
      group.hooks
        .filter((entry) => "hook" in entry && entry.hook === hook)
        .map((entry) => ({ group, entry }))
    )
    expect(entries).toHaveLength(1)
    expect(entries[0]!.group.event).toBe("preToolUse")
    expect(entries[0]!.group.matcher).toBe("Bash")
    expect(hook.async).not.toBe(true)
  })

  test.each([
    "Bash",
    "Shell",
    "run_shell_command",
    "exec_command",
    "shell_command",
  ])("blocks installs through %s with actionable guidance", async (tool_name) => {
    const output = hookOutputSchema.parse(
      await hook.run({ tool_name, tool_input: { command: "bun install" } }, {})
    )
    expect(output.hookSpecificOutput?.permissionDecision).toBe("deny")
    const reason = output.hookSpecificOutput?.permissionDecisionReason ?? ""
    expect(reason).toContain("--registry")
    expect(reason).toContain("--offline")
    expect(reason).toContain("ditto")
    expect(reason).toContain("same lockfile")
  })

  test("ignores non-shell tools", async () => {
    expect(
      await hook.run({ tool_name: "Read", tool_input: { command: "bun install" } }, {})
    ).toEqual({})
  })

  test("emits a standalone denial", async () => {
    const result = await runHook(
      "hooks/pretooluse-install-registry.ts",
      {
        tool_name: "Bash",
        tool_input: { command: "bun install" },
      },
      { SWIZ_CAPTURE_INCOMING: "0", AI_TEST_NO_BACKEND: "1" }
    )
    expect(result.exitCode).toBe(0)
    expect(result.decision).toBe("deny")
    expect(result.reason).toContain("ditto")
  })
})
