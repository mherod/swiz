#!/usr/bin/env bash
# swiz shell shim — intercepts commands that AI agents should not use directly.
#
# Sourced from your shell profile to enforce coding standards at the shell level.
# Works regardless of which agent is running — no hook event support required.
#
# Behaviour:
#   Non-interactive shell (agent context) → command is BLOCKED
#   Interactive shell (human)             → warning printed, command proceeds
#
# Bypass:    SWIZ_BYPASS=1 grep ...
# Real cmd:  command grep ...
# Uninstall: swiz shim uninstall

# ── Unset pre-existing aliases for shimmed commands ────────────────────────────
# Pre-existing aliases (e.g. alias grep='grep --color=auto') cause zsh/bash parse
# errors when defining functions of the same name.
builtin unalias \
  cd grep egrep fgrep find cp perl sed awk vim vi nano emacs \
  npm npx yarn pnpm bun node ts-node python python3 touch rm git gh \
  _swiz_ensure_bun_path _swiz_declared_pm _swiz_is_global_pm_operation \
  _swiz_package_dir _swiz_detect_pm \
  _swiz_detect_runtime _swiz_detect_runner _swiz_is_codex_plugin_hook \
  _swiz_is_agent_process _swiz_is_agent_env _swiz_project_dir _swiz_get_setting \
  _swiz_get_project_state _swiz_trunk_mode_enabled _swiz_guard \
  _swiz_trunk_mode_branch_change _swiz_trunk_mode_git_guard _swiz_worktree_guard \
  _swiz_trunk_mode_has_review_checkout _swiz_trunk_mode_gh_guard \
  _swiz_codex_disk_start _swiz_check_disk_step \
  _swiz_pm_guard _swiz_has_function _swiz_chain_existing _swiz_run_git _swiz_run_gh _swiz_native_gh \
  2>/dev/null || true

# Keep Bun intent classification identical to PreToolUse. The installed shim is
# sourced from the checkout, so resolve its shared policy relative to this file.
if [[ -n "${ZSH_VERSION:-}" ]]; then
  _SWIZ_SHIM_SOURCE="${(%):-%x}"
else
  _SWIZ_SHIM_SOURCE="${BASH_SOURCE[0]}"
fi
_SWIZ_BUN_POLICY="${_SWIZ_SHIM_SOURCE%/*}/../src/utils/bun-command-policy.ts"
# Codex snapshots preserve functions and exported declarations, not ordinary globals.
export _SWIZ_SHIM_SOURCE _SWIZ_BUN_POLICY

# ── Dependency check ──────────────────────────────────────────────────────────
# swiz hooks and the shim redirect commands to bun. The shim is sourced from
# .zshenv before a login shell reaches .zprofile, so recover the standard Bun
# install locations before deciding that Bun is unavailable.

_swiz_ensure_bun_path() {
  command -v bun >/dev/null 2>&1 && return 0

  local candidate
  for candidate in \
    "${BUN_INSTALL:-${HOME:-}/.bun}/bin/bun" \
    "/opt/homebrew/bin/bun" \
    "/usr/local/bin/bun"; do
    if [[ -x "$candidate" ]]; then
      PATH="${candidate%/bun}:$PATH"
      export PATH
      return 0
    fi
  done

  return 1
}

if ! _swiz_ensure_bun_path; then
  printf '\033[31mswiz: bun is not installed or not on PATH.\033[0m\n' >&2
  printf 'swiz hooks require bun to run. Install it:\n' >&2
  printf '  curl -fsSL https://bun.sh/install | bash\n\n' >&2
fi

# A running Codex thread can retain its original hook list after approval.
# Only inspect direct command shells, not scripts or interactive sessions.
_swiz_codex_disk_start() {
  [[ $- != *i* && -n "${CODEX_THREAD_ID:-}" && -n "${CODEX_TOOL_CALL_ID:-}" ]] || return 0
  local request="${ZSH_EXECUTION_STRING:-${BASH_EXECUTION_STRING:-}}"
  [[ -n "$request" ]] || return 0
  local parent
  parent="$(command ps -p "$PPID" -o comm= 2>/dev/null)" || return 0
  case "${parent##*/}" in
    codex|codex-cli|codex-*) ;;
    *) return 0 ;;
  esac
  _SWIZ_CODEX_DISK_CHECK="${_SWIZ_SHIM_SOURCE%/*}/../src/dispatch/codex-shell-disk.ts"
  # Never evaluate the request or copy it into the probe's argv.
  printf '%s' "$request" | command bun "$_SWIZ_CODEX_DISK_CHECK"
}

# A previous command in the same shell (such as lint before typecheck)
# might have filled the volume. Check again before the next wrapped launch.
_swiz_check_disk_step() {
  [[ -n "${_SWIZ_CODEX_DISK_CHECK:-}" ]] || return 0
  command bun "$_SWIZ_CODEX_DISK_CHECK" "$@"
}

_swiz_codex_disk_start || exit 1

# ── Project convention detection ──────────────────────────────────────────────
# Prefer an explicit packageManager declaration, then walk up from CWD for
# lockfile signals. Conflicting npm and non-npm lockfiles are ambiguous, so the
# shell shim fails open and leaves the canonical hook detector to decide.

_swiz_declared_pm() {
  local package_json="$1/package.json"
  [[ -f "$package_json" ]] || return 0

  command bun -e '
    const supported = new Set(["bun", "pnpm", "yarn", "npm"])
    try {
      const packageJson = await Bun.file(Bun.argv.at(-1)).json()
      const value = typeof packageJson.packageManager === "string"
        ? packageJson.packageManager.split("@")[0]
        : ""
      if (supported.has(value)) process.stdout.write(value)
    } catch {}
  ' "$package_json" 2>/dev/null
}

_swiz_package_dir() {
  local dir="$PWD"
  local arg
  while [[ $# -gt 0 ]]; do
    arg="$1"
    shift
    case "$arg" in
      --)
        break
        ;;
      --prefix)
        [[ $# -gt 0 ]] && dir="$1"
        break
        ;;
      --prefix=*)
        dir="${arg#--prefix=}"
        break
        ;;
    esac
  done

  case "$dir" in
    /*) ;;
    *) dir="$PWD/$dir" ;;
  esac
  echo "$dir"
}

_swiz_is_global_pm_operation() {
  local invoked="$1"
  shift

  local arg subcommand="" secondary="" location=""
  local has_global_flag=false
  local expect_location=false
  while [[ $# -gt 0 ]]; do
    arg="$1"
    shift

    if $expect_location; then
      location="$arg"
      expect_location=false
      continue
    fi

    case "$arg" in
      --)
        break
        ;;
      -g|--global)
        has_global_flag=true
        ;;
      --location)
        expect_location=true
        ;;
      --location=*)
        location="${arg#--location=}"
        ;;
      -*)
        ;;
      *)
        if [[ -z "$subcommand" ]]; then
          subcommand="$arg"
        elif [[ -z "$secondary" ]]; then
          secondary="$arg"
        fi
        ;;
    esac
  done

  [[ "$location" == "project" ]] && return 1

  if [[ "$subcommand" == "config" && "$location" == "global" ]]; then
    return 0
  fi

  # Yarn Classic exposes global administration through `yarn global ...`.
  [[ "$invoked" == "yarn" && "$subcommand" == "global" ]] && return 0

  # pnpm config defaults to the global location unless project is explicit.
  [[ "$invoked" == "pnpm" && "$subcommand" == "config" ]] && return 0

  $has_global_flag || return 1

  case "$invoked:$subcommand" in
    npm:install|npm:i|npm:add|npm:uninstall|npm:remove|npm:rm|npm:update|npm:up|npm:list|npm:ls|npm:outdated|npm:root|npm:bin|npm:prefix|npm:link|npm:unlink|npm:config)
      return 0
      ;;
    pnpm:install|pnpm:i|pnpm:add|pnpm:uninstall|pnpm:remove|pnpm:rm|pnpm:update|pnpm:up|pnpm:list|pnpm:ls|pnpm:outdated|pnpm:root|pnpm:bin|pnpm:link|pnpm:unlink)
      return 0
      ;;
    yarn:config)
      return 0
      ;;
    bun:add|bun:install|bun:remove)
      return 0
      ;;
    bun:pm)
      [[ "$secondary" == "bin" ]] && return 0
      ;;
  esac

  return 1
}

_swiz_detect_pm() {
  local dir="${1:-$PWD}"
  local declared parent
  local has_bun has_pnpm has_yarn has_npm
  while true; do
    declared="$(_swiz_declared_pm "$dir")"
    [[ -n "$declared" ]] && { echo "$declared"; return; }

    has_bun=0 has_pnpm=0 has_yarn=0 has_npm=0
    [[ -f "$dir/bun.lockb" || -f "$dir/bun.lock" ]] && has_bun=1
    [[ -f "$dir/pnpm-lock.yaml" || -f "$dir/shrinkwrap.yaml" ]] && has_pnpm=1
    [[ -f "$dir/yarn.lock" || -f "$dir/.pnp.cjs" || -f "$dir/.pnp.js" ]] && has_yarn=1
    [[ -f "$dir/package-lock.json" || -f "$dir/npm-shrinkwrap.json" ]] && has_npm=1

    if (( has_npm == 1 && (has_bun == 1 || has_pnpm == 1 || has_yarn == 1) )); then
      echo ""
      return
    fi

    (( has_bun == 1 )) && { echo "bun"; return; }
    (( has_pnpm == 1 )) && { echo "pnpm"; return; }
    (( has_yarn == 1 )) && { echo "yarn"; return; }
    (( has_npm == 1 )) && { echo "npm"; return; }
    parent="$(command dirname "$dir")"
    [[ "$parent" == "$dir" ]] && break
    dir="$parent"
  done
  echo ""
}

_swiz_detect_runtime() {
  local pm
  pm="$(_swiz_detect_pm)"
  [[ "$pm" == "bun" ]] && echo "bun" || echo "node"
}

_swiz_detect_runner() {
  local pm target_dir
  target_dir="$(_swiz_package_dir "$@")"
  pm="$(_swiz_detect_pm "$target_dir")"
  case "$pm" in
    bun)  echo "bunx" ;;
    pnpm) echo "pnpm dlx" ;;
    yarn) echo "yarn dlx" ;;
    *)    echo "npx" ;;
  esac
}

# ── Agent detection ──────────────────────────────────────────────────────────
# Mirrors the logic in src/detect.ts:isRunningInAgent() for shell context.
# The TypeScript version is used by hooks and commands (src/commands/status.ts).
# This bash version is for shell-level enforcement before tools are invoked.

_swiz_is_agent_process() {
  # Non-interactive shell is almost certainly an agent
  [[ $- != *i* ]] && return 0
  # Force via env var
  [[ "${SWIZ_SHIM:-}" == "strict" ]] && return 0
  return 1
}

_swiz_is_agent_env() {
  # Known agent environment indicators (from AGENTS array in src/agents.ts)
  [[ -n "${CURSOR_TRACE_ID:-}" ]] && return 0
  [[ -n "${CLAUDE_CODE:-}" ]] && return 0
  local parent_cmd
  parent_cmd="$(command ps -p $PPID -o command= 2>/dev/null || true)"
  case "$parent_cmd" in
    *claude*|*cursor*|*gemini*|*codex*|*agy*|*antigravity*) return 0 ;;
  esac
  return 1
}

_swiz_project_dir() {
  local dir="${1:-$PWD}"
  case "$dir" in
    /*) ;;
    *) dir="$PWD/$dir" ;;
  esac
  local fallback="$dir"
  local parent

  while true; do
    if [[ -f "$dir/.swiz/config.json" || -f "$dir/.swiz/state.json" ]]; then
      echo "$dir"
      return 0
    fi
    parent="$(command dirname "$dir")"
    [[ "$parent" == "$dir" ]] && break
    dir="$parent"
  done

  echo "$fallback"
}

_swiz_get_setting() {
  local key="$1"
  local start_dir="${2:-$PWD}"
  local scope="${3:-effective}"
  local project_dir
  project_dir="$(_swiz_project_dir "$start_dir")"
  local val=""
  local conf_file
  local conf_files=("$project_dir/.swiz/config.json")
  [[ "$scope" == "project" ]] || conf_files+=("${HOME:-}/.swiz/settings.json")
  
  for conf_file in "${conf_files[@]}"; do
    if [[ -f "$conf_file" ]]; then
      if command -v jq >/dev/null 2>&1; then
        val="$(command jq -r ".$key // empty" "$conf_file" 2>/dev/null)"
      else
        val="$(command grep -Eo "\"$key\"\s*:\s*[^,}]*" "$conf_file" 2>/dev/null | command sed 's/.*:[[:space:]]*//' | tr -d '\" ')"
      fi
      if [[ -n "$val" && "$val" != "null" ]]; then
        echo "$val"
        return 0
      fi
    fi
  done
  echo ""
}

_swiz_get_project_state() {
  local start_dir="${1:-$PWD}"
  local project_dir
  project_dir="$(_swiz_project_dir "$start_dir")"
  local state_file="$project_dir/.swiz/state.json"
  [[ -f "$state_file" ]] || { echo ""; return 0; }

  if command -v jq >/dev/null 2>&1; then
    command jq -r ".state // empty" "$state_file" 2>/dev/null
  else
    command grep -Eo '"state"[[:space:]]*:[[:space:]]*"[^"]*"' "$state_file" 2>/dev/null \
      | command sed 's/.*:[[:space:]]*"//; s/"$//'
  fi
}

_swiz_trunk_mode_enabled() {
  local start_dir="${1:-$PWD}"
  [[ "$(_swiz_get_setting "trunkMode" "$start_dir" "project")" == "true" ]]
}

# Core guard function. Returns 0 (true) if the command should be blocked.
_swiz_guard() {
  [[ -n "${SWIZ_BYPASS:-}" ]] && return 1

  local cmd="$1" alt="$2" msg="$3"
  shift 3

  if _swiz_is_agent_process; then
    # shellcheck disable=SC2016
    printf 'swiz: Do not use `%s`. %s\n' "$cmd" "$msg" >&2
    return 0
  elif _swiz_is_agent_env; then
    # shellcheck disable=SC2016
    printf '\033[33mswiz: consider `%s` instead of `%s`\033[0m\n' "$alt" "$cmd" >&2
    return 1
  else
    return 1
  fi
}

# ── Worktree and trunk-mode workflow guards ──────────────────────────────────
# Use the hook's policy on the original argv, including every global Git option.
# A missing or failed check must never authorize a worktree change.
_swiz_worktree_guard() {
  _swiz_is_agent_process || _swiz_is_agent_env || return 1
  local action="$1" decision policy="${_SWIZ_SHIM_SOURCE%/*}/../src/utils/git-worktree-policy.ts"
  shift
  if [[ -f "$policy" ]] && decision="$(command bun "$policy" "$@" 2>/dev/null)"; then
    case "$decision" in
      allow) return 1 ;;
      deny:?*)
        _swiz_guard "git worktree $action" "git worktree list" "${decision#deny:}"
        return $?
        ;;
    esac
  fi
  _swiz_guard "git worktree $action" "git worktree list" \
    "Swiz could not verify this worktree change. Inspect the checkouts with \`git worktree list\`."
}

_swiz_trunk_mode_branch_change() {
  local arg flags
  local has_positionals=false
  local has_delete=false
  local has_mutation=false
  local has_safe_action=false

  for arg in "$@"; do
    [[ "$arg" == "--" ]] && continue

    if [[ "$arg" == -[^-]* ]]; then
      flags="$arg"
      flags="${flags#-}"
      [[ "$flags" == *d* || "$flags" == *D* ]] && has_delete=true
      [[ "$flags" == *m* || "$flags" == *M* || "$flags" == *c* || "$flags" == *C* || "$flags" == *f* ]] && has_mutation=true
      [[ "$flags" == *a* || "$flags" == *l* || "$flags" == *r* || "$flags" == *u* ]] && has_safe_action=true
      continue
    fi

    case "$arg" in
      --delete|--delete=*)
        has_delete=true
        ;;
      --move|--move=*|--copy|--copy=*|--force|--force=*)
        has_mutation=true
        ;;
      --all|--all=*|--color|--color=*|--column|--column=*|--contains|--contains=*|--edit-description|--edit-description=*|--format|--format=*|--ignore-case|--list|--list=*|--merged|--merged=*|--no-color|--no-column|--no-contains|--no-contains=*|--no-merged|--no-merged=*|--omit-empty|--points-at|--points-at=*|--remotes|--set-upstream-to|--set-upstream-to=*|--show-current|--sort|--sort=*|--unset-upstream)
        has_safe_action=true
        ;;
      -*)
        ;;
      *)
        has_positionals=true
        ;;
    esac
  done

  $has_delete && return 1
  $has_mutation && return 0
  $has_safe_action && return 1
  $has_positionals
}

_swiz_trunk_mode_git_guard() {
  local project_dir="$1"
  local git_cmd="$2"
  shift 2

  _swiz_trunk_mode_enabled "$project_dir" || return 1

  local default_branch
  default_branch="$(_swiz_get_setting "defaultBranch" "$project_dir" "project")"
  [[ -n "$default_branch" ]] || default_branch="main"

  case "$git_cmd" in
    checkout)
      local arg
      for arg in "$@"; do
        [[ "$arg" == "--" ]] && break
        case "$arg" in
          -b|-b*|-B|-B*|--create|--create=*|--force-create|--force-create=*|--orphan|--orphan=*)
            _swiz_guard "git checkout" "git switch $default_branch" \
              "Trunk mode keeps work on \`$default_branch\`; branch creation and reshaping are blocked. Continue with \`git switch $default_branch\`, or use \`git switch <existing-branch>\` for recovery." "$@"
            return $?
            ;;
        esac
      done
      ;;
    switch)
      local arg
      for arg in "$@"; do
        [[ "$arg" == "--" ]] && break
        case "$arg" in
          -c|-c*|-C|-C*|--create|--create=*|--force-create|--force-create=*|--orphan|--orphan=*)
            _swiz_guard "git switch" "git switch $default_branch" \
              "Trunk mode keeps work on \`$default_branch\`; branch creation and reshaping are blocked. Continue with \`git switch $default_branch\`, or use \`git switch <existing-branch>\` for recovery." "$@"
            return $?
            ;;
        esac
      done
      ;;
    branch)
      if _swiz_trunk_mode_branch_change "$@"; then
        _swiz_guard "git branch" "git switch $default_branch" \
          "Trunk mode keeps work on \`$default_branch\`; branch creation and reshaping are blocked. Continue with \`git switch $default_branch\`, or use \`git switch <existing-branch>\` for recovery." "$@"
        return $?
      fi
      ;;
  esac

  return 1
}

_swiz_trunk_mode_has_review_checkout() {
  [[ "$(_swiz_get_project_state)" == "reviewing" ]] || return 1

  local has_open_pr
  has_open_pr="$(_swiz_native_gh pr list --state open --json number --limit 1 --jq 'length > 0' 2>/dev/null)" || return $?
  [[ "$has_open_pr" == "true" ]]
}

_swiz_trunk_mode_gh_guard() {
  local gh_cmd="$1" gh_subcmd="$2"

  _swiz_trunk_mode_enabled || return 1
  [[ "$gh_cmd" == "pr" ]] || return 1

  local default_branch
  default_branch="$(_swiz_get_setting "defaultBranch" "$PWD" "project")"
  [[ -n "$default_branch" ]] || default_branch="main"

  case "$gh_subcmd" in
    create)
      _swiz_guard "gh pr create" "git switch $default_branch" \
        "Trunk mode delivers directly from \`$default_branch\`; pull request creation is blocked. Continue with \`git switch $default_branch\`, commit, and push. Existing pull requests can still be merged with \`gh pr merge <number>\`."
      return $?
      ;;
    checkout)
      local review_status=0
      _swiz_trunk_mode_has_review_checkout || review_status=$?
      [[ "$review_status" == 75 ]] && return 75
      [[ "$review_status" == 0 ]] && return 1
      _swiz_guard "gh pr checkout" "gh pr view <number>" \
        "Trunk mode only permits \`gh pr checkout\` while project state is \`reviewing\` and an open pull request exists. Inspect with \`gh pr view <number>\`, or enter review with \`swiz state set reviewing\`."
      return $?
      ;;
  esac

  return 1
}

# ── Navigation ────────────────────────────────────────────────────────────────

cd() {
  if [[ -n "${SWIZ_BYPASS:-}" ]]; then
    builtin cd "$@"
    return $?
  fi

  if _swiz_is_agent_env; then
    if _swiz_is_agent_process; then
      printf 'swiz: Do not use `cd`. Changing directory loses workspace context.\n' >&2
      printf 'Instead, use absolute paths, tool directory flags (like -C or --prefix), or workspace filters.\n' >&2
      return 1
    else
      printf 'swiz: Warning: `cd` loses workspace context for agents.\n' >&2
      builtin cd "$@"
      return $?
    fi
  else
    builtin cd "$@"
    return $?
  fi
}

# ── Search tools ──────────────────────────────────────────────────────────────

grep() {
  _swiz_guard grep rg \
    "Use \`rg\` (ripgrep) — faster, respects .gitignore, better defaults." "$@" && return 1
  command grep "$@"
}

egrep() {
  _swiz_guard egrep "rg -P" \
    "Use \`rg\` (ripgrep) with Perl-compatible regex." "$@" && return 1
  command egrep "$@"
}

fgrep() {
  _swiz_guard fgrep "rg -F" \
    "Use \`rg -F\` (ripgrep, fixed-string mode)." "$@" && return 1
  command fgrep "$@"
}

find() {
  _swiz_guard find fd \
    "Use \`fd\` — faster, respects .gitignore. Or use the Glob tool." "$@" && return 1
  command find "$@"
}

# ── File editing (agents should use Edit/StrReplace tool) ────────────────────


cp() {
  _swiz_guard cp ditto \
    "Use \`ditto <source> <destination>\` instead (preserves metadata and handles directories cleanly)." "$@" && return 1
  command cp "$@"
}

perl() {
  _swiz_guard perl "Edit tool" \
    "Do not use perl to read or modify files. Instead, use the Read or Edit tools for robust file operations." "$@" && return 1
  command perl "$@"
}

sed() {
  [[ -n "${SWIZ_BYPASS:-}" ]] && { command sed "$@"; return $?; }

  local arg
  for arg in "$@"; do
    [[ "$arg" == "--" ]] && break
    case "$arg" in
      -i|--in-place|--in-place=*|-i*|-[^-]*i*)
        _swiz_guard sed "Edit tool" \
          "In-place sed edits are blocked. Use the Edit/StrReplace tool for reviewable changes." "$@" && return 1
        ;;
    esac
  done
  command sed "$@"
}

awk() {
  # Read-only awk is allowed by pretooluse-banned-commands.ts. Shell redirects
  # and downstream tee commands are not part of "$@"; the hook checks those
  # against the full command. Keep this wrapper to replace an older sourced shim.
  command awk "$@"
}

vim() {
  _swiz_guard vim "Edit tool" \
    "Terminal editors are non-interactive in agent subshells and will hang. Use the Edit/StrReplace tool instead." "$@" && return 1
  command vim "$@"
}

vi() {
  _swiz_guard vi "Edit tool" \
    "Terminal editors are non-interactive in agent subshells and will hang. Use the Edit/StrReplace tool instead." "$@" && return 1
  command vi "$@"
}

nano() {
  _swiz_guard nano "Edit tool" \
    "Terminal editors are non-interactive in agent subshells and will hang. Use the Edit/StrReplace tool instead." "$@" && return 1
  command nano "$@"
}

emacs() {
  _swiz_guard emacs "Edit tool" \
    "Terminal editors are non-interactive in agent subshells and will hang. Use the Edit/StrReplace tool instead." "$@" && return 1
  command emacs "$@"
}

# ── Package managers (project-aware) ─────────────────────────────────────────
# Detect the project's PM from lockfiles. If you're already using the right
# one, it passes through. If not, you're told what this project uses.

_swiz_pm_guard() {
  _swiz_check_disk_step "$@" || return 0
  local invoked="$1"; shift

  # Match the global cache operations accepted by isPackageCacheMaintenance.
  # They leave the project's dependencies and lockfile alone.
  case "$invoked:${1:-}:${2:-}" in
    pnpm:store:prune|pnpm:cache:prune|pnpm:cache:delete|npm:cache:clean|npm:cache:verify|yarn:cache:clean) return 1 ;;
    bun:pm:cache) [[ "${3:-}" == "rm" ]] && return 1 ;;
  esac

  if [[ "$invoked" == "bun" && -f "$_SWIZ_BUN_POLICY" ]]; then
    local policy_reason
    if policy_reason="$(command bun "$_SWIZ_BUN_POLICY" "$PWD" "$@" 2>/dev/null)"; then
      case "$policy_reason" in
        allow) return 1 ;;
        deny:*)
          _swiz_guard bun "the project's package manager" "${policy_reason#deny:}" "$@"
          return $?
          ;;
      esac
    fi
  fi

  # Explicitly global administration does not inspect or mutate this project's
  # dependency graph, so the cwd's package-manager policy does not apply.
  _swiz_is_global_pm_operation "$invoked" "$@" && return 1

  local pm target_dir
  target_dir="$(_swiz_package_dir "$@")"
  pm="$(_swiz_detect_pm "$target_dir")"

  # No lockfile found — can't enforce, allow
  [[ -z "$pm" ]] && return 1
  # Already using the project's PM — allow
  [[ "$invoked" == "$pm" ]] && return 1

  _swiz_guard "$invoked" "$pm" \
    "Project signals indicate \`$pm\` is the expected package manager. Use \`$pm\` instead." "$@"
}

npm() {
  _swiz_pm_guard npm "$@" && return 1
  command npm "$@"
}

npx() {
  _swiz_check_disk_step "npx" "$@" || return 1
  local runner
  runner="$(_swiz_detect_runner "$@")"
  [[ "$runner" == "npx" ]] && { command npx "$@"; return $?; }
  _swiz_guard npx "$runner" \
    "This project uses \`$runner\` instead of npx." "$@" && return 1
  command npx "$@"
}

yarn() {
  _swiz_pm_guard yarn "$@" && return 1
  command yarn "$@"
}

pnpm() {
  _swiz_pm_guard pnpm "$@" && return 1
  command pnpm "$@"
}

bun() {
  _swiz_pm_guard bun "$@" && return 1
  command bun "$@"
}

# ── Runtimes (project-aware) ─────────────────────────────────────────────────
# Only block node/ts-node if the project uses bun. Python is always redirected
# to the project's runtime.

_swiz_is_codex_plugin_hook() {
  [[ $# -gt 0 ]] || return 1

  local plugin_root="${PLUGIN_ROOT:-}"
  [[ -n "$plugin_root" && "$plugin_root" == "${CLAUDE_PLUGIN_ROOT:-}" ]] || return 1

  local entrypoint="${1##*/}"
  case "$entrypoint:$#:${2:-}" in
    stop-review-gate-hook.mjs:1:|session-lifecycle-hook.mjs:2:SessionStart|session-lifecycle-hook.mjs:2:SessionEnd) ;;
    *) return 1 ;;
  esac

  [[ "$1" == "$plugin_root/scripts/$entrypoint" && -f "$1" ]] || return 1
  local codex_home="${CODEX_HOME:-${HOME:-}/.codex}"
  local version="${plugin_root##*/}"
  [[ "$version" =~ ^[[:alnum:]][[:alnum:].+_-]*$ ]] || return 1

  local cache_entry="plugins/cache/openai-codex/codex/$version"
  local resolved_home resolved_script
  resolved_home="$(command realpath "$codex_home" 2>/dev/null)" || return 1
  [[ "$plugin_root" == "${codex_home%/}/$cache_entry" || "$plugin_root" == "${resolved_home%/}/$cache_entry" ]] || return 1
  resolved_script="$(command realpath "$1" 2>/dev/null)" || return 1
  [[ "$resolved_script" == "${resolved_home%/}/$cache_entry/scripts/$entrypoint" ]]
}

node() {
  _swiz_check_disk_step "node" "$@" || return 1
  # Codex runs its installed hook scripts from the user's workspace directory.
  if _swiz_is_codex_plugin_hook "$@"; then
    command node "$@"
    return $?
  fi

  local rt
  rt="$(_swiz_detect_runtime)"
  [[ "$rt" == "node" ]] && { command node "$@"; return $?; }
  _swiz_guard node "$rt" \
    "This project uses \`$rt\`. Use \`$rt\` instead of node." "$@" && return 1
  command node "$@"
}

ts-node() {
  _swiz_check_disk_step "ts-node" "$@" || return 1
  local rt
  rt="$(_swiz_detect_runtime)"
  [[ "$rt" == "node" ]] && { command ts-node "$@"; return $?; }
  _swiz_guard ts-node "$rt" \
    "This project uses \`$rt\` with native TypeScript. Use \`$rt\` instead." "$@" && return 1
  command ts-node "$@"
}

python() {
  local rt
  rt="$(_swiz_detect_runtime)"
  _swiz_guard python "$rt" \
    "Use \`$rt\` instead of python — consistent runtime across environments." "$@" && return 1
  command python "$@"
}

python3() {
  local rt
  rt="$(_swiz_detect_runtime)"
  _swiz_guard python3 "$rt" \
    "Use \`$rt\` instead of python3 — consistent runtime across environments." "$@" && return 1
  command python3 "$@"
}

# ── File creation (agents should use Write tool) ─────────────────────────────

touch() {
  _swiz_guard touch "Write tool" \
    "Use the Write tool to create files. It is tracked, reviewable, and works for empty files." "$@" && return 1
  command touch "$@"
}

# ── Destructive commands ─────────────────────────────────────────────────────

rm() {
  _swiz_guard rm "trash" \
    "Use \`trash <path>\` for recoverable deletion, or \`mv <path> ~/.Trash/\`." "$@" && return 1
  command rm "$@"
}

# ── Chaining helper ──────────────────────────────────────────────────────────
# If a function already exists (e.g. from .shell_common), rename it so the
# swiz wrapper can chain through it. Swiz is the authority — its guards
# always run first, then the previous wrapper (if any) handles the rest.

_swiz_has_function() {
  type "$1" 2>/dev/null | command grep -q 'function'
}

_swiz_chain_existing() {
  local name="$1" chain="_swiz_chain_${1}"
  if _swiz_has_function "$name"; then
    # Don't chain if it's already our wrapper
    if declare -f "$name" | command grep -q "_swiz_run_${name}"; then
      return 0
    fi
    eval "$(declare -f "$name" | command sed "1s/^${name} /${chain} /")"
  fi
}

# Passthrough: call the chained wrapper if it exists, otherwise command directly
_swiz_run_git() {
  if _swiz_has_function _swiz_chain_git; then
    _swiz_chain_git "$@"
  else
    command git "$@"
  fi
}

_swiz_native_gh() {
  command bun "${_SWIZ_SHIM_SOURCE%/*}/../src/gh-passthrough.ts" run "$@"
}

_swiz_run_gh() {
  local subcommand="$1"
  shift
  if ! _swiz_has_function _swiz_chain_gh; then
    _swiz_native_gh "$@"
    return $?
  fi
  # zsh otherwise renices every background job, even noninteractive pipe readers.
  if [[ -n "${ZSH_VERSION:-}" ]]; then setopt localoptions nobgnice; fi
  command bun "${_SWIZ_SHIM_SOURCE%/*}/../src/gh-call-window.ts" || return $?
  # Keep the existing function in this shell. Only noninteractive API output and
  # stderr travel through the observer. The status file contains one integer.
  local pipe_dir stdout_pipe=/dev/null child_status=0 observer_status=0 observer_pid
  pipe_dir="$(command mktemp -d "${TMPDIR:-/tmp}/swiz-gh.XXXXXXXX")" || return 75
  if ! command mkfifo "$pipe_dir/stderr"; then
    command rmdir "$pipe_dir"
    return 75
  fi
  if [[ "$subcommand" == api && ! -t 1 ]]; then
    stdout_pipe="$pipe_dir/stdout"
    if ! command mkfifo "$stdout_pipe"; then
      command rm -f -- "$pipe_dir/stderr"
      command rmdir "$pipe_dir"
      return 75
    fi
  fi
  command bun "${_SWIZ_SHIM_SOURCE%/*}/../src/gh-passthrough.ts" observe-chain "$pipe_dir/status" "$subcommand" "$@" <"$pipe_dir/stderr" 3<"$stdout_pipe" &
  observer_pid=$!
  {
    if [[ "$stdout_pipe" == /dev/null ]]; then
      _swiz_chain_gh "$@" || child_status=$?
    else
      _swiz_chain_gh "$@" >"$stdout_pipe" || child_status=$?
    fi
    printf '%s\n' "$child_status" >"$pipe_dir/status"
  } 2>"$pipe_dir/stderr"
  wait "$observer_pid" || observer_status=$?
  command rm -f -- "$pipe_dir/stderr" "$pipe_dir/stdout" "$pipe_dir/status"
  command rmdir "$pipe_dir"
  return "$observer_status"
}

# Save existing wrappers before we override them
_swiz_chain_existing git
_swiz_chain_existing gh

# ── Git security ─────────────────────────────────────────────────────────────
# Swiz is the authority. These guards always run first, then delegate to any
# existing wrapper (e.g. .shell_common) or directly to `command git`.

git() {
  _swiz_check_disk_step "git" "$@" || return 1
  [[ -n "${SWIZ_BYPASS:-}" ]] && { command git "$@"; return $?; }

  local args=()
  local skip_next=false

  # Identify the git subcommand after global options such as `-C <dir>`.
  # Iterate values directly: bash arrays are zero-based while zsh arrays are
  # one-based, so indirect positional indexing is not portable between them.
  local git_context_dir="$PWD"
  local git_cmd=""
  local arg
  local inline_git_context
  local skip_global_value=false
  local capture_git_context=false
  local git_cmd_args=()
  for arg in "$@"; do
    # Keep trailer filtering out of global values, worktree paths and lock reasons.
    if [[ -n "$git_cmd" && "$git_cmd" != "worktree" ]]; then
      if $skip_next; then
        skip_next=false
        continue
      fi
      case "$arg" in
        --trailer=*) continue ;;
        --trailer) skip_next=true; continue ;;
      esac
    fi
    args+=("$arg")
    if [[ -z "$git_cmd" ]]; then
      if $skip_global_value; then
        if $capture_git_context; then
          case "$arg" in
            /*) git_context_dir="$arg" ;;
            *) git_context_dir="$git_context_dir/$arg" ;;
          esac
          capture_git_context=false
        fi
        skip_global_value=false
        continue
      fi
      case "$arg" in
        -C)
          capture_git_context=true
          skip_global_value=true
          ;;
        -C?*)
          inline_git_context="${arg#-C}"
          case "$inline_git_context" in
            /*) git_context_dir="$inline_git_context" ;;
            *) git_context_dir="$git_context_dir/$inline_git_context" ;;
          esac
          ;;
        -c|--git-dir|--work-tree|--namespace|--config-env)
          skip_global_value=true
          ;;
        --git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--exec-path=*|-*)
          ;;
        *)
          git_cmd="$arg"
          ;;
      esac
      continue
    fi
    git_cmd_args+=("$arg")
  done

  if [[ "$git_cmd" == "worktree" ]]; then
    set -- "${git_cmd_args[@]}"
    case "${1:-}:$#:${2:-}" in
      remove:2:-h|remove:2:--help) ;;
      add:*|remove:*) _swiz_worktree_guard "$1" "${args[@]}" && return 1 ;;
    esac
  else
    _swiz_trunk_mode_git_guard "$git_context_dir" "$git_cmd" "${git_cmd_args[@]}" && return 1
  fi

  # Block --no-verify on commit and push
  if [[ "$git_cmd" == "commit" || "$git_cmd" == "push" ]]; then
    for arg in "${git_cmd_args[@]}"; do
      [[ "$arg" == "--" ]] && break
      if [[ "$arg" == "--no-verify" || "$arg" == --no-verify=* ]]; then
        printf 'swiz: git %s --no-verify is blocked.\n' "$git_cmd" >&2
        printf 'This flag bypasses pre-commit hooks and other safety mechanisms.\n' >&2
        printf 'Address the underlying issue flagged by the hooks instead.\n' >&2
        return 1
      fi
    done
  fi

  # Block unsafe force pushes while allowing lease-based safety flags.
  if [[ "$git_cmd" == "push" ]]; then
    local push_cooldown
    push_cooldown="$(_swiz_get_setting "pushCooldownMinutes")"
    if [[ -n "$push_cooldown" && "$push_cooldown" -gt 0 ]]; then
      if _swiz_is_agent_process || _swiz_is_agent_env; then
        printf 'swiz: git push is blocked by push-cooldown-minutes (%s mins).\n' "$push_cooldown" >&2
        printf 'Use `swiz push-wait origin <branch>` to safely manage push pacing.\n' >&2
        return 1
      fi
    fi

    local is_delete=false
    for arg in "${git_cmd_args[@]}"; do
      [[ "$arg" == "--" ]] && break
      if [[ "$arg" == "--force" || ( "$arg" == -[^-]* && "${arg#-}" == *f* ) ]]; then
        printf 'swiz: git push --force is blocked.\n' >&2
        printf 'Reconcile remote changes before using /push. Even --force-with-lease requires permission to rewrite history.\n' >&2
        return 1
      fi
      if [[ "$arg" == "--delete" || "$arg" == "-d" ]]; then
        is_delete=true
      fi
    done

    local default_branch
    default_branch="$(_swiz_get_setting "defaultBranch")"
    : "${default_branch:=main}"

    if $is_delete; then
      for target in "${git_cmd_args[@]}"; do
        if [[ "$target" == "main" || "$target" == "master" || "$target" == "$default_branch" ]]; then
          printf 'swiz: Deleting the primary remote branch (%s) is blocked.\n' "$target" >&2
          return 1
        fi
      done
    fi

    local strict_mode
    strict_mode="$(_swiz_get_setting "strictNoDirectMain")"
    if [[ "$strict_mode" == "true" && "$is_delete" != "true" ]]; then
      local current_branch
      current_branch="$(command git branch --show-current 2>/dev/null)"
      local pushed_to_default=false
      local has_refspec=false
      
      for arg in "${git_cmd_args[@]}"; do
        [[ "$arg" == -* ]] && continue
        if [[ "$arg" == "$default_branch" || "$arg" == *:$default_branch ]]; then
          pushed_to_default=true
          has_refspec=true
        elif [[ "$arg" != "origin" && "$arg" != "upstream" ]]; then
          has_refspec=true
        fi
      done
      
      if ! $has_refspec; then
         if [[ "$current_branch" == "$default_branch" ]]; then
           pushed_to_default=true
         fi
      fi

      if $pushed_to_default; then
        printf 'swiz: Direct pushes to the default branch (%s) are blocked by settings.\n' "$default_branch" >&2
        printf 'strict-no-direct-main is enabled. Use feature branches and PRs instead.\n' >&2
        return 1
      fi
    fi
  fi

  # Block deleting primary local branches
  if [[ "$git_cmd" == "branch" ]]; then
    for arg in "${git_cmd_args[@]}"; do
      if [[ "$arg" == "-d" || "$arg" == "-D" || "$arg" == "--delete" ]]; then
        for target in "${git_cmd_args[@]}"; do
          if [[ "$target" == "main" || "$target" == "master" ]]; then
            printf 'swiz: Deleting the primary branch (%s) is blocked.\n' "$target" >&2
            return 1
          fi
        done
      fi
    done
  fi

  # Block dangerous git subcommands
  case "$git_cmd" in
    stash)
      local stash_action=""
      for arg in "${git_cmd_args[@]}"; do
        stash_action="$arg"
        break
      done
      case "$stash_action" in
        list|show)
          # Read-only inspection — allow
          ;;
        *)
          printf 'swiz: Do not use raw `git stash` mutations. They can rewrite the shared checkout or mutate hidden Git recovery state, including deleting a recovery entry.\n' >&2
          printf 'Check `git status --short --branch`. Keep unfinished edits in place and use /commit for finished work you own.\n' >&2
          printf 'For a classified disposable stash, use /prune-branches before `swiz stash retire <full-oid>`.\n' >&2
          return 1
          ;;
      esac
      ;;
    restore)
      local has_targets=false
      local target_empty_or_missing=true
      local in_opts=true
      local skip_next=false

      for arg in "${git_cmd_args[@]}"; do
        if $skip_next; then
          skip_next=false
          continue
        fi
        if $in_opts && [[ "$arg" == "--" ]]; then
          in_opts=false
          continue
        fi
        if $in_opts && [[ "$arg" == -* ]]; then
          case "$arg" in
            --source|-s|--pathspec-from-file|--conflict)
              skip_next=true
              ;;
            --source=*|-s*|--pathspec-from-file=*|--conflict=*)
              ;;
            *)
              ;;
          esac
          continue
        fi
        has_targets=true
        # Pathspecs are relative to the -C directory, not the shell's cwd.
        local target_path="$arg"
        [[ "$target_path" == /* ]] || target_path="$git_context_dir/$target_path"
        if [[ -d "$target_path" ]]; then
          target_empty_or_missing=false
          break
        elif [[ -f "$target_path" ]]; then
          if [[ -s "$target_path" ]]; then
            target_empty_or_missing=false
            break
          fi
        elif [[ -e "$target_path" ]]; then
          target_empty_or_missing=false
          break
        fi
      done

      if ! $has_targets || ! $target_empty_or_missing; then
        printf 'swiz: Do not use `git restore` directly on files with existing content. It silently discards uncommitted changes without recovery.\n' >&2
        printf 'To discard changes safely, trash the file first with `trash <file>` (recoverable), then run `git restore <file>` to restore the clean revision. Run them as separate commands: this check reads the files before any part of the command runs.\n' >&2
        return 1
      fi
      ;;
    clean)
      printf 'swiz: Do not use `git clean`. It permanently deletes untracked files.\n' >&2
      printf 'Inspect `git status --short --untracked-files=all`. Use `trash <path>` only for a confirmed disposable file you own.\n' >&2
      return 1
      ;;
  esac

  # Block adding large files if configured
  if [[ "$git_cmd" == "add" ]]; then
    local block_kb
    block_kb="$(_swiz_get_setting "largeFileSizeBlockKb")"
    if [[ -n "$block_kb" && "$block_kb" -gt 0 ]]; then
      local block_bytes=$((block_kb * 1024))
      local oversized
      for arg in "${git_cmd_args[@]}"; do
        [[ "$arg" == -* ]] && continue
        if [[ -e "$arg" ]]; then
          oversized="$(command find "$arg" -type f -size +${block_bytes}c -print -quit 2>/dev/null)"
          if [[ -n "$oversized" ]]; then
             printf 'swiz: git add is blocked. File exceeds large-file-size-block-kb (%s KB).\n' "$block_kb" >&2
             printf 'File: %s\n' "$oversized" >&2
             return 1
          fi
        fi
      done
    fi
  fi

  # Block git reset --hard
  if [[ "$git_cmd" == "reset" ]]; then
    for arg in "${git_cmd_args[@]}"; do
      if [[ "$arg" == "--hard" || "$arg" == --hard=* ]]; then
        printf 'swiz: Do not use `git reset --hard`. It destroys uncommitted changes.\n' >&2
        printf 'Inspect `git status --short --branch` and `git diff HEAD`. Apply targeted edits to your own changes.\n' >&2
        return 1
      fi
    done
  fi

  # Block git checkout -- <file> (discards changes)
  if [[ "$git_cmd" == "checkout" ]]; then
    for arg in "${git_cmd_args[@]}"; do
      if [[ "$arg" == "--" ]]; then
        printf 'swiz: Do not use `git checkout -- <file>`. It discards file changes.\n' >&2
        printf 'Inspect `git diff HEAD` and use the Edit tool to undo specific changes.\n' >&2
        return 1
      fi
    done
  fi

  # Block committing staged files containing absolute home directory path
  if [[ "$git_cmd" == "commit" ]]; then
    local home_path="${HOME:-}"
    home_path="${home_path%/}"
    if [[ -n "$home_path" && "$home_path" != "/" ]]; then
      if command git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        local staged_files
        staged_files="$(command git diff --cached --name-only --diff-filter=ACMR 2>/dev/null)"
        if [[ -n "$staged_files" ]]; then
          local home_matches
          home_matches="$(command git diff --cached --name-only --diff-filter=ACMR -z 2>/dev/null | command xargs -0 git grep --cached -F -l -z -e "$home_path" -- 2>/dev/null | tr '\0' '\n' | command grep -v '^$')"
          if [[ -n "$home_matches" ]]; then
            printf 'swiz: BLOCKED: staged file content contains your absolute home directory.\n\n' >&2
            printf 'Affected staged files:\n' >&2
            echo "$home_matches" | command sed 's/^/  - /' >&2
            printf '\nReplace the absolute path with `~`, `$HOME`, or a repository-relative path.\n' >&2
            printf 'Then re-stage every affected file with `git add` and retry the commit.\n' >&2
            return 1
          fi
        fi
      fi
    fi
  fi

  # Block co-authored and AI-signed commits
  if [[ "$git_cmd" == "commit" ]]; then
    local commit_msg=""
    local message_value=""
    set -- "${git_cmd_args[@]}"
    while [[ $# -gt 0 ]]; do
      arg="$1"
      shift
      [[ "$arg" == "--" ]] && break
      message_value=""
      case "$arg" in
        -m|--message)
          if [[ $# -gt 0 ]]; then
            message_value="$1"
            shift
          fi
          ;;
        --message=*)
          message_value="${arg#--message=}"
          ;;
        -[^-]*m*)
          message_value="${arg#*m}"
          if [[ -z "$message_value" && $# -gt 0 ]]; then
            message_value="$1"
            shift
          fi
          ;;
        -F|--file|-C|--reuse-message|-c|--reedit-message)
          if [[ $# -gt 0 ]]; then
            local val="$1"
            shift
            if [[ -f "$val" ]] && [[ "$arg" == "-F" || "$arg" == "--file" ]]; then
              message_value="$(command cat "$val" 2>/dev/null)"
            else
              message_value="[EXTERNAL_MSG_SOURCE]"
            fi
          fi
          ;;
      esac
      if [[ -n "$message_value" ]]; then
        commit_msg="${commit_msg}${commit_msg:+$'\n\n'}${message_value}"
      fi
    done

    if [[ -n "$commit_msg" ]]; then
      if printf '%s' "$commit_msg" | command grep -qi "Co-authored-by:"; then
        printf 'swiz: Co-authored commits are blocked.\n' >&2
        printf 'Create commits without co-author attribution.\n' >&2
        return 1
      fi
      if printf '%s' "$commit_msg" | command grep -qisE "generated.*with.*claude.*code"; then
        printf 'swiz: AI-generation signatures in commit messages are blocked.\n' >&2
        printf 'Write your own commit messages.\n' >&2
        return 1
      fi
    else
      printf 'swiz: Warning: Co-authored commits are not allowed. Please ensure your commit message doesn'\''t contain '\''Co-authored-by:'\'' lines.\n' >&2
    fi
  fi

  # Delegate to chained wrapper or raw git
  _swiz_run_git "${args[@]}"
}

# ── GitHub CLI security ──────────────────────────────────────────────────────

gh() {
  if [[ -n "${SWIZ_BYPASS:-}" ]]; then
    _swiz_native_gh "$@"
    return $?
  fi

  # Identify the GitHub CLI command after inherited global options. Reading `$1`/`$2`
  # directly dispatched `gh --repo owner/name pr create` as command `--repo`, subcommand
  # `owner/name`, so the trunk guard never saw a `pr create` and the bypass was silent (#816).
  #
  # Only `--repo`/`-R` are parsed as value-taking. Guessing arity for an undocumented flag
  # is the opposite failure: a boolean read as value-taking swallows the real command.
  # Everything else leading is treated as boolean, and `--` ends option parsing.
  # Iterate values directly — bash arrays are zero-based and zsh arrays one-based, so
  # indirect positional indexing is not portable between them.
  local gh_cmd=""
  local gh_subcmd=""
  local gh_arg
  local gh_skip_value=false
  local gh_end_of_options=false
  for gh_arg in "$@"; do
    if $gh_skip_value; then
      gh_skip_value=false
      continue
    fi
    if ! $gh_end_of_options; then
      case "$gh_arg" in
        --) gh_end_of_options=true; continue ;;
        --repo|-R) gh_skip_value=true; continue ;;
        # Attached forms carry their own value; they must not consume the next token.
        --repo=*|-R=*|-R?*) continue ;;
        -*) continue ;;
      esac
    fi
    if [[ -z "$gh_cmd" ]]; then
      gh_cmd="$gh_arg"
    else
      gh_subcmd="$gh_arg"
      break
    fi
  done

  local trunk_status=0
  _swiz_trunk_mode_gh_guard "$gh_cmd" "$gh_subcmd" || trunk_status=$?
  [[ "$trunk_status" == 75 ]] && return 75
  [[ "$trunk_status" == 0 ]] && return 1
  
  if [[ "$gh_cmd" == "issue" && "$gh_subcmd" == "close" ]]; then
    local issue_close_gate
    issue_close_gate="$(_swiz_get_setting "issueCloseGate")"
    if [[ "$issue_close_gate" == "true" ]]; then
      echo "swiz: gh issue close is blocked by issue-close-gate setting." >&2
      echo "Use \`swiz issue close <number>\` instead, which handles required confirmations." >&2
      return 1
    fi
  fi

  case "$*" in
    *--admin*)
      echo "Error: gh --admin is blocked for security reasons" >&2
      echo "This flag bypasses repository protection rules and required checks" >&2
      echo "Please ensure PRs pass all required checks and obtain proper approvals" >&2
      return 1
      ;;
    *--skip-status-check*)
      local ci
      ci="$(_swiz_get_setting "ci")"
      if [[ "$ci" != "false" ]]; then
        echo "Error: gh --skip-status-check is blocked for security reasons" >&2
        echo "This flag bypasses required CI/CD status checks" >&2
        echo "Please wait for all required checks to pass before merging" >&2
        return 1
      fi
      ;;
  esac

  _swiz_run_gh "$gh_cmd" "$@"
}

# ── Daemon health ────────────────────────────────────────────────────────────
# Respect the shared daemon opt-out used by isolated tests and CLI execution.
# Otherwise, heal a missing launch agent plist in the background.
if [[ "${SWIZ_NO_DAEMON:-}" != "1" && ! -f "$HOME/Library/LaunchAgents/com.swiz.daemon.plist" ]]; then
  if command -v swiz >/dev/null 2>&1; then
    (command swiz daemon --install >/dev/null 2>&1 &)
  fi
fi
