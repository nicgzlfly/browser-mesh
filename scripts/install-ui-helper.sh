#!/bin/bash
# 安装 macOS UI 助手(M8b, 操作 Chrome 自身界面): 编译 .app 到 $BM_HOME/bin, 注册独立的 LaunchAgent <label>.ui
# 装完还要人在 系统设置 → 隐私与安全性 → 辅助功能 里点「+」加入 $BM_HOME/bin/BrowserMeshUIHelper.app 并打开开关;
# 本脚本不会、也不能替你打开(那正是要防的事)。重新编译(源码变了)后签名会变, 要把它删掉重新加一次
# 用法: scripts/install-ui-helper.sh [--dry-run] [--uninstall]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BM_HOME="${BM_HOME:-$HOME/Library/Application Support/BrowserMesh}"
LOG_DIR="${BM_LOGS:-$HOME/Library/Logs/BrowserMesh}"
LABEL="${BM_LABEL:-dev.browsermesh.daemon}.ui"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
[ "$(uname)" = Darwin ] || { echo "错误: UI 助手目前只有 macOS 版" >&2; exit 1; }

if [ "${1:-}" = --uninstall ]; then
  /bin/launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "[ok] 停止 $LABEL" || echo "[跳过] $LABEL 没在运行"
  [ -f "$PLIST" ] && rm -f "$PLIST" && echo "[ok] 删除 $PLIST"
  echo "辅助功能列表里的 BrowserMeshUIHelper 请在系统设置里手动移除"; exit 0
fi

APP="$("$REPO/scripts/build-ui-helper.sh" "$BM_HOME/bin" | tail -1 | sed 's/(.*$//')"
BIN="$APP/Contents/MacOS/BrowserMeshUIHelper"
OUT="$PLIST"; [ "${1:-}" = --dry-run ] && OUT="$(mktemp -t browsermesh-ui).plist"
mkdir -p "$(dirname "$OUT")" "$LOG_DIR"
/usr/bin/python3 - "$OUT" "$LABEL" "$BIN" "$BM_HOME/run/ui.sock" "$BM_HOME/run/daemon.pid" "$REPO/packages/daemon/daemon.mjs" "$LOG_DIR" <<'PY'
import plistlib, sys
out, label, binp, sock, pidf, daemon, logs = sys.argv[1:]
plistlib.dump({'Label': label, 'ProgramArguments': [binp, '--serve', sock, '--daemon-pid-file', pidf, '--daemon-script', daemon],
  'RunAtLoad': True, 'KeepAlive': True, 'StandardOutPath': f'{logs}/ui-helper.out.log', 'StandardErrorPath': f'{logs}/ui-helper.err.log'}, open(out, 'wb'))
PY
chmod 644 "$OUT"; /usr/bin/plutil -lint "$OUT" >/dev/null
if [ "${1:-}" = --dry-run ]; then echo "dry-run: $OUT(未注册、未启动)"; exit 0; fi
/bin/launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
/bin/launchctl bootstrap "gui/$(id -u)" "$PLIST"
cat <<MSG
=== UI 助手已安装: $LABEL ===
程序: $APP
下一步(要人来做): 系统设置 → 隐私与安全性 → 辅助功能 →「+」→ 选上面的 .app → 打开开关
然后: node packages/daemon/cli.mjs ui-status   # trusted 变成 true 即可
MSG
