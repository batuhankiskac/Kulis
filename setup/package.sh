#!/usr/bin/env bash
# setup/package.sh - builds a self-contained Kulis download for one platform: the Go server (one static binary),
# the web files and a launcher, so the user needs nothing installed. Used by the release workflow.
# Needs Go on the building machine (plus Node when KULIS_ICONS is set, for setup/ico.mjs); Go cross-compiles every target.
#
# Usage: setup/package.sh <target> [out dir]     target: win-x64 | linux-x64 | linux-arm64 | darwin-arm64 | darwin-x64
# Output:
#  - darwin-*: <out>/Kulis-<version>-<target>.zip holding Kulis.app (needs a Mac with swiftc). With KULIS_ICONS=<dir>
#    it also leaves Kulis.ico and kulis.png there for the Windows and Linux builds.
#  - linux-*:  <out>/Kulis-<version>-<target>.AppImage when APPIMAGETOOL (and for a foreign arch APPIMAGE_RUNTIME)
#    is set, else a .tar.gz of the same folder. KULIS_ICON_PNG gives the AppImage its icon.
#  - win-x64:  <out>/Kulis-<version>-win-x64-files.zip, the folder the installer wraps (app). The release
#    workflow adds Kulis.exe (native/KulisLauncher.cs) and builds the setup.exe from it (setup/kulis.iss).
#
# Invariants (for the AI maintainer):
#  - Only the server binary, web/, pricing/, README.md and LICENSE go in (app/). The server finds web/ and pricing/
#    next to itself.
#  - The binary is built with CGO_ENABLED=0 and -trimpath, so it needs no system libraries and names no local path.
#  - Nothing outside the out dir, KULIS_ICONS and a temp dir is written.
set -euo pipefail

TARGET="${1:-}"
OUT="${2:-dist}"

case "$TARGET" in
  win-x64|darwin-arm64|darwin-x64|linux-x64|linux-arm64) ;;
  *) echo "usage: setup/package.sh <win-x64|linux-x64|linux-arm64|darwin-arm64|darwin-x64> [out dir]" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$ROOT/package.json")"
[ -n "$VERSION" ] || { echo "no version in package.json" >&2; exit 1; }
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

PKG="Kulis-$VERSION-$TARGET"
DEST="$WORK/$PKG"
mkdir -p "$DEST/app"
GOOS="${TARGET%%-*}"; [ "$GOOS" = win ] && GOOS=windows
GOARCH="${TARGET#*-}"; [ "$GOARCH" = x64 ] && GOARCH=amd64
SERVER=kulis-server; [ "$GOOS" = windows ] && SERVER=kulis-server.exe
echo "Kulis $VERSION for $TARGET ($(go version))"
(cd "$ROOT/go" && CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -trimpath -ldflags "-s -w -X kulis/internal/app.Version=$VERSION" -o "$DEST/app/$SERVER" ./cmd/kulis)
for f in web pricing README.md LICENSE; do cp -R "$ROOT/$f" "$DEST/app/"; done
# In CI the repository is known: the app reads release.json to check for newer releases (updatecheck). It is written
# only into the package, never into the repo, which must not name the owner.
if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  printf '{ "releasesApi": "https://api.github.com/repos/%s/releases/latest" }\n' "$GITHUB_REPOSITORY" > "$DEST/app/release.json"
fi

if [ "${TARGET%%-*}" = darwin ]; then
  # macOS: a real Kulis.app (own window, Dock icon, menu bar item) with everything inside Contents/Resources.
  command -v swiftc >/dev/null || { echo "macOS packages need swiftc (run on a Mac)" >&2; exit 1; }
  ARCH="${TARGET#darwin-}"; [ "$ARCH" = x64 ] && ARCH=x86_64
  APP="$WORK/mac/Kulis.app"
  mkdir -p "$APP/Contents/MacOS"
  mkdir -p "$APP/Contents/Resources"; mv "$DEST/app" "$APP/Contents/Resources/"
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
  sed "s/@VERSION@/$VERSION/g" "$ROOT/native/Info.plist" > "$APP/Contents/Info.plist"
  printf '{\n  "server": "app/kulis-server",\n  "port": 4317,\n  "version": "%s"\n}\n' "$VERSION" > "$APP/Contents/Resources/launch.json"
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

Nothing else needs to be installed.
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
  serve|status|window|-h|--help) exec "$HERE/app/kulis-server" "$@" ;;
  *) exec "$HERE/app/kulis-server" window "$@" ;;
esac
SH
  chmod +x "$DEST/AppRun"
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
