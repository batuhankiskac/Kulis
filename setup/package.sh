#!/usr/bin/env bash
# setup/package.sh - builds a self-contained Kulis download for one platform: the app source plus a pinned
# official Node runtime and a launcher, so the user needs nothing installed. Used by the release workflow.
#
# Usage: setup/package.sh <target> [out dir]     target: win-x64 | linux-x64 | linux-arm64 | darwin-arm64 | darwin-x64
# Output:
#  - darwin-*: <out>/Kulis-<version>-<target>.zip holding Kulis.app (needs a Mac with swiftc). With KULIS_ICONS=<dir>
#    it also leaves Kulis.ico and kulis.png there for the Windows and Linux builds.
#  - linux-*:  <out>/Kulis-<version>-<target>.AppImage when APPIMAGETOOL (and for a foreign arch APPIMAGE_RUNTIME)
#    is set, else a .tar.gz of the same folder. KULIS_ICON_PNG gives the AppImage its icon.
#  - win-x64:  <out>/Kulis-<version>-win-x64-files.zip, the folder the installer wraps (runtime, app). The release
#    workflow adds Kulis.exe (native/KulisLauncher.cs) and builds the setup.exe from it (setup/kulis.iss).
#
# Invariants (for the AI maintainer):
#  - Only the files listed in package.json "files" go in, so tests, ledgers and dev notes never ship.
#  - The Node archive is checked against nodejs.org's SHASUMS256.txt before it is unpacked.
#  - Nothing outside the out dir, KULIS_ICONS and a temp dir is written.
set -euo pipefail

TARGET="${1:-}"
OUT="${2:-dist}"
NODE_MAJOR="${KULIS_NODE_MAJOR:-24}"

case "$TARGET" in
  win-x64|darwin-arm64|darwin-x64|linux-x64|linux-arm64) ;;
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
NODE_FILE="$NODE_NAME.$([ "$TARGET" = win-x64 ] && echo zip || echo tar.gz)"
echo "Kulis $VERSION for $TARGET with Node $NODE_VERSION"

curl -fsSL -o "$WORK/$NODE_FILE" "https://nodejs.org/dist/$NODE_VERSION/$NODE_FILE"
curl -fsSL -o "$WORK/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
WANT="$(grep " $NODE_FILE\$" "$WORK/SHASUMS256.txt" | cut -d' ' -f1)"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum "$WORK/$NODE_FILE" | cut -d' ' -f1)"; else GOT="$(shasum -a 256 "$WORK/$NODE_FILE" | cut -d' ' -f1)"; fi
[ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "Node checksum mismatch for $NODE_FILE" >&2; exit 1; }

PKG="Kulis-$VERSION-$TARGET"
DEST="$WORK/$PKG"
mkdir -p "$DEST/app"
if [ "$TARGET" = win-x64 ]; then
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
# In CI the repository is known: the app reads release.json to check for newer releases (src/app.js). It is written
# only into the package, never into the repo, which must not name the owner.
if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  printf '{ "releasesApi": "https://api.github.com/repos/%s/releases/latest" }\n' "$GITHUB_REPOSITORY" > "$DEST/app/release.json"
fi
case "$TARGET" in darwin-*) ;; *) rm -rf "$DEST/app/native" ;; esac

if [ "${TARGET%%-*}" = darwin ]; then
  # macOS: a real Kulis.app (own window, Dock icon, menu bar item) with everything inside Contents/Resources.
  command -v swiftc >/dev/null || { echo "macOS packages need swiftc (run on a Mac)" >&2; exit 1; }
  ARCH="${TARGET#darwin-}"; [ "$ARCH" = x64 ] && ARCH=x86_64
  APP="$WORK/mac/Kulis.app"
  mkdir -p "$APP/Contents/MacOS"
  mkdir -p "$APP/Contents/Resources"; mv "$DEST/app" "$DEST/runtime" "$APP/Contents/Resources/"
  swiftc -O -target "$ARCH-apple-macos12" "$ROOT/native/KulisWindow.swift" -o "$APP/Contents/MacOS/Kulis"
  # The icon is drawn by the binary itself; a host-arch build renders it so cross builds get one too.
  swiftc -O "$ROOT/native/KulisWindow.swift" -o "$WORK/icon-maker"
  "$WORK/icon-maker" --make-icon "$WORK/AppIcon.iconset" && iconutil -c icns "$WORK/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns" || echo "no icon (continuing)"
  if [ -n "${KULIS_ICONS:-}" ] && [ -f "$WORK/AppIcon.iconset/icon_256x256.png" ]; then
    mkdir -p "$KULIS_ICONS"
    I="$WORK/AppIcon.iconset"
    node "$ROOT/setup/ico.mjs" "$KULIS_ICONS/Kulis.ico" "$I/icon_16x16.png" "$I/icon_32x32.png" "$I/icon_32x32@2x.png" "$I/icon_256x256.png"
    cp "$I/icon_256x256.png" "$KULIS_ICONS/kulis.png"
  fi
  (cd "$ROOT" && node --input-type=module -e "import { infoPlist } from './src/desktop.js'; process.stdout.write(infoPlist('$VERSION'))") > "$APP/Contents/Info.plist"
  printf '{\n  "node": "runtime/node",\n  "script": "app/bin/kulis.js",\n  "port": 4317,\n  "version": "%s"\n}\n' "$VERSION" > "$APP/Contents/Resources/launch.json"
  # Ad-hoc signature: Apple Silicon refuses unsigned code. Not notarized, so the first open needs a confirmation.
  codesign --force --sign - "$APP"
  codesign --verify --strict "$APP"
  cat > "$WORK/mac/README.txt" <<'TXT'
Kulis for macOS
===============
Drag Kulis.app to Applications (or anywhere) and open it. Kulis opens in its own window and adds a menu bar item;
closing the window keeps it running in the menu bar, Quit Kulis stops it.

The app is not notarized by Apple, so the first open is blocked: open System Settings > Privacy & Security and
click "Open Anyway" next to the Kulis message (or run: xattr -dr com.apple.quarantine /path/to/Kulis.app).

Nothing needs to be installed: the app carries its own Node runtime.
TXT
  mkdir -p "$WORK/zip/$PKG"; mv "$APP" "$WORK/mac/README.txt" "$WORK/zip/$PKG/"
  ditto -c -k --sequesterRsrc --keepParent "$WORK/zip/$PKG" "$OUT/$PKG.zip"
  echo "$OUT/$PKG.zip"
elif [ "$TARGET" = win-x64 ]; then
  (cd "$WORK" && zip -qr "$OUT/$PKG-files.zip" "$PKG")
  echo "$OUT/$PKG-files.zip"
else
  # Linux: an AppImage, one file the user marks executable and double-clicks. AppRun starts `kulis window`
  # (its own Chrome/Chromium/Edge/Brave app window; closing it stops Kulis); other commands pass through.
  cat > "$DEST/AppRun" <<'SH'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
case "${1:-}" in
  serve|status|window|-h|--help) exec "$HERE/runtime/node" "$HERE/app/bin/kulis.js" "$@" ;;
  *) exec "$HERE/runtime/node" "$HERE/app/bin/kulis.js" window "$@" ;;
esac
SH
  chmod +x "$DEST/AppRun" "$DEST/runtime/node"
  printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=Kulis' 'Comment=Read-only dashboard for AI coding agents' 'Exec=kulis' 'Icon=kulis' 'Categories=Development;' 'Terminal=false' > "$DEST/kulis.desktop"
  if [ -n "${KULIS_ICON_PNG:-}" ]; then cp "$KULIS_ICON_PNG" "$DEST/kulis.png"; fi
  if [ -n "${APPIMAGETOOL:-}" ]; then
    [ -f "$DEST/kulis.png" ] || { echo "an AppImage needs KULIS_ICON_PNG" >&2; exit 1; }
    ARCH="$([ "$TARGET" = linux-arm64 ] && echo aarch64 || echo x86_64)"
    RT=(); [ -n "${APPIMAGE_RUNTIME:-}" ] && RT=(--runtime-file "$APPIMAGE_RUNTIME")
    ARCH="$ARCH" "$APPIMAGETOOL" --no-appstream ${RT[@]+"${RT[@]}"} "$DEST" "$OUT/$PKG.AppImage"
    echo "$OUT/$PKG.AppImage"
  else
    tar -czf "$OUT/$PKG.tar.gz" -C "$WORK" "$PKG"
    echo "$OUT/$PKG.tar.gz"
  fi
fi
