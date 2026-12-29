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
    "bun.exe install",
    '"/project/node_modules/bun/bin/bun.exe" install',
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
    "corepack pnpm@12.10.1 install --lockfile-only",
    "corepack yarn@4.0.0 add lodash",
    "env CI=1 corepack pnpm@12.10.1 add lodash",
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
    "swiz boomerang -- /opt/homebrew/bin/bun install",
    "swiz boomerang -- /project/node_modules/bun/bin/bun.exe install",
    "swiz boomerang --cwd /project --timeout 30 -- /usr/local/bin/pnpm add alpha",
    "swiz boomerang --env npm_config_registry=https://registry.example -- /bin/sh -c 'env -i npm install'",
    "npm_config_registry=https://registry.example swiz boomerang -- /usr/local/bin/npm install",
    "swiz boomerang --env NOTE=--offline -- /usr/local/bin/bunx cowsay",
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
    "swiz boomerang -- /opt/homebrew/bin/bun install --offline",
    "swiz boomerang -- /usr/local/bin/npm install --registry=https://registry.example",
    "swiz boomerang --env npm_config_registry=https://registry.example -- /usr/local/bin/npx cowsay",
    "swiz boomerang --env YARN_ENABLE_NETWORK=0 -- /usr/local/bin/yarn install",
    "swiz boomerang -- /bin/echo 'npm install'",
    "echo 'swiz boomerang -- /usr/local/bin/npm install'",
    "swiz boomerang --help",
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
    "bun.exe install --offline",
    "bun.exe install --registry=https://registry.example",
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
    "corepack pnpm@12.10.1 install --registry=https://registry.example",
    "corepack pnpm@12.10.1 install --lockfile-only --offline",
    "YARN_ENABLE_NETWORK=0 corepack yarn@4.0.0 install",
    "echo 'corepack pnpm@12.10.1 install'",
    "corepack pnpm@12.10.1 --version",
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
    "bun.exe test",
    "bun.exe.sh install",
    "echo 'bun.exe install'",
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

describe("package runner registry requirement", () => {
  test.each([
    "npx cowsay hello",
    "npx -y cowsay",
    "npx -p typescript tsc --version",
    "npx -ptypescript -c 'tsc --version'",
    "npx -p=typescript --call 'tsc --version'",
    "npx --package=typescript --call 'tsc --version'",
    "npm exec cowsay",
    "npm -- exec cowsay",
    "npm -- exec cowsay --registry=https://registry.example",
    "npm x -- cowsay --help",
    "npm --package typescript exec -- tsc --version",
    "pnpm dlx cowsay",
    "pnpm --package typescript dlx tsc --version",
    "pnpm --filter app dlx cowsay",
    "pnpx cowsay",
    "pnx cowsay",
    "bunx cowsay",
    "bun x cowsay",
    "bun.exe x cowsay",
    "bun --cwd packages/app x cowsay",
    "bunx -p typescript tsc --version",
    "yarn dlx cowsay",
    "yarn dlx -p typescript tsc --version",
    "corepack pnpm dlx cowsay",
    "corepack pnpm@12.10.1 dlx cowsay",
    "corepack pnpx@12.10.1 cowsay",
    "env CI=1 /usr/local/bin/npx cowsay",
    "sh -c 'bunx cowsay'",
    "npx cowsay --registry=https://registry.example",
    "pnpm dlx cowsay --registry=https://registry.example",
    "bunx cowsay --registry=https://registry.example",
    "npx cowsay --offline",
    "pnpm dlx cowsay --offline",
    "bunx cowsay --no-install",
    "npx cowsay --help",
    "pnpm dlx cowsay --version",
    "bunx cowsay --help",
    "npm exec -- cowsay --offline --registry=https://registry.example",
    "npx -- cowsay --offline",
    "bunx -- cowsay --no-install",
    "npx --package '--offline' cowsay",
    "bunx --env-file '--offline' cowsay",
    "pnpm --package '--registry=https://registry.example' dlx cowsay",
    "npm exec --package cowsay -c 'echo --offline'",
    "npx --offline=false cowsay",
    "npm_config_offline=true npx --no-offline cowsay",
    "bunx --prefer-offline cowsay",
    "bunx --no-install=false cowsay",
    "npx --no-install cowsay",
    "npx --no cowsay",
    "yarn dlx --offline cowsay",
    "npx --registry= cowsay",
    "npm_config_registry=https://registry.example npx --registry= cowsay",
    "npx --offline cowsay && bunx cowsay",
    "echo --registry=https://registry.example; pnpm dlx cowsay",
    "bunx cowsay > --offline",
  ])("blocks %s", (command) => {
    expect(findInstallWithoutRegistry(command)).not.toBeNull()
  })

  test.each([
    "npx --registry=https://registry.example cowsay",
    "npx --registry https://registry.example -p typescript tsc --version",
    "npm exec cowsay --registry=https://registry.example",
    "npm --registry=https://registry.example x -- cowsay --help",
    "npm --registry=https://registry.example -- exec cowsay",
    "pnpm --registry=https://registry.example dlx cowsay",
    "pnpm dlx --registry https://registry.example cowsay",
    "corepack pnpm@12.10.1 --registry=https://registry.example dlx cowsay",
    "corepack pnpm@12.10.1 --offline dlx cowsay",
    "pnpx --registry=https://registry.example cowsay",
    "pnx --registry=https://registry.example cowsay",
    "bunx --registry=https://registry.example cowsay",
    "bun --registry=https://registry.example x cowsay",
    "bun x --registry=https://registry.example cowsay",
    "npm_config_registry=https://registry.example npx cowsay",
    "NPM_CONFIG_REGISTRY=https://registry.example pnpm dlx cowsay",
    "NPM_CONFIG_REGISTRY=https://registry.example bunx cowsay",
    "YARN_NPM_REGISTRY_SERVER=https://registry.example yarn dlx cowsay",
    "npx --offline cowsay",
    "npx --offline=true cowsay",
    "npm exec --offline -- cowsay --help",
    "npm_config_offline=true npx cowsay",
    "pnpm --offline dlx cowsay",
    "pnpm dlx --offline cowsay",
    "NPM_CONFIG_OFFLINE=true pnpm dlx cowsay",
    "bunx --no-install cowsay",
    "bun x --no-install -p typescript tsc --version",
    "bun.exe x --no-install cowsay",
    "bunx --offline cowsay",
    "YARN_ENABLE_NETWORK=0 yarn dlx cowsay",
    "npx --help",
    "npx --version",
    "pnpm dlx --help",
    "bunx --help",
    "bun x --help",
    "yarn dlx --help",
    "npx -c 'echo hello'",
    "npm exec --call 'echo hello'",
    "npx",
    "npm exec",
    "pnpm dlx",
    "bunx",
    "pnpm exec cowsay",
    "yarn exec cowsay",
    "bun run cowsay",
    "command -v bunx",
    "printf '%s' 'pnpm dlx cowsay'",
    "cat <<'EOF'\nnpx cowsay\nEOF",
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

  test.each(["Bash", "Shell", "run_shell_command", "exec_command", "shell_command"])(
    "blocks installs through %s with actionable guidance",
    async (tool_name) => {
      const output = hookOutputSchema.parse(
        await hook.run({ tool_name, tool_input: { command: "bun install" } }, {})
      )
      expect(output.hookSpecificOutput?.permissionDecision).toBe("deny")
      const reason = output.hookSpecificOutput?.permissionDecisionReason ?? ""
      expect(reason).toContain("--registry")
      expect(reason).toContain("--offline")
      expect(reason).toContain("ditto")
      expect(reason).toContain("same lockfile")
      expect(reason).toContain("before the package")
      expect(reason).toContain("bunx --no-install")
      expect(reason).toContain("does not require fresh approval")
      expect(reason).toContain("Prefer offline installs or ditto first")
      expect(reason.indexOf("Offline installs are allowed")).toBeLessThan(
        reason.indexOf("Use --registry=")
      )
      expect(reason.indexOf('ditto "/path/to/existing-worktree')).toBeLessThan(
        reason.indexOf("Use --registry=")
      )
    }
  )

  test("ignores non-shell tools", async () => {
    expect(
      await hook.run({ tool_name: "Read", tool_input: { command: "bun install" } }, {})
    ).toEqual({})
  })

  test.each(["bun install", "npx cowsay", "pnpm dlx cowsay", "bunx cowsay"])(
    "emits a standalone denial for %s",
    async (command) => {
      const result = await runHook(
        "hooks/pretooluse-install-registry.ts",
        {
          tool_name: "Bash",
          tool_input: { command },
        },
        { SWIZ_CAPTURE_INCOMING: "0", AI_TEST_NO_BACKEND: "1" }
      )
      expect(result.exitCode).toBe(0)
      expect(result.decision).toBe("deny")
      expect(result.reason).toContain("ditto")
    }
  )
})
