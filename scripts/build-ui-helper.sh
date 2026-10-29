#!/bin/bash
# 编译 macOS UI 助手成 .app(辅助功能授权按程序身份记, 要有独立的 bundle)。用法: scripts/build-ui-helper.sh <输出目录>
# --no-build: 只核对已编好的那份和源码一致, 不一致就报错退出(测试用, 免得重编让授权失效)
# 注意: 用的是临时(ad-hoc)签名, 重新编译后签名变了, 系统设置里的辅助功能授权要重新勾一次。源码没变就不重编
set -euo pipefail
cd "$(dirname "$0")/.."
NOBUILD=; [ "${1:-}" = --no-build ] && { NOBUILD=1; shift; }
OUT="${1:?用法: $0 [--no-build] <输出目录>}"
SRC=packages/ui-helper/macos
APP="$OUT/BrowserMeshUIHelper.app"
HASH="$(cat "$SRC/main.swift" "$SRC/Info.plist" | shasum -a 256 | cut -c1-16)"
STAMP="$OUT/.BrowserMeshUIHelper.src-hash" # 放在 bundle 外: bundle 里多出的文件会让签名失败
if [ -f "$APP/Contents/MacOS/BrowserMeshUIHelper" ] && [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$HASH" ]; then echo "$APP(源码没变, 未重编)"; exit 0; fi
[ -n "$NOBUILD" ] && { echo "UI 助手源码和已编好的不一致: 要重编, 重编后辅助功能授权要重新勾。先手工跑 scripts/build-ui-helper.sh $OUT" >&2; exit 3; }
mkdir -p "$APP/Contents/MacOS"
cp "$SRC/Info.plist" "$APP/Contents/Info.plist"
swiftc -O -o "$APP/Contents/MacOS/BrowserMeshUIHelper" "$SRC/main.swift"
rm -f "$APP/Contents/.src-hash"
codesign --force --sign - "$APP"
rm -f "$APP/Contents/.src-hash"
echo "$HASH" > "$STAMP"
echo "$APP"
