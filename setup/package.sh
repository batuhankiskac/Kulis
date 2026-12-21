#!/usr/bin/env bash
# setup/package.sh - builds a self-contained Kulis download for one platform: the app source plus a pinned
# official Node runtime and a launcher, so the user needs nothing installed. Used by the release workflow.
#
# Usage: setup/package.sh <target> [out dir]     target: win-x64 | linux-x64 | linux-arm64 | darwin-arm64 | darwin-x64
# Output: <out>/Kulis-<version>-<target>.zip (Windows) or .tar.gz (others).
#
# Invariants (for the AI maintainer):
#  - Only the files listed in package.json "files" go in, so tests, ledgers and dev notes never ship.
#  - The Node archive is checked against nodejs.org's SHASUMS256.txt before it is unpacked.
#  - Nothing outside the out dir and a temp dir is written.
set -euo pipefail

TARGET="${1:-}"
OUT="${2:-dist}"
NODE_MAJOR="${KULIS_NODE_MAJOR:-24}"

case "$TARGET" in
  win-x64) EXT=zip ;;
  linux-x64|linux-arm64|darwin-arm64|darwin-x64) EXT=tar.gz ;;
  *) echo "usage: setup/package.sh <win-x64|linux-x64|linux-arm64|darwin-arm64|darwin-x64> [out dir]" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# Newest release of the pinned major line, from the official index.
NODE_VERSION="${KULIS_NODE_VERSION:-$(curl -fsSL https://nodejs.org/dist/index.json | node -e "
  let s = ''; process.stdin.on('data', (d) => s += d).on('end', () => {
    const v = JSON.parse(s).find((r) => r.version.startsWith('v$NODE_MAJOR.'));
    if (!v) process.exit(1); console.log(v.version);
  });")}"
NODE_NAME="node-$NODE_VERSION-$TARGET"
NODE_FILE="$NODE_NAME.$([ "$EXT" = zip ] && echo zip || echo tar.gz)"
echo "Kulis $VERSION for $TARGET with Node $NODE_VERSION"

curl -fsSL -o "$WORK/$NODE_FILE" "https://nodejs.org/dist/$NODE_VERSION/$NODE_FILE"
curl -fsSL -o "$WORK/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
WANT="$(grep " $NODE_FILE\$" "$WORK/SHASUMS256.txt" | cut -d' ' -f1)"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum "$WORK/$NODE_FILE" | cut -d' ' -f1)"; else GOT="$(shasum -a 256 "$WORK/$NODE_FILE" | cut -d' ' -f1)"; fi
[ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "Node checksum mismatch for $NODE_FILE" >&2; exit 1; }

PKG="Kulis-$VERSION-$TARGET"
DEST="$WORK/$PKG"
mkdir -p "$DEST/app"
if [ "$EXT" = zip ]; then
  (cd "$WORK" && unzip -q "$NODE_FILE")
  mkdir -p "$DEST/runtime"; cp "$WORK/$NODE_NAME/node.exe" "$WORK/$NODE_NAME/LICENSE" "$DEST/runtime/"
else
  tar -xzf "$WORK/$NODE_FILE" -C "$WORK"
  mkdir -p "$DEST/runtime"; cp "$WORK/$NODE_NAME/bin/node" "$WORK/$NODE_NAME/LICENSE" "$DEST/runtime/"
fi

# App files: exactly package.json "files" plus package.json itself.
for f in package.json $(node -p "require('$ROOT/package.json').files.join(' ')"); do
  [ -e "$ROOT/$f" ] && cp -R "$ROOT/$f" "$DEST/app/"
done
rm -rf "$DEST/app/docs/screenshots"
case "$TARGET" in darwin-*) ;; *) rm -rf "$DEST/app/native" ;; esac

if [ "$EXT" = zip ]; then
  # Windows: Kulis.cmd starts the server minimised and opens an Edge/Chrome app window. Closing the minimised
  # "Kulis" console window stops it.
  printf '%s\r\n' '@echo off' 'cd /d "%~dp0"' 'start "Kulis" /min "%~dp0runtime\node.exe" "%~dp0app\bin\kulis.js" %*' > "$DEST/Kulis.cmd"
  cat > "$DEST/README.txt" <<'TXT'
Kulis for Windows
=================
Double-click Kulis.cmd. Kulis starts in a minimised "Kulis" window and opens its own app window in Microsoft Edge
(or Chrome). To stop Kulis, close the minimised "Kulis" window from the taskbar.

Nothing needs to be installed: the folder carries its own Node runtime (runtime\node.exe). You can move the folder
anywhere. Windows SmartScreen may warn on first start because the files are not signed; choose "More info" then
"Run anyway".

Demo data (safe for screenshots): Kulis.cmd --demo
TXT
  (cd "$WORK" && zip -qr "$OUT/$PKG.zip" "$PKG")
  echo "$OUT/$PKG.zip"
else
  cat > "$DEST/kulis" <<'SH'
#!/bin/sh
# Starts Kulis with the bundled Node runtime and opens its window (Chrome/Chromium/Edge/Brave app mode).
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/runtime/node" "$DIR/app/bin/kulis.js" "$@"
SH
  chmod +x "$DEST/kulis" "$DEST/runtime/node"
  cat > "$DEST/README.txt" <<'TXT'
Kulis
=====
Run ./kulis from this folder. Kulis opens its own window in Chrome, Chromium, Edge or Brave (app mode); without
one of those it prints the address to open in any browser. Ctrl+C in the terminal stops it.

Nothing needs to be installed: the folder carries its own Node runtime (runtime/node).
Demo data (safe for screenshots): ./kulis --demo
TXT
  tar -czf "$OUT/$PKG.tar.gz" -C "$WORK" "$PKG"
  echo "$OUT/$PKG.tar.gz"
fi
