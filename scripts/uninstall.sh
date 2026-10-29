#!/bin/bash
# Browser Mesh 卸载(macOS): 停 LaunchAgent、删 plist / NM manifest / host 脚本。每一步不存在就跳过
# 用法: scripts/uninstall.sh [--purge [--yes]]
#   NM host 名、label、装过的 profile 目录从 BM_HOME/install.json 读; 也可用 BM_NM_HOST / BM_LABEL / --profile-dir 指定
#   --purge 连数据目录(BM_HOME: 审计库、授权、配置)一起删; 日志目录不动。删之前先核对: 解析真实路径、拒绝 / 和用户目录等宽目录、
#   目录里必须有安装标识(install.json 或 audit.db), 并显示目标让你输入 yes; 非交互环境要加 --yes
set -euo pipefail

BM_HOME="${BM_HOME:-$HOME/Library/Application Support/BrowserMesh}"
INSTALL_JSON="$BM_HOME/install.json"
PURGE=0
YES=0
EXTRA_PROFILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --purge)        PURGE=1; shift ;;
    --yes)          YES=1; shift ;;
    --profile-dir)  [ $# -ge 2 ] || { echo "用法: $0 [--profile-dir DIR] [--purge]" >&2; exit 1; }; EXTRA_PROFILE="$2"; shift 2 ;;
    *)              echo "用法: $0 [--profile-dir DIR] [--purge]" >&2; exit 1 ;;
  esac
done

# --purge 的目标先核对(在做任何卸载动作之前): 不对就整个中止
PURGE_DIR=""
if [ "$PURGE" -eq 1 ] && [ -e "$BM_HOME" ]; then
  PURGE_DIR="$(cd "$BM_HOME" 2>/dev/null && pwd -P)" || { echo "错误: 进不去数据目录 $BM_HOME" >&2; exit 1; }
  HOME_REAL="$(cd "$HOME" && pwd -P)"
  REPO_REAL="$(cd "$(dirname "$0")/.." && pwd -P)"
  case "$PURGE_DIR" in
    /|/Users|/Library|/System|/Applications|/private|/private/tmp|/private/var|/tmp|/var|/Volumes|/opt|/usr|"$HOME_REAL"|"$HOME_REAL/Library"|"$HOME_REAL/Library/Application Support"|"$HOME_REAL/Documents"|"$HOME_REAL/Desktop")
      echo "错误: 拒绝删除 $PURGE_DIR(范围太大)。请检查 BM_HOME" >&2; exit 1 ;;
  esac
  # 不能是仓库或用户目录的上级, 也不能是仓库本身
  case "$REPO_REAL/" in "$PURGE_DIR"/*) echo "错误: $PURGE_DIR 包含本仓库, 拒绝删除" >&2; exit 1 ;; esac
  case "$HOME_REAL/" in "$PURGE_DIR"/*) echo "错误: $PURGE_DIR 包含用户目录, 拒绝删除" >&2; exit 1 ;; esac
  [ -f "$PURGE_DIR/install.json" ] || [ -f "$PURGE_DIR/audit.db" ] || { echo "错误: $PURGE_DIR 里没有 Browser Mesh 的安装标识(install.json / audit.db), 拒绝删除" >&2; exit 1; }
  echo "将删除数据目录: $PURGE_DIR"
  if [ "$YES" -ne 1 ]; then
    if [ -t 0 ]; then read -r -p "输入 yes 确认删除: " ans; [ "$ans" = yes ] || { echo "已取消(什么都没删)"; exit 1; }
    else echo "错误: 非交互环境删除数据目录要加 --yes" >&2; exit 1; fi
  fi
fi

field() { [ -f "$INSTALL_JSON" ] && /usr/bin/plutil -extract "$1" raw -o - "$INSTALL_JSON" 2>/dev/null || true; }
NM_HOST="${BM_NM_HOST:-$(field nmHost)}"; NM_HOST="${NM_HOST:-dev.browsermesh}"
LABEL="${BM_LABEL:-$(field label)}"; LABEL="${LABEL:-dev.browsermesh.daemon}"

/bin/launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "[ok] 停止 LaunchAgent $LABEL" || echo "[跳过] LaunchAgent 没在运行"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
[ -f "$PLIST" ] && rm -f "$PLIST" && echo "[ok] 删除 $PLIST" || echo "[跳过] plist 不存在"

# 装过的 profile: install.json 记录的 + --profile-dir 给的 + 标准 Chrome 目录
PROFILES=()
i=0
while p="$(field "profiles.$i")" && [ -n "$p" ]; do PROFILES+=("$p"); i=$((i+1)); done
[ -n "$EXTRA_PROFILE" ] && PROFILES+=("$EXTRA_PROFILE")
PROFILES+=("$HOME/Library/Application Support/Google/Chrome")
for p in "${PROFILES[@]}"; do
  f="$p/NativeMessagingHosts/$NM_HOST.json"
  [ -f "$f" ] && rm -f "$f" && echo "[ok] 删除 NM manifest $f"
done

HOST_SCRIPT="$BM_HOME/bin/browsermesh-nm-host"
[ -f "$HOST_SCRIPT" ] && rm -f "$HOST_SCRIPT" && echo "[ok] 删除 host 脚本" || echo "[跳过] host 脚本不存在"

if [ "$PURGE" -eq 1 ]; then
  [ -n "$PURGE_DIR" ] && [ -d "$PURGE_DIR" ] && rm -rf "$PURGE_DIR" && echo "[ok] 删除数据目录 $PURGE_DIR" || echo "[跳过] 数据目录不存在"
else
  echo "[保留] 数据目录(加 --purge 才删): $BM_HOME"
fi
echo "=== 卸载完成。Chrome 里的扩展请到 chrome://extensions 手动移除 ==="
