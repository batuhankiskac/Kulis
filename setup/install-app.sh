#!/usr/bin/env bash
# setup/install-app.sh - builds Kulis.app from this checkout and installs it as ~/Applications/Kulis.app (macOS).
# Needs Go and the Xcode command line tools. The app is self-contained: this folder can move or go away afterwards.
# An existing Kulis.app is replaced only after the new one is built, and never while it is running.
set -euo pipefail

[ "$(uname)" = Darwin ] || { echo "Kulis.app is macOS only; see README.md for Linux and Windows" >&2; exit 1; }
for t in go swiftc; do command -v "$t" >/dev/null || { echo "$t not found (needed to build Kulis.app)" >&2; exit 1; }; done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$HOME/Applications/Kulis.app"
running() { ps -axo comm= | grep -qxF "$DEST/Contents/MacOS/Kulis"; }
if running; then echo "Kulis is running: quit it first (menu bar item > Quit Kulis)" >&2; exit 1; fi

ARCH=arm64; [ "$(uname -m)" = x86_64 ] && ARCH=x64
mkdir -p "$HOME/Applications"
# The work folder sits next to the target, so the final moves are renames on one volume.
WORK="$(mktemp -d "$HOME/Applications/.kulis-install.XXXXXX")"; trap 'rm -rf "$WORK"' EXIT
bash "$ROOT/setup/package.sh" "darwin-$ARCH" "$WORK/out"
ditto -x -k "$WORK"/out/*.zip "$WORK/new"
if running; then echo "Kulis was started meanwhile: quit it and run this again" >&2; exit 1; fi
if [ -e "$DEST" ]; then mv "$DEST" "$WORK/old.app"; fi
mv "$WORK"/new/*/Kulis.app "$DEST" || { [ -e "$WORK/old.app" ] && mv "$WORK/old.app" "$DEST"; exit 1; }
echo "Installed $DEST"
