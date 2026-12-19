#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APP_NAME="MIA Workstation"
BUILT_APP="$ROOT/dist/mac-arm64/$APP_NAME.app"
TARGET_APP="/Applications/$APP_NAME.app"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "此腳本只能在 macOS（MBP）執行。" >&2
  exit 1
fi

npm run release:mac:arm64

if [[ ! -d "$BUILT_APP" ]]; then
  echo "找不到建置產物：$BUILT_APP" >&2
  exit 1
fi

osascript -e "quit app \"$APP_NAME\"" >/dev/null 2>&1 || true

"$LSREGISTER" -u "$TARGET_APP" >/dev/null 2>&1 || true
"$LSREGISTER" -u "$BUILT_APP" >/dev/null 2>&1 || true

if ! rm -rf "$TARGET_APP" 2>/dev/null; then
  echo "需要管理員權限移除舊的 /Applications/$APP_NAME.app"
  sudo rm -rf "$TARGET_APP"
fi
ditto "$BUILT_APP" "$TARGET_APP"
xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true
codesign --verify --deep --strict --verbose=2 "$TARGET_APP"
"$LSREGISTER" -f "$TARGET_APP" >/dev/null 2>&1 || true

# 移除 dist 內的 App 副本，避免 LaunchServices 再次抓到開發目錄版本。
rm -rf "$ROOT/dist/mac-arm64"
killall Dock >/dev/null 2>&1 || true

open "$TARGET_APP"
echo "已安裝並開啟：$TARGET_APP"
