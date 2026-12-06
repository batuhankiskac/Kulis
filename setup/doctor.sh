#!/usr/bin/env bash
# setup/doctor.sh - read-only health check: reports what is installed and what is missing.
# Exit code is the number of failed required checks (optional parts only warn).
set -uo pipefail

STACK_HOME="${KULIS_SETUP_HOME:-$HOME/.local/share/kulis-setup}"
CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
fail=0

ok()   { printf 'ok    %s\n' "$1"; }
bad()  { printf 'FAIL  %s\n' "$1"; fail=$((fail + 1)); }
skip() { printf 'skip  %s\n' "$1"; }

command -v git >/dev/null 2>&1 && ok "git" || bad "git not found"
command -v claude >/dev/null 2>&1 && ok "claude CLI" || bad "claude CLI not found"

if command -v claude >/dev/null 2>&1 && claude plugin list 2>/dev/null | grep -q 'my-skills@batuhan-skills'; then
  ok "skills plugin installed"
else
  bad "skills plugin my-skills@batuhan-skills is not installed"
fi

wf="$CLAUDE_HOME/workflows/team.js"
if [ -L "$wf" ] && [ -e "$wf" ]; then ok "team workflow linked"
elif [ -L "$wf" ]; then bad "team workflow link is broken: $wf"
else bad "team workflow is not linked: $wf"; fi

# Optional helpers some skills delegate to.
for tool in agy omp ffmpeg; do
  command -v "$tool" >/dev/null 2>&1 && ok "$tool (optional)" || skip "$tool not found (optional)"
done

if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; then
  ok "Node >= 24 for Kulis"
else bad "Kulis needs Node >= 24"; fi

[ -d "$STACK_HOME/beyin/.git" ] && ok "Beyin installer present" || skip "Beyin memory not installed (optional)"

exit "$fail"
