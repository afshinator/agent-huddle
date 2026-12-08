#!/usr/bin/env bash
# Close the panes a finished room left behind, and retire its worktree.
#
#   ./rooms/cleanup.sh            close leftover room panes, retire merged worktrees
#   ./rooms/cleanup.sh --dry-run  say what it would do, change nothing
#
# A room's panes are the chat, one per agent and the input strip, all with a working directory inside the room's
# own collateral: the run directory `_run/<NNN>-<slug>` or the linked worktree `<repo>-<NNN>-<slug>`. The pane the
# human is typing in is never touched, and a pane is left alone when any process still names that room, because
# that is a room that is running rather than one that died.
#
# A worktree is retired only when nothing names its room any more, its branch is contained in `main`, and the tree
# is clean. Anything else is reported for a human to decide: discarding uncommitted work is not cleanup.
set -euo pipefail

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

herdr() { command herdr "$@"; }
say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" -eq 1 ]; then say "would: $*"; else "$@"; fi; }

# The room a path belongs to: its run directory, which both the room's own argv and every pane of the room lead
# back to. A pane sits in the run directory or in the linked worktree, and the worktree name carries the run number
# and slug, so `<repo>-<NNN>-<slug>` maps to `<repo>/_run/<NNN>-<slug>`. Empty for a path that is not a room's.
room_key() {
  local path="$1" base num slug
  case "$path" in
    */_run/[0-9]*-*)
      base=${path%%/_run/*}
      slug=${path#*/_run/}
      printf '%s/_run/%s\n' "$base" "${slug%%/*}"
      ;;
    *-[0-9][0-9][0-9]-*)
      base=${path%-[0-9][0-9][0-9]-*}
      num=${path#"$base"-}
      num=${num%%-*}
      slug=${path##*-}
      printf '%s/_run/%s-%s\n' "$base" "$num" "$slug"
      ;;
    *) printf '\n' ;;
  esac
}

focused=$(herdr pane current | jq -r '.result.pane.pane_id')
panes=$(herdr pane list | jq -r '.result.panes[] | "\(.pane_id)\t\(.foreground_cwd // "")"')

closed=0
while IFS=$'\t' read -r pane cwd; do
  [ -z "$pane" ] && continue
  [ "$pane" = "$focused" ] && continue
  key=$(room_key "$cwd")
  [ -z "$key" ] && continue
  if pgrep -f -- "$key" >/dev/null 2>&1; then
    say "keep   $pane  $cwd  (a process still names $key)"
    continue
  fi
  run herdr pane close "$pane"
  closed=$((closed + 1))
done <<<"$panes"

# Worktrees: only the retired ones go, and `prune` clears the bookkeeping of a directory already deleted.
while read -r line; do
  case "$line" in
    worktree\ *) ;;
    *) continue ;;
  esac
  dir=${line#worktree }
  case "$dir" in
    *-[0-9][0-9][0-9]-*) ;;
    *) continue ;;
  esac
  key=$(room_key "$dir")
  [ -n "$key" ] && pgrep -f -- "$key" >/dev/null 2>&1 && { say "keep   worktree $dir (a process still names it)"; continue; }
  repo=$(cd "$dir" 2>/dev/null && git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | sed 's|/\.git$||') || true
  [ -z "${repo:-}" ] && { say "skip   worktree $dir (not readable)"; continue; }
  branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
  dirty=$(git -C "$dir" status --porcelain 2>/dev/null || echo "?")
  if [ -n "$dirty" ]; then
    say "leave  worktree $dir (uncommitted work)"
  elif [ "$branch" != "detached" ] && ! git -C "$repo" merge-base --is-ancestor "$branch" main 2>/dev/null; then
    say "leave  worktree $dir ($branch is not contained in main)"
  else
    run git -C "$repo" worktree remove --force "$dir"
  fi
done < <(for repo in $(git rev-parse --path-format=absolute --git-common-dir | sed 's|/\.git$||'); do git -C "$repo" worktree list --porcelain; done)

for repo in $(git rev-parse --path-format=absolute --git-common-dir | sed 's|/\.git$||'); do
  run git -C "$repo" worktree prune
done

say "panes closed: $closed"
