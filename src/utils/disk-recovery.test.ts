import { describe, expect, test } from "bun:test"
import { commandDirectories, isDiskRecoveryCommand } from "./disk-recovery.ts"

describe("disk recovery at low space", () => {
  test.each([
    "df -h . && du -sh dist .next",
    'du -sh "$HOME/Library/Caches"/* 2>/dev/null | sort -hr | head -20',
    "du -sh ~/.codex/worktrees/*/*/.next",
    "pnpm store prune && df -h",
    "npm cache clean --force",
    "yarn cache clean",
    "/opt/homebrew/bin/bun pm cache rm",
    "go clean -cache",
    "cargo clean",
    "mo clean --dry-run",
    "xcrun simctl delete unavailable",
    "docker system df",
    "docker builder prune -f",
    "brew cleanup",
    "pip3 cache purge",
    "uv cache prune",
    "trash .turbo .next dist",
    "/bin/zsh -lc 'df -h && pnpm store prune'",
    "git worktree list --porcelain",
    "git worktree prune --dry-run",
  ])("allows %s through the disk gate", (command) => {
    expect(isDiskRecoveryCommand(command)).toBe(true)
  })

  test.each([
    "df -h && pnpm typecheck",
    "pnpm store prune; npm link",
    "docker system prune | bash",
    "sh -c 'du -sh dist; ./build'",
    "echo 'cleanup' | sh",
    'trash "$(pnpm build)"',
    "du -sh . && git commit -m check",
    "rm -r dist & bun run check",
    "./bin/trash .next",
    "pnpm run clean",
    "make clean",
    "sed -n 'e pnpm build' input",
    "rg --pre=./build.sh pattern",
    "sort --compress-program=./build",
    "du -sh . > /tmp/huge.log",
    "env PATH=./custom-bin df",
  ])("rejects ambiguous or chained commands: %s", (command) => {
    expect(isDiskRecoveryCommand(command)).toBe(false)
  })

  test.each([
    "make -C/small all",
    'sh -lc "cd /small && ./task"',
    "pnpm --dir /small run verify",
  ])("includes nested volume in %s", (command) => {
    expect([...commandDirectories(command, "/ok")]).toContain("/small")
  })
})
