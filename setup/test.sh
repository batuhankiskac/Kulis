#!/usr/bin/env bash
# setup/test.sh - runs install.sh against fake `claude` and `git` binaries in a throwaway HOME,
# so the test proves which commands the installer issues without touching the
# real machine or the network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/home"
for tool in claude git; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "%s/calls.log"\n' "$tool" "$tmp" > "$tmp/bin/$tool"
  chmod +x "$tmp/bin/$tool"
done
fails=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fails=$((fails + 1)); fi; }
runi() { env -u CLAUDE_CONFIG_DIR -u KULIS_SETUP_HOME HOME="$tmp/home" PATH="$tmp/bin:$PATH" bash "$here/install.sh" "$@"; }

out="$(runi --dry-run --with-memory /abs/vault)"
check "dry run issues no command" '[ ! -e "$tmp/calls.log" ] && [ ! -e "$tmp/home/.claude" ]'
check "dry run shows the plugin install" 'grep -q "claude plugin install my-skills@batuhan-skills" <<<"$out"'
check "dry run shows the pinned memory tag" 'grep -q -- "--branch v3" <<<"$out"'

runi >/dev/null
check "real run adds the marketplace" 'grep -q "^claude plugin marketplace add batuhankiskac/batuhan-skills$" "$tmp/calls.log"'
check "real run installs the plugin" 'grep -q "^claude plugin install my-skills@batuhan-skills$" "$tmp/calls.log"'
check "real run links the team workflow" '[ -L "$tmp/home/.claude/workflows/team.js" ]'
check "optional parts stay off by default" '! grep -q "^git " "$tmp/calls.log" && [ ! -e "$tmp/home/.local/share/kulis-setup" ]'

# R5/R6: a user's own team.js is kept as a backup, never silently replaced by the link
rm -f "$tmp/home/.claude/workflows/team.js"; echo "MY WORKFLOW" > "$tmp/home/.claude/workflows/team.js"
runi >/dev/null
check "an existing team.js is backed up before linking" 'grep -qx "MY WORKFLOW" "$tmp"/home/.claude/workflows/team.js.bak* && [ -L "$tmp/home/.claude/workflows/team.js" ]'

# R11: the user's own symlink is kept too; a second run keeps our own link without a new backup
rm -f "$tmp"/home/.claude/workflows/team.js*; echo mine > "$tmp/mine.js"; ln -s "$tmp/mine.js" "$tmp/home/.claude/workflows/team.js"
runi >/dev/null
check "a user's own team.js symlink is backed up" '[ "$(readlink "$tmp"/home/.claude/workflows/team.js.bak*)" = "$tmp/mine.js" ]'
runi >/dev/null
check "rerun does not back up our own link" '[ "$(ls "$tmp"/home/.claude/workflows/ | grep -c bak)" = 1 ]'
# R11: a relative CLAUDE_CONFIG_DIR still gives a link with an absolute target
(cd "$tmp" && env -u KULIS_SETUP_HOME HOME="$tmp/home" PATH="$tmp/bin:$PATH" CLAUDE_CONFIG_DIR=cfg bash "$here/install.sh" >/dev/null)
check "relative CLAUDE_CONFIG_DIR gives an absolute link target" 'case "$(readlink "$tmp/cfg/workflows/team.js")" in /*) true ;; *) false ;; esac'
check "empty vault path is refused" '! runi --with-memory "" >/dev/null 2>&1'
check "relative vault path is refused" '! runi --with-memory rel/vault >/dev/null 2>&1'
check "unknown option is refused" '! runi --nope >/dev/null 2>&1'

echo; [ "$fails" -eq 0 ] && echo "all checks passed" || { echo "$fails check(s) failed"; exit 1; }
