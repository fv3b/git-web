#!/bin/bash
# Build GitWeb.app and a DMG for macOS.
#
# Requirements: Xcode Command Line Tools (swiftc, iconutil, hdiutil) and uv
# (https://docs.astral.sh/uv/).  The app bundles a relocatable Python runtime,
# so the Mac that installs the DMG does not need Python or Homebrew.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="${BUILD_DIR:-$ROOT/build}"
VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
ARCH="$(uname -m)"
APP="$BUILD/GitWeb.app"
DMG="$BUILD/GitWeb-$VERSION-macos-$ARCH.dmg"
PY_VERSION="${PY_VERSION:-3.12}"

say() { printf '\n==> %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v xcrun >/dev/null || fail "缺少 Xcode Command Line Tools（xcrun）"
command -v iconutil >/dev/null || fail "缺少 iconutil（Xcode Command Line Tools）"
command -v hdiutil >/dev/null || fail "缺少 hdiutil"
command -v uv >/dev/null || fail "缺少 uv；请先安装 uv（brew install uv）"

say "准备 Python ${PY_VERSION}（uv 管理的可搬运运行时）"
uv python install --managed-python "$PY_VERSION" >/dev/null
PYTHON_BIN="$(uv python find --managed-python "$PY_VERSION")"
PY_ROOT="$(cd "$(dirname "$PYTHON_BIN")/.." && pwd -P)"
[ -d "$PY_ROOT/lib" ] || fail "找不到 Python 运行时：$PY_ROOT"

say "清理构建目录"
rm -rf "$APP" "$BUILD/AppIcon.iconset" "$BUILD/dmg" "$BUILD/icon_1024.png"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$BUILD"

say "写入 Info.plist（版本 ${VERSION}）"
sed "s/__VERSION__/$VERSION/g" "$ROOT/macos/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null

say "编译 Swift 应用（${ARCH}）"
TARGET="$ARCH-apple-macos12.0"
xcrun swiftc \
  -O -parse-as-library -swift-version 5 \
  -target "$TARGET" \
  -framework Cocoa -framework WebKit \
  "$ROOT/macos/GitWeb.swift" \
  -o "$APP/Contents/MacOS/GitWeb"

say "复制 Python 运行时"
ditto "$PY_ROOT" "$APP/Contents/Resources/python"
find "$APP/Contents/Resources/python" -name "__pycache__" -type d -prune -exec rm -rf {} + 2>/dev/null || true
# Prove the runtime is relocatable before shipping it.
env -i PATH=/usr/bin:/bin HOME="$HOME" \
  "$APP/Contents/Resources/python/bin/python3" \
  -c 'import ssl, sqlite3, zlib; print("python runtime ok")' >/dev/null

say "复制服务端代码"
rsync -a \
  --exclude '.git' \
  --exclude 'tests' \
  --exclude 'macos' \
  --exclude 'build' \
  --exclude '.github' \
  --exclude '__pycache__' \
  --exclude '*.pyc' \
  "$ROOT/" "$APP/Contents/Resources/server/"

say "编译原生文件夹选择器"
xcrun swiftc -O "$ROOT/macos/folder_picker.swift" -o "$APP/Contents/Resources/server/folder-picker"

say "生成图标"
mkdir -p "$BUILD/AppIcon.iconset"
xcrun swift "$ROOT/macos/make_icon.swift" "$BUILD/icon_1024.png" >/dev/null
make_icon() {
  local size="$1" name="$2"
  sips -z "$size" "$size" "$BUILD/icon_1024.png" --out "$BUILD/AppIcon.iconset/$name" >/dev/null
}
make_icon 16  icon_16x16.png
make_icon 32  icon_16x16@2x.png
make_icon 32  icon_32x32.png
make_icon 64  icon_32x32@2x.png
make_icon 128 icon_128x128.png
make_icon 256 icon_128x128@2x.png
make_icon 256 icon_256x256.png
make_icon 512 icon_256x256@2x.png
make_icon 512 icon_512x512.png
make_icon 1024 icon_512x512@2x.png
iconutil -c icns "$BUILD/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

say "自检：用打包后的运行时启动服务"
PORT_FILE="$BUILD/selftest.port"
rm -f "$PORT_FILE"
PYTHONDONTWRITEBYTECODE=1 "$APP/Contents/Resources/python/bin/python3" \
  "$APP/Contents/Resources/server/server.py" \
  --port 0 --port-file "$PORT_FILE" >"$BUILD/selftest.log" 2>&1 &
SERVER_PID=$!
cleanup() { kill "$SERVER_PID" >/dev/null 2>&1 || true; }
trap cleanup EXIT
for _ in $(seq 1 100); do
  [ -s "$PORT_FILE" ] && break
  sleep 0.1
done
[ -s "$PORT_FILE" ] || { cat "$BUILD/selftest.log" >&2; fail "打包后的服务没有启动"; }
PORT="$(cat "$PORT_FILE")"
HEALTH="$(curl -fsS "http://127.0.0.1:$PORT/api/health")"
case "$HEALTH" in
  *'"app": "git-web"'*) ;;
  *) fail "健康检查失败：$HEALTH" ;;
esac
kill "$SERVER_PID" >/dev/null 2>&1 || true
rm -f "$PORT_FILE"
trap - EXIT
say "自检通过：$HEALTH"

# The self-test must not leave __pycache__ inside the bundle: it would break
# the code signature seal.  Clean it, then sign the final bundle.
find "$APP/Contents/Resources/server" -name "__pycache__" -type d -prune -exec rm -rf {} + 2>/dev/null || true
say "签名（ad-hoc）"
# A Developer ID certificate is not required for local use.  Ad-hoc signing
# keeps macOS happy about the bundle structure; the first launch still needs
# the usual right-click -> Open because the app is not notarized.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || codesign --force --sign - "$APP" >/dev/null
codesign --verify --deep --strict "$APP" >/dev/null || fail "应用签名校验失败"

if [ "${SKIP_DMG:-0}" != "1" ]; then
  say "制作 DMG"
  mkdir -p "$BUILD/dmg"
  ditto "$APP" "$BUILD/dmg/GitWeb.app"
  ln -s /Applications "$BUILD/dmg/Applications"
  cp "$ROOT/macos/安装说明.txt" "$BUILD/dmg/安装说明.txt"
  rm -f "$DMG"
  hdiutil create -volname "Git 工作台" -srcfolder "$BUILD/dmg" -ov -format UDZO "$DMG" >/dev/null
  codesign --force --sign - "$DMG" >/dev/null 2>&1 || true
  say "完成"
  printf '应用：%s\nDMG：%s\n' "$APP" "$DMG"
  shasum -a 256 "$DMG"
else
  say "完成（跳过 DMG）"
  printf '应用：%s\n' "$APP"
fi
