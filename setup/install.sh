#!/usr/bin/env bash
# setup/install.sh - installs the agent workflow Kulis is built to watch: the
# skills plugin, the team workflow and, on request, the Beyin memory system.
#
# This script is separate from the dashboard on purpose. Kulis itself (the Go server
# in go/ and the UI in web/) stays read-only; everything that changes the machine lives here and runs
# only when the user starts it.
#
# Invariant: every state-changing command goes through run(), so --dry-run
# prints exactly what a real run would execute and changes nothing.
set -euo pipefail

SKILLS_REPO="batuhankiskac/batuhan-skills"
SKILLS_PLUGIN="my-skills@batuhan-skills"
BEYIN_REPO="https://github.com/avenoxai/avenoxbeyin.git"
# Pinned so an upstream release cannot change what this installer runs.
BEYIN_TAG="v3.21.0"

STACK_HOME="${KULIS_SETUP_HOME:-$HOME/.local/share/kulis-setup}"
CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
# A relative path would make the team.js link target relative to the link's own folder (a dangling link).
case "$CLAUDE_HOME" in /*) ;; *) CLAUDE_HOME="$PWD/$CLAUDE_HOME" ;; esac
case "$STACK_HOME" in /*) ;; *) STACK_HOME="$PWD/$STACK_HOME" ;; esac

DRY_RUN=0
MEMORY_VAULT=""

usage() {
  cat <<USAGE
Usage: setup/install.sh [--dry-run] [--with-memory <vault path>]

  --dry-run              print the commands without running them
  --with-memory <path>   also install the Beyin memory system into this
                         Obsidian vault folder (needs python3)
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --with-memory)
      { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "error: --with-memory needs a vault path" >&2; exit 2; }
      MEMORY_VAULT="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'would run:'; printf ' %q' "$@"; printf '\n'
  else
    "$@"
  fi
}

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "error: '$1' is required ($2)" >&2; exit 1; }
}

# Clone on first install, fast-forward on later ones; never discards local work.
sync_repo() { # url dir [tag]
  local url="$1" dir="$2" tag="${3:-}"
  if [ -d "$dir/.git" ]; then
    run git -C "$dir" fetch --tags --quiet origin
    if [ -n "$tag" ]; then run git -C "$dir" checkout --quiet "$tag"
    else run git -C "$dir" pull --ff-only --quiet; fi
  elif [ -n "$tag" ]; then
    run git clone --quiet --branch "$tag" --depth 1 "$url" "$dir"
  else
    run git clone --quiet "$url" "$dir"
  fi
}

echo "== Checking prerequisites"
need git "to fetch the components"
need claude "Claude Code CLI, https://claude.com/claude-code"
if [ -n "$MEMORY_VAULT" ]; then
  need python3 "the Beyin installer is a Python script"
  case "$MEMORY_VAULT" in /*) ;; *) echo "error: the vault path must be absolute" >&2; exit 2 ;; esac
fi

echo "== Skills plugin"
run claude plugin marketplace add "$SKILLS_REPO"
run claude plugin install "$SKILLS_PLUGIN"

echo "== Team workflow"
# Plugins cannot ship saved workflows, so the script is linked from the
# marketplace checkout; updating the marketplace updates the workflow too.
run mkdir -p "$CLAUDE_HOME/workflows"
TEAM_LINK="$CLAUDE_HOME/workflows/team.js"
TEAM_TARGET="$CLAUDE_HOME/plugins/marketplaces/batuhan-skills/workflows/team.js"
# A team.js the user wrote, or their own link to somewhere else, is moved aside, never silently replaced.
if { [ -e "$TEAM_LINK" ] && [ ! -L "$TEAM_LINK" ]; } || { [ -L "$TEAM_LINK" ] && [ "$(readlink "$TEAM_LINK")" != "$TEAM_TARGET" ]; }; then
  TEAM_BAK="$TEAM_LINK.bak.$(date +%Y%m%d%H%M%S)"
  echo "note: keeping your existing team.js as $TEAM_BAK"
  run mv "$TEAM_LINK" "$TEAM_BAK"
fi
run ln -sfn "$TEAM_TARGET" "$TEAM_LINK"

if [ -n "$MEMORY_VAULT" ]; then
  echo "== Beyin memory ($BEYIN_TAG)"
  run mkdir -p "$STACK_HOME" "$MEMORY_VAULT"
  sync_repo "$BEYIN_REPO" "$STACK_HOME/beyin" "$BEYIN_TAG"
  # Beyin's own installer owns the vault layout; this script only calls it.
  run python3 "$STACK_HOME/beyin/scripts/install_v3.py" --vault "$MEMORY_VAULT"
fi

echo "== Done. Restart Claude Code, then run setup/doctor.sh to check the install."
