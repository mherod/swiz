#!/bin/sh
# Git runs these entry points at the worktree root. Keep all project logic here
# so the small installed launchers work across worktrees and branch switches.
set -eu

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

launcher() {
  printf '%s\n' '#!/bin/sh' "exec sh scripts/git-hooks.sh $1 \"\$@\""
}

prepare() {
  # A source archive or a dependency inside another project must never install
  # hooks into an ancestor repository.
  [ -e .git ] || return 0
  if path=$(git config --path --get core.hooksPath); then
    printf 'prepare: preserving configured core.hooksPath "%s".\n' "$path" >&2
    if [ -z "$path" ] || [ "$path" = /dev/null ]; then
      echo 'prepare: installation skipped because the hook path is disabled.' >&2
      return
    fi
    if [ ! -d "$path" ]; then
      printf 'prepare: configured hook directory is missing: %s\n' "$path" >&2
    fi
  else
    [ "$?" -eq 1 ] || die 'Cannot inspect Git hook configuration.'
  fi
  root=$(git rev-parse --show-toplevel)
  [ "$root" = "$(pwd -P)" ] || die 'prepare: expected the Swiz worktree root.'
  common=$(git rev-parse --git-common-dir)

  # Keep existing default-directory installations on one delivery mechanism.
  # In particular, migrate old launchers before Git can execute them.
  if [ -z "$path" ]; then
    for event in pre-commit commit-msg pre-push; do
      if [ -e "$common/hooks/$event" ] || [ -L "$common/hooks/$event" ]; then
        install_launchers "$common/hooks"
        return
      fi
    done
  fi

  # Probe the actual Git client. Older versions support "hook run" but not "list".
  if git hook list pre-commit >/dev/null 2>&1 || [ "$?" -eq 1 ]; then
    bun "$(dirname "$0")/install-git-hooks.ts"
  elif [ -n "$path" ]; then
    echo 'prepare: installation skipped. Git needs config-based hooks to coexist with core.hooksPath.' >&2
  else
    install_launchers "$common/hooks"
  fi
}

# Match the complete generated 2.1.3 shell script as data, never by invoking it.
# Only the absolute helper path and the hook name vary between installations.
legacy_launcher() {
  signature=$(sed -E \
    -e 's|/[a-zA-Z0-9._/@-]+/node_modules/lefthook-[a-z0-9-]+/bin/lefthook|<bin>|g' \
    -e "s/^call_lefthook run \"$1\" /call_lefthook run \"<event>\" /" "$2" |
    git hash-object --stdin) || return 1
  [ "$signature" = 40c56d6c9efe5ef831b58c92262d1d3f0c3f937c ]
}

install_launchers() {
  hooks=$1
  [ ! -L "$hooks" ] || die "prepare: refusing to write through $hooks"
  mkdir -p "$hooks"
  set -- pre-commit commit-msg pre-push
  # Check every destination before writing any hook. Never overwrite an existing
  # manager, custom hook or dangling symlink, even when the other slots are free.
  for name do
    file=$hooks/$name
    [ ! -L "$file" ] || die "prepare: preserving existing hook $file"
    if [ -e "$file" ]; then
      [ -f "$file" ] || die "prepare: preserving existing hook $file"
      if ! launcher "$name" | cmp -s - "$file"; then
        legacy_launcher "$name" "$file" || die "prepare: preserving existing hook $file"
        [ ! -e "$file.before-swiz" ] && [ ! -L "$file.before-swiz" ] ||
          die "prepare: preserving previous backup $file.before-swiz"
      fi
      [ -x "$file" ] || die "prepare: existing hook is not executable: $file"
    fi
  done
  for name do
    file=$hooks/$name
    if [ -e "$file" ]; then
      launcher "$name" | cmp -s - "$file" && continue
      legacy_launcher "$name" "$file" || die "prepare: hook changed during installation: $file"
      mv -n "$file" "$file.before-swiz"
      printf 'prepare: archived previous launcher at %s.before-swiz\n' "$file" >&2
    fi
    (set -C; launcher "$name" > "$file")
    chmod +x "$file"
  done
}

swiz() {
  SWIZ_DIRECT=1 bun run index.ts "$@"
}

dispatch() {
  # Encode paths as data. Neither a quoted worktree nor Git's message filename
  # should be interpolated into JavaScript, JSON or shell source.
  payload=$(MESSAGE_FILE=${2-} bun -e '
    process.stdout.write(JSON.stringify({
      cwd: process.cwd(), commit_msg_file: process.env.MESSAGE_FILE || undefined
    }))' </dev/null)
  printf '%s\n' "$payload" | swiz dispatch "$1"
}

staged() {
  if git diff --cached --quiet -- "$@"; then
    return 1
  else
    [ "$?" -eq 1 ] || die 'Cannot inspect staged files.'
  fi
}

pre_commit() {
  if staged '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.json'; then
    bun scripts/check-disk-space.ts
    # lint-staged re-stages its own fixes. Never stash or hide peer edits.
    bunx --bun --no-install lint-staged --no-stash --no-hide-partially-staged
    bun scripts/check-disk-space.ts
    bun run lint
  fi
  if staged '*.ts'; then
    bun scripts/check-disk-space.ts
    bun run typecheck
  fi
  if resect_path=$(command -v resect 2>/dev/null); then
    "$resect_path" similar . --threshold=0.94 --strict --skip-same-file --same-name-only --min-lines=8 || {
      status=$?
      # A broken launcher and a strict similarity finding can both exit 1.
      if ! "$resect_path" --version >/dev/null 2>&1; then
        printf 'Commit blocked because resect could not start (%s).\n' "$resect_path" >&2
        printf '%s\n' 'Restore the linked checkout or run `pnpm add -g @mherod/resect` to repair the global link.' >&2
      fi
      return "$status"
    }
  fi
  # The user's global rules are outside this commit, so they can only warn (#1081).
  swiz memory --strict --warn-external
  dispatch preCommit
  swiz daemon --restart
}

pre_push() {
  # Only the scope selector may consume Git's ref updates on stdin.
  swiz daemon --restart </dev/null
  dispatch prePush
  selected=$(bun run scripts/get-test-scope.ts --pre-push)
  [ "$selected" != no-tests-affected ] || return 0
  [ -n "$selected" ] || die 'Pre-push test selection returned no result.'
  set --
  while IFS= read -r file; do
    set -- "$@" "./$file"
  done <<EOF
$selected
EOF
  bun scripts/check-disk-space.ts
  timeout 600 bun run scripts/run-test-batches.ts --timeout=60000 "$@"
}

if [ "$1" = prepare ]; then
  prepare
  exit 0
fi

git_dir=$(git rev-parse --absolute-git-dir)
if [ -f "$git_dir/MERGE_HEAD" ] || [ -d "$git_dir/rebase-merge" ] || [ -d "$git_dir/rebase-apply" ]; then
  exit 0
fi

case "$1" in
  pre-commit) pre_commit ;;
  commit-msg)
    dispatch commitMsg "$2"
    bunx --bun --no-install commitlint --edit "$2"
    ;;
  pre-push) pre_push ;;
  *) die "Unknown Git hook: $1" ;;
esac
