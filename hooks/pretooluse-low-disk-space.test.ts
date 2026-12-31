import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { getDaemonPort } from "../src/commands/daemon/daemon-admin.ts"
import { spawnWithTimeout } from "../src/utils/process-utils.ts"
import { runBashHook, useTempDir } from "../src/utils/test-utils.ts"
import {
  classifyScriptName,
  type DiskHeavyCategory,
  evaluateLowDiskSpace,
  findDiskHeavyCommand,
} from "./pretooluse-low-disk-space.ts"

const HOOK = "hooks/pretooluse-low-disk-space.ts"
const LOW_DISK_BYTES = 2 * 1024 ** 3
const REQUIRED_DISK_BYTES = 5 * 1024 ** 3
const REQUIRED_MEMORY_BYTES = 2 * 1024 ** 3
const enoughMemory = { memory: () => Promise.resolve(REQUIRED_MEMORY_BYTES) }
const temp = useTempDir("swiz-disk-space-")
// Only pass this command as data. Never invoke Finder in a test.
const emptyTrash = `osascript -e 'tell application "Finder" to empty trash'`

function shellInput(command: string, toolName = "Bash") {
  return {
    tool_name: toolName,
    tool_input: { command },
    cwd: process.cwd(),
    session_id: "test-low-disk-space",
  }
}

function evaluateWithDisk(command: string, free: number | null, toolName = "Bash") {
  const input = shellInput(command, toolName)
  return evaluateLowDiskSpace(input, () => Promise.resolve(free), enoughMemory)
}

function evaluateWithMemory(command: string, available: number | null, free = REQUIRED_DISK_BYTES) {
  return evaluateLowDiskSpace(shellInput(command), () => Promise.resolve(free), {
    memory: () => Promise.resolve(available),
  })
}

describe("pretooluse-low-disk-space", () => {
  describe("findDiskHeavyCommand — primary pnpm commands", () => {
    const cases: Array<[string, DiskHeavyCategory]> = [
      ["pnpm dev", "dev"],
      ["pnpm build", "build"],
      ["pnpm typecheck", "typecheck"],
      ["pnpm lint", "lint"],
      ["pnpm run dev", "dev"],
      ["pnpm run build", "build"],
      ["pnpm run typecheck", "typecheck"],
      ["pnpm run lint", "lint"],
      ["pnpm --filter @org/web dev", "dev"],
      ["pnpm --filter=@org/web run build", "build"],
      ["pnpm -r build", "build"],
      ["pnpm -C packages/app typecheck", "typecheck"],
      ["pnpm --dir apps/web lint:fix", "lint"],
      ["pnpm dev:web", "dev"],
      ["pnpm build:prod", "build"],
      ["pnpm type-check", "typecheck"],
      ["pnpm check-types", "typecheck"],
      ["pnpm check:types", "typecheck"],
      ["pnpm check", "lint"],
      ["pnpm exec lint-staged --concurrent false", "lint"],
      ["pnpm recursive --filter web run ci:build:production", "build"],
      ["pnpm r --parallel run api:type-check:ci", "typecheck"],
      ["pnpm run --if-present check:types:ci", "typecheck"],
      ["pnpm -r exec tsc --checkers 1", "typecheck"],
      ["pnpm lint:eslint:fix", "lint"],
      ["pnpm --filter=@org/web link ../lib", "link"],
      ["pnpm run packages:link:local", "link"],
    ]

    test.each(cases)("detects %s as %s", (command, expectedCategory) => {
      const match = findDiskHeavyCommand(command)
      expect(match?.category).toBe(expectedCategory)
    })
  })

  describe("findDiskHeavyCommand — package manager & runner equivalents", () => {
    const cases: Array<[string, DiskHeavyCategory]> = [
      // npm
      ["npm run dev", "dev"],
      ["npm run build", "build"],
      ["npm run typecheck", "typecheck"],
      ["npm run lint", "lint"],
      ["npm --prefix apps/web run build", "build"],
      ["npm -w web run dev", "dev"],
      ["npm link ./local", "link"],
      ["npm ln --global", "link"],
      ["npm run link", "link"],
      ["npm run web:bundle:prod", "build"],
      ["npm exec -- tsc --noEmit", "typecheck"],
      ["npm exec -c 'eslint .'", "lint"],
      // yarn
      ["yarn dev", "dev"],
      ["yarn build", "build"],
      ["yarn typecheck", "typecheck"],
      ["yarn lint", "lint"],
      ["yarn run build", "build"],
      ["yarn workspace @app/web dev", "dev"],
      ["yarn workspaces run build", "build"],
      ["yarn workspaces foreach -A run lint", "lint"],
      ["yarn workspaces foreach -A -p -j 4 run build", "build"],
      ["yarn workspace @app/web link ../lib", "link"],
      ["yarn dlx next build", "build"],
      // bun
      ["bun dev", "dev"],
      ["bun run dev", "dev"],
      ["bun build src/index.ts --outdir dist", "build"],
      ["bun run build", "build"],
      ["bun run typecheck", "typecheck"],
      ["bun run lint", "lint"],
      ["bun run lint:eslint", "lint"],
      ["bun --cwd apps/web run build", "build"],
      ["bun x tsc --noEmit", "typecheck"],
      ["bun link", "link"],
      ["bun run --preload ./env.ts scripts/typecheck.ts", "typecheck"],
      ["bunx --bun tsc --build", "typecheck"],
      ["npx --prefix apps/web tsc --noEmit", "typecheck"],
      ["npx --yes @typescript/native-preview@latest --noEmit", "typecheck"],
      // npx / pnpx / bunx / pnpm exec / pnpm dlx
      ["npx tsc --noEmit", "typecheck"],
      ["npx --yes eslint .", "lint"],
      ["npx -c 'next build'", "build"],
      ["pnpx next@15 dev", "dev"],
      ["bunx @biomejs/biome check .", "lint"],
      ["pnpm exec vite build", "build"],
      ["pnpm dlx oxlint", "lint"],
      // corepack / node --run / deno
      ["corepack pnpm build", "build"],
      ["corepack pnpm@10.4.1 run build", "build"],
      ["node --max-old-space-size=4096 ./scripts/lint-eslint.mjs", "lint"],
      ["tsx scripts/compile.ts", "build"],
      ["./scripts/build.sh", "build"],
      ["bash ./scripts/typecheck.sh", "typecheck"],
      ["node --run build", "build"],
      ["node --run=typecheck", "typecheck"],
      ["deno task dev", "dev"],
      ["deno lint", "lint"],
      ["deno check src/main.ts", "typecheck"],
      ["deno compile main.ts", "build"],
    ]

    test.each(cases)("detects %s as %s", (command, expectedCategory) => {
      const match = findDiskHeavyCommand(command)
      expect(match?.category).toBe(expectedCategory)
    })
  })

  describe("findDiskHeavyCommand — orchestrators & task runners", () => {
    const cases: Array<[string, DiskHeavyCategory]> = [
      ["turbo dev", "dev"],
      ["turbo run build", "build"],
      ["turbo run build --filter=web", "build"],
      ["turbo run web#typecheck", "typecheck"],
      ["pnpm turbo run lint", "lint"],
      ["npx turbo build", "build"],
      ["nx build web", "build"],
      ["nx run web:dev", "dev"],
      ["nx run web:build:production", "build"],
      ["pnpm exec turbo run test web#typecheck --filter=web", "typecheck"],
      ["nx run-many --target=typecheck", "typecheck"],
      ["nx run-many -t lint", "lint"],
      ["nx affected --targets=build,test", "build"],
      ["nx affected:lint", "lint"],
      ["lerna run build", "build"],
      ["moon run :build", "build"],
      ["moon check", "lint"],
      ["make build", "build"],
      ["make dev", "dev"],
      ["just lint", "lint"],
      ["just typecheck", "typecheck"],
    ]

    test.each(cases)("detects %s as %s", (command, expectedCategory) => {
      const match = findDiskHeavyCommand(command)
      expect(match?.category).toBe(expectedCategory)
    })
  })

  describe("findDiskHeavyCommand — direct compiler/bundler/linter escape hatches", () => {
    const cases: Array<[string, DiskHeavyCategory]> = [
      ["tsc --noEmit", "typecheck"],
      ["tsgo --noEmit", "typecheck"],
      ["vue-tsc --noEmit", "typecheck"],
      ["svelte-check", "typecheck"],
      ["eslint .", "lint"],
      ["biome check .", "lint"],
      ["biome lint src", "lint"],
      ["biome ci .", "lint"],
      ["oxlint src", "lint"],
      ["stylelint '**/*.css'", "lint"],
      ["next dev", "dev"],
      ["next build", "build"],
      ["next lint", "lint"],
      ["vite", "dev"],
      ["vite dev", "dev"],
      ["vite build", "build"],
      ["nuxt dev", "dev"],
      ["nuxi build", "build"],
      ["nuxi typecheck", "typecheck"],
      ["astro dev", "dev"],
      ["astro build", "build"],
      ["astro check", "typecheck"],
      ["webpack --mode production", "build"],
      ["webpack-dev-server", "dev"],
      ["esbuild src/index.ts --bundle", "build"],
      ["rollup -c", "build"],
      ["tsup src/index.ts", "build"],
      ["rsbuild build", "build"],
      ["storybook dev -p 6006", "dev"],
      ["wrangler dev", "dev"],
      ["wrangler pages dev ./dist", "dev"],
      ["wrangler deploy", "build"],
      ["cargo build", "build"],
      ["cargo check", "typecheck"],
      ["cargo clippy", "lint"],
      ["go build ./...", "build"],
      ["go vet ./...", "lint"],
      ["cargo +nightly build --release", "build"],
      ["swift build -c release", "build"],
      ["xcrun --sdk macosx swiftc -typecheck Sources/App.swift", "typecheck"],
      ["xcodebuild -scheme App clean build", "build"],
      ["xcodebuild -scheme App archive", "build"],
      ["cmake --build out --parallel", "build"],
      ["./gradlew clean :app:assembleDebug", "build"],
      ["gradle :app:lintRelease", "lint"],
      ["./gradlew :app:linkReleaseFrameworkIosArm64", "link"],
      ["clang++ -c app.cpp", "build"],
      ["/usr/bin/ld -o app app.o", "link"],
      ["ld.lld -o app app.o", "link"],
      ["wasm-ld --no-entry mod.o", "link"],
      ["./node_modules/.bin/tsc.cmd -p tsconfig.json", "typecheck"],
      // Direct paths & node_modules entrypoints
      ["./node_modules/.bin/tsc --noEmit", "typecheck"],
      ["node_modules/.bin/eslint .", "lint"],
      ["/opt/homebrew/bin/pnpm build", "build"],
      ["node ./node_modules/typescript/bin/tsc --noEmit", "typecheck"],
      ["node node_modules/next/dist/bin/next build", "build"],
      ["bun ./node_modules/.bin/biome check .", "lint"],
      ["$(pnpm bin)/tsc --noEmit", "typecheck"],
      ['"$(pnpm bin)"/next build', "build"],
      ["`npm bin`/eslint .", "lint"],
    ]

    test.each(cases)("detects %s as %s", (command, expectedCategory) => {
      const match = findDiskHeavyCommand(command)
      expect(match?.category).toBe(expectedCategory)
    })
  })

  describe("findDiskHeavyCommand — shell wrappers, chains, substitutions, and evasion", () => {
    const cases: Array<[string, DiskHeavyCategory]> = [
      ["NODE_ENV=production pnpm build", "build"],
      ["CI=true TURBO_FORCE=1 pnpm lint", "lint"],
      ["env NODE_ENV=production pnpm dev", "dev"],
      ["cross-env CI=true pnpm lint", "lint"],
      ['cross-env-shell CI=true "pnpm build && pnpm lint"', "build"],
      [
        "export TURBO_CONCURRENCY=2; set -o pipefail; pnpm lint && pnpm typecheck 2>&1 | tail -45",
        "lint",
      ],
      [
        "pnpm --filter=docs-web specs:check && pnpm --filter=docs-web openapi:check && " +
          "pnpm --filter=docs-web build",
        "build",
      ],
      ['env -S "pnpm build"', "build"],
      ["command pnpm typecheck", "typecheck"],
      ["exec pnpm build", "build"],
      ["nohup pnpm dev &", "dev"],
      ["timeout 60 pnpm build", "build"],
      ["nice -n 10 pnpm lint", "lint"],
      ["time pnpm typecheck", "typecheck"],
      ["dotenv -- pnpm dev", "dev"],
      ["dotenvx run -- pnpm build", "build"],
      ['sh -c "pnpm build"', "build"],
      ["bash -lc 'tsc --noEmit'", "typecheck"],
      ["bash -o pipefail -c 'pnpm typecheck | tail'", "typecheck"],
      ["pwsh -Command 'pnpm run build'", "build"],
      [`bun -e 'Bun.spawn(["pnpm","build"])'`, "build"],
      [`node --eval 'require("child_process").execSync("pnpm typecheck")'`, "typecheck"],
      [`python3 -c 'subprocess.run(["npm","link"])'`, "link"],
      [`bun - <<'EOF'\nBun.spawnSync(["pnpm","exec","lint-staged"])\nEOF`, "lint"],
      ['zsh -c "eslint ."', "lint"],
      ['eval "pnpm dev"', "dev"],
      ["echo starting && pnpm build", "build"],
      ["ls; pnpm lint", "lint"],
      ["(pnpm dev)", "dev"],
      ["{ pnpm typecheck; }", "typecheck"],
      ['echo "$(pnpm build)"', "build"],
      ["echo `tsc --noEmit`", "typecheck"],
      ["pnpm \\\n  build", "build"],
      ["\\pnpm build", "build"],
      ["'pnpm' lint", "lint"],
      ["\uFF50\uFF4E\uFF50\uFF4D build", "build"], // NFKC fullwidth "pnpm build"
      ["sh <<'EOF'\npnpm build\nEOF", "build"],
      ["cat <<EOF\n$(pnpm typecheck)\nEOF", "typecheck"],
    ]

    test.each(cases)("detects evasion form %j as %s", (command, expectedCategory) => {
      const match = findDiskHeavyCommand(command)
      expect(match?.category).toBe(expectedCategory)
    })
  })

  describe("findDiskHeavyCommand — safe / unrelated commands remain allowed", () => {
    const allowed = [
      "df -h",
      "du -sh *",
      "trash .next",
      "pnpm store prune",
      "pnpm cache delete",
      "npm cache clean --force",
      "bun pm cache rm",
      "pnpm test",
      "bun test src/foo.test.ts",
      "pnpm install",
      "bun run format",
      "bun run scripts/check-disk-space.ts",
      "pnpm check:disk",
      "biome format --write .",
      "git status",
      'git commit -m "fix pnpm build error"',
      'rg "pnpm dev" src/',
      'echo "run pnpm lint and tsc"',
      "printf '%s\\n' 'pnpm build; eslint .'",
      "sh -c \"echo 'pnpm build'\"",
      "cat <<'EOF'\npnpm build\ntsc --noEmit\nEOF",
      "pnpm --version",
      "pnpm build --help",
      "tsc --version",
      "tsc -v",
      "eslint -h",
      "biome --version",
      "command -v pnpm",
      "which eslint",
      "make clean",
      "make check",
      "link source target",
      "ln -s dir newdir",
      "npm unlink old-package",
      "pnpm why lint-staged",
      "pnpm run blink",
      "pnpm run linting-notes",
      "bun run ./build-tools/check-disk-space.ts",
      "node scripts/report.js build",
      "echo './scripts/build.sh'",
      "xcrun --find swiftc",
      "swift build --show-bin-path",
      "xcodebuild -list",
      "xcodebuild -scheme App -showBuildSettings",
      "xcodebuild clean",
      "./gradlew tasks --all",
      "gradle clean -x build",
      "ld --version",
      "npm link --help",
      `bun -e 'console.log("pnpm build")'`,
      `cat <<'EOF'\nBun.spawnSync(["pnpm","build"])\nEOF`,
    ]

    test.each(allowed)("allows %s", (command) => {
      expect(findDiskHeavyCommand(command)).toBeNull()
    })
  })

  describe("classifyScriptName", () => {
    test("classifies common variants and ignores unrelated script names", () => {
      expect(classifyScriptName("dev")).toBe("dev")
      expect(classifyScriptName("start:dev")).toBe("dev")
      expect(classifyScriptName("build:prod")).toBe("build")
      expect(classifyScriptName("type-check")).toBe("typecheck")
      expect(classifyScriptName("lint:ci")).toBe("lint")
      expect(classifyScriptName("check", { allowBareCheck: true })).toBe("lint")
      expect(classifyScriptName("check", { allowBareCheck: false })).toBeNull()
      expect(classifyScriptName("test")).toBeNull()
      expect(classifyScriptName("check:disk")).toBeNull()
    })
  })

  describe("evaluateLowDiskSpace — minimum and recovery access", () => {
    test.each(["codex", "claude"])("shows macOS recovery advice for %s", async (agent) => {
      const input = { ...shellInput("bun run build"), _agent: agent }
      const result = await evaluateLowDiskSpace(
        input,
        () => Promise.resolve(LOW_DISK_BYTES),
        enoughMemory
      )
      const reason =
        "hookSpecificOutput" in result ? result.hookSpecificOutput?.permissionDecisionReason : ""
      expect(reason).toContain("df -h")
      expect(reason?.includes("sysctl vm.swapusage")).toBe(process.platform === "darwin")
      expect(reason?.includes(emptyTrash)).toBe(process.platform === "darwin")
      if (process.platform === "darwin") {
        expect(reason).toContain("permanently")
        expect(reason).toContain("explicit approval")
      }
    })

    test.each([
      "top -l 1 -o mem -n 14 -stats pid,mem,cmprs,command",
      "pgrep -fl 'next|vitest|tsc|blender|playwright|bun test' | cut -c1-170",
      `curl -s http://localhost:${getDaemonPort()}/memory`,
    ])("allows %s to diagnose low disk space", async (command) => {
      expect(await evaluateWithDisk(command, LOW_DISK_BYTES)).toEqual({})
    })

    test("allows only the recovery action in a Codex command at zero disk and RAM", async () => {
      const check = (cmd: string) =>
        evaluateLowDiskSpace(
          {
            tool_name: "functions.exec",
            tool_input: { code: `await tools.exec_command({ cmd: ${JSON.stringify(cmd)} })` },
            cwd: process.cwd(),
          },
          () => Promise.resolve(0),
          { memory: () => Promise.resolve(0) }
        )
      expect(await check(emptyTrash)).toEqual({})
      expect(await check(`${emptyTrash} && bun run build`)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      })
    })

    test.each(["pnpm dev", "pnpm build", "pnpm typecheck", "pnpm lint", "pnpm link"])(
      "denies %s when only 2 GiB is available",
      async (command) => {
        const result = await evaluateWithDisk(command, LOW_DISK_BYTES)
        const hso = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
        expect(hso?.permissionDecision).toBe("deny")
        expect(hso?.permissionDecisionReason).toContain("2048 MiB (2.00 GiB)")
        expect(hso?.permissionDecisionReason).toContain("5 GiB (5120 MiB) minimum")
        expect(hso?.permissionDecisionReason).toContain(
          `Re-run \`${command}\` once at least 5 GiB is free.`
        )
      }
    )

    test("suggests cleanup candidates for the affected filesystem", async () => {
      const result = await evaluateWithDisk("pnpm build", LOW_DISK_BYTES)
      const reason =
        "hookSpecificOutput" in result ? result.hookSpecificOutput?.permissionDecisionReason : ""
      expect(reason).toContain("affected filesystem")
      expect(reason).toContain("`.turbo/cache`")
      expect(reason).toContain("`~/.npm/_npx`")

      const macOS = process.platform === "darwin"
      for (const suggestion of [
        "`~/Library/Caches/lima`",
        "`~/Library/Caches/Google/Chrome`",
        "`~/Library/Caches/Homebrew`",
        "`~/Library/Caches/bun`",
        "`~/Library/Application Support/Slack/Cache`",
        "`mo clean --dry-run`",
      ]) {
        expect(reason?.includes(suggestion)).toBe(macOS)
      }
    })

    test("denies at 1 byte below 5 GiB", async () => {
      const result = await evaluateWithDisk("pnpm dev", REQUIRED_DISK_BYTES - 1)
      const hso = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
      expect(hso?.permissionDecision).toBe("deny")
      expect(hso?.permissionDecisionReason).toContain("5119 MiB (4.99 GiB)")
    })

    test("allows at exactly both minima", async () => {
      const result = await evaluateWithDisk("pnpm build", REQUIRED_DISK_BYTES)
      expect(result).toEqual({})
    })

    test("allows when free space exceeds 5 GiB", async () => {
      const result = await evaluateWithDisk("pnpm lint", REQUIRED_DISK_BYTES + 1)
      expect(result).toEqual({})
    })

    test("reports the memory shortfall without suggesting disk cleanup", async () => {
      const result = await evaluateWithMemory("bun run build", REQUIRED_MEMORY_BYTES - 1)
      const output = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
      expect(output?.permissionDecision).toBe("deny")
      expect(output?.permissionDecisionReason).toContain("2047 MiB (1.99 GiB)")
      expect(output?.permissionDecisionReason).toContain("2 GiB")
      expect(output?.permissionDecisionReason).toContain("ps -axo pid,rss,comm")
      expect(output?.permissionDecisionReason).not.toContain("disk")
      expect(output?.permissionDecisionReason).not.toContain(emptyTrash)
    })

    test("reports both shortfalls in a single denial", async () => {
      const result = await evaluateWithMemory("bun run lint", null, LOW_DISK_BYTES)
      const output = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
      expect(output?.permissionDecision).toBe("deny")
      const reason = output?.permissionDecisionReason
      expect(reason).toContain("could not verify")
      expect(reason).toContain("2 GiB available RAM")
      expect(reason).toContain("5 GiB (5120 MiB)")
      expect(reason?.match(/You must act on this now/g)).toHaveLength(1)
    })

    test("requires a valid disk measurement before starting a typecheck", async () => {
      const result = await evaluateWithDisk("pnpm typecheck", null)
      expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      expect(JSON.stringify(result)).not.toContain("osascript")
    })

    test.each([
      "pnpm run ci",
      "bash scripts/verify.sh",
      "git commit -m work",
      "make all",
      "echo 'pnpm build' | sh",
      'pnpm run "$TARGET"',
      'sh -c "$COMMAND"',
      "df -h && pnpm run verify",
      "pgrep -fl 'bun test' && bun test",
      "top -l 1 | tsc --noEmit",
      'echo "$(tsc)"',
      "build-tool --help",
      "node -e 'cp.spawn(task, args)'",
      "git push origin main",
    ])("does not assume an indirect launch is safe below the floor: %s", async (command) => {
      const low = await evaluateWithDisk(command, LOW_DISK_BYTES)
      expect(low).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      const enough = await evaluateWithDisk(command, REQUIRED_DISK_BYTES)
      expect(enough).toEqual({})
      const noRam = await evaluateWithMemory(command, 0)
      expect(noRam).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    })

    test.each(["cd /volume && bun run build", "pnpm --dir=/volume build"])(
      "checks target volume for %s",
      async (command) => {
        const result = await evaluateLowDiskSpace(
          shellInput(command),
          (dir) => Promise.resolve(dir === "/volume" ? LOW_DISK_BYTES : REQUIRED_DISK_BYTES),
          enoughMemory
        )
        expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      }
    )

    test.each([
      emptyTrash,
      "pnpm store prune",
      "mo clean --dry-run",
      "df -h . && du -sh dist",
      "git status --short",
      "bun pm cache rm",
      "trash .next",
      "echo '$(tsc)'",
      "printf '%s' 'pnpm build'",
      "command -v tsc",
      "pnpm --version",
    ])("does not query disk space for %s", async (command) => {
      let called = false
      const result = await evaluateLowDiskSpace(shellInput(command), () => {
        called = true
        return Promise.resolve(0)
      })
      expect(result).toEqual({})
      expect(called).toBe(false)
    })

    test.each(["Read", "TaskCreate", "TaskUpdate"])("ignores non-shell tool %s", async (tool) => {
      let called = false
      const result = await evaluateLowDiskSpace(shellInput("pnpm build", tool), () => {
        called = true
        return Promise.resolve(0)
      })
      expect(result).toEqual({})
      expect(called).toBe(false)
    })

    test.each(["exec", "functions.exec"])(
      "checks each literal %s invocation on its volume",
      async (tool_name) => {
        const calls: string[] = []
        const result = await evaluateLowDiskSpace(
          {
            tool_name,
            cwd: "/workspace",
            tool_input: {
              code: [
                'const example = "pnpm build"',
                'await tools.exec_command({ cmd: "pnpm lint", workdir: "app" })',
                'await tools.exec_command({ cmd: "pnpm exec lint-staged", workdir: "/volume/ui" })',
              ].join("\n"),
            },
          },
          (dir) => {
            calls.push(dir)
            return Promise.resolve(
              dir === "/volume/ui" ? REQUIRED_DISK_BYTES - 1 : REQUIRED_DISK_BYTES
            )
          },
          enoughMemory
        )
        expect(calls).toEqual(["/workspace/app", "/volume/ui"])
        expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      }
    )

    test("enforces across cross-agent shell tool aliases", async () => {
      for (const toolName of [
        "Bash",
        "Shell",
        "run_shell_command",
        "shell_command",
        "exec_command",
      ]) {
        const result = await evaluateWithDisk("tsc --noEmit", LOW_DISK_BYTES, toolName)
        const hso = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
        expect(hso?.permissionDecision).toBe("deny")
      }
    })
  })

  describe("standalone script contract", () => {
    test("the Git preflight enforces both thresholds without parsing df output", async () => {
      const cwd = await temp.create()
      const preload = join(cwd, "probes.ts")
      const memory = join(import.meta.dir, "../src/utils/available-memory.ts")
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
         import * as fs from "node:fs/promises"
         import * as memory from ${JSON.stringify(memory)}
         spyOn(fs, "statfs").mockResolvedValue({bsize: 1, bavail: Number(process.env.DISK)})
         spyOn(memory, "getAvailableMemoryBytes").mockResolvedValue(Number(process.env.RAM))`
      )
      const script = join(import.meta.dir, "../scripts/check-disk-space.ts")
      const offsets = [
        [-1, 0],
        [0, -1],
        [-1, -1],
        [0, 0],
        [1, 1],
      ] as const
      for (const [disk, ram] of offsets) {
        const result = await spawnWithTimeout([process.execPath, "--preload", preload, script], {
          cwd,
          env: {
            ...process.env,
            HOME: cwd,
            DISK: String(REQUIRED_DISK_BYTES + disk),
            RAM: String(REQUIRED_MEMORY_BYTES + ram),
          },
        })
        expect(result.exitCode, result.stderr).toBe(disk < 0 || ram < 0 ? 1 : 0)
        expect(result.stderr.includes("5 GiB (5120 MiB)")).toBe(disk < 0)
        expect(result.stderr.includes("df -h")).toBe(disk < 0)
        expect(result.stderr.includes(emptyTrash)).toBe(disk < 0 && process.platform === "darwin")
        expect(result.stderr.includes("Low memory")).toBe(ram < 0)
        if (!result.exitCode) expect(result.stderr).toBe("")
      }
    })

    test("the hook itself requests cleanup when its own sample is low", async () => {
      const cwd = await temp.create()
      const preload = join(cwd, "relief.ts")
      const utils = join(import.meta.dir, "../src/utils")
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
         import * as fs from "node:fs/promises"
         import * as memory from ${JSON.stringify(join(utils, "available-memory.ts"))}
         import * as relief from ${JSON.stringify(join(utils, "disk-relief.ts"))}
         spyOn(fs, "statfs").mockResolvedValue({bsize: 1, bavail: Number(process.env.DISK)})
         spyOn(memory, "getAvailableMemoryBytes").mockResolvedValue(${REQUIRED_MEMORY_BYTES})
         spyOn(relief, "withDiskRelief").mockImplementation(async (output, readings) => ({
           ...output, systemMessage: "relief " + readings.disk.at(-1).status,
         }))`
      )
      const run = (disk: number) =>
        spawnWithTimeout(
          [process.execPath, "--preload", preload, join(import.meta.dir, "../", HOOK)],
          {
            cwd,
            env: {
              ...process.env,
              HOME: cwd,
              DISK: String(disk),
              SWIZ_CAPTURE_INCOMING: "0",
            },
            stdin: JSON.stringify({
              cwd,
              tool_name: "Bash",
              tool_input: { command: "bun run build" },
            }),
          }
        )
      const low = await run(LOW_DISK_BYTES)
      expect(low.stdout, low.stderr).toContain("relief low")
      expect(low.stdout).toContain('"deny"')
      const healthy = await run(REQUIRED_DISK_BYTES)
      expect(healthy.exitCode, healthy.stderr).toBe(0)
      expect(healthy.stdout).not.toContain("relief")
    })

    test("exits cleanly with no output for unrelated commands", async () => {
      const result = await runBashHook(HOOK, "df -h")
      expect(result.decision).toBeUndefined()
      expect(result.stdout).toBe("")
    })
  })
})
