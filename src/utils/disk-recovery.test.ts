import { describe, expect, test } from "bun:test"
import { commandDirectories, isDiskRecoveryCommand } from "./disk-recovery.ts"

describe("disk recovery at low space", () => {
  const emptyTrash = `osascript -e 'tell application "Finder" to empty trash'`

  test.each([
    emptyTrash,
    `/usr/bin/${emptyTrash}`,
    `df -h && ${emptyTrash} && df -h`,
    "df -h",
    "command df -h .",
    "command -p /bin/df -k /",
    'df -h "$PWD" "$HOME" "${TMPDIR}"',
    'command du -sh "$TMPDIR" | sort -hr | head -10',
    'df -h "$HOME" && du -sh "$HOME/Library/Caches"',
    "df -h . && du -sh dist .next",
    'du -sh "$HOME/Library/Caches"/* 2>/dev/null | sort -hr | head -20',
    "du -sh ~/.codex/worktrees/*/*/.next",
    "pnpm store prune && df -h",
    "pnpm cache prune --yes",
    "npm cache verify --offline",
    "swiz hooks --details 503d4234-f29d-41da-a88e-223bdf441315",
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
    "git -C /tmp status --short",
    "command git status --porcelain",
    "sed -n '1,5p' /tmp/report",
    "sed -n '90,126p;160,194p' /tmp/report",
    "du -sh dist 2>/dev/null; df -k .",
    "du -sh . 2>&1|sort -hr",
    'ps -axo pid,etime,comm | rg "/(go|gopls)$" | head -20',
    "swiz settings show --project | rg trunk",
    "git worktree prune --dry-run",
    "sleep 25",
    "sleep 25 && df -h",
  ])("allows %s through the disk gate", (command) => {
    expect(isDiskRecoveryCommand(command)).toBe(true)
  })

  test.each([
    `./${emptyTrash}`,
    `/usr/local/bin/${emptyTrash}`,
    `${emptyTrash} -e 'display dialog "extra"'`,
    `${emptyTrash} extra`,
    `${emptyTrash} && bun run build`,
    `osascript -e 'tell application "Finder" to empty trash\ndo shell script "make"'`,
    `osascript -e 'tell application "Other" to empty trash'`,
    'osascript -e "$SCRIPT"',
    'osascript -e "$(cat cleanup.scpt)"',
    "command ./df -h",
    'command df -h "$HOME" && bun run build',
    'du -sh "${TMPDIR:-$(pnpm build)}"',
    'df -h "$PWD" > report',
    'command df -h "$HOME" && "$TMPDIR"',
    "df -h && pnpm typecheck",
    "pnpm store prune; npm link",
    "pnpm cache prune && pnpm run compile",
    "npm cache verify | sh",
    "swiz hooks --details dispatch-1 && bun run typecheck",
    "swiz hooks --details dispatch-1 --extra",
    "swiz hooks --details $(bun run build)",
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
    "sed -n '1p' -f other input",
    "sed -n '1p' input -e other",
    "command git -c core.fsmonitor=./helper status",
    "command git diff --ext-diff",
    "du -sh . 2>/dev/null&&bun run build",
    "du -sh dist 2>/dev/null; bun run check",
    "sed -n '1p;e pnpm build' /tmp/report",
    'rg "file$(pnpm run check)"',
    "swiz settings show --project && bun run check",
    "swiz settings set global disabled",
    "rg --pre=./build.sh pattern",
    "sort --compress-program=./build",
    "du -sh . > /tmp/huge.log",
    "env PATH=./custom-bin df",
    "sleep 25 && bun run build",
    "sleep $(bun run build)",
  ])("rejects ambiguous or chained commands: %s", (command) => {
    expect(isDiskRecoveryCommand(command)).toBe(false)
  })

  test.each(["make -C/small all", 'sh -lc "cd /small && ./task"', "pnpm --dir /small run verify"])(
    "includes nested volume in %s",
    (command) => {
      expect([...commandDirectories(command, "/ok")]).toContain("/small")
    }
  )
})
