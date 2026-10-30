#!/bin/bash
# Browser Mesh 安装(macOS): 注册 Native Messaging host + LaunchAgent。可重复执行, 第二次跑结果一致
# 用法: scripts/install.sh (--chrome | --profile-dir DIR) [--node PATH] [--no-launchd] [--launchd-dry-run]
#   --chrome           装进标准 Chrome 用户目录(~/Library/Application Support/Google/Chrome), 即日常 profile
#   --profile-dir DIR  装进指定的 Chrome user-data-dir(开发 / 测试实例)
# 可选环境变量: BM_HOME(数据目录) BM_NM_HOST(NM host 名, 缺省 dev.browsermesh) BM_LABEL(launchd label, 缺省 dev.browsermesh.daemon)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BM_HOME="${BM_HOME:-$HOME/Library/Application Support/BrowserMesh}"
LOG_DIR="${BM_LOGS:-$HOME/Library/Logs/BrowserMesh}"
NM_HOST="${BM_NM_HOST:-dev.browsermesh}"
LABEL="${BM_LABEL:-dev.browsermesh.daemon}"
CHROME_DIR="$HOME/Library/Application Support/Google/Chrome"
PROFILE_DIR=""
NODE_BIN=""
NO_LAUNCHD=0
DRY_RUN=0

usage() {
  sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --chrome)           PROFILE_DIR="$CHROME_DIR"; shift ;;
    --profile-dir)      [ $# -ge 2 ] || usage; PROFILE_DIR="$2"; shift 2 ;;
    --node)             [ $# -ge 2 ] || usage; NODE_BIN="$2"; shift 2 ;;
    --no-launchd)       NO_LAUNCHD=1; shift ;;
    --launchd-dry-run)  DRY_RUN=1; shift ;;
    *)                  usage ;;
  esac
done
# 目标 profile 必须显式给: 没有缺省值, 防止开发时手滑写进日常 Chrome
[ -n "$PROFILE_DIR" ] || { echo "错误: 需要 --chrome 或 --profile-dir DIR" >&2; usage; }
[ "$(uname)" = Darwin ] || { echo "错误: 目前只支持 macOS" >&2; exit 1; }

# 1. node 绝对路径(Chrome 拉起 host、launchd 拉起 daemon 时都不继承 PATH)。node:sqlite 需要 >= 22.13
find_node() {
  [ -n "$NODE_BIN" ] && { echo "$NODE_BIN"; return; }
  command -v node 2>/dev/null && return
  for c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node"; do [ -x "$c" ] && { echo "$c"; return; }; done
  ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1
}
NODE_BIN="$(find_node)"
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || { echo "错误: 找不到 node, 用 --node 指定" >&2; exit 1; }
[ -x /usr/bin/realpath ] && NODE_BIN="$(/usr/bin/realpath "$NODE_BIN")"
"$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "错误: 需要 Node.js >= 22.13(当前 $("$NODE_BIN" -v), $NODE_BIN)" >&2; exit 1; }
[ -d "$REPO/node_modules/@modelcontextprotocol/sdk" ] || { echo "错误: 先在 $REPO 执行 npm install" >&2; exit 1; }
NODE_DIR="$(dirname "$NODE_BIN")"
PLIST_PATH="$NODE_DIR"
for d in /opt/homebrew/bin /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do
  case ":$PLIST_PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PLIST_PATH="$PLIST_PATH:$d" ;; esac
done

# 2. 目录
mkdir -p "$BM_HOME/bin" "$BM_HOME/run" "$LOG_DIR"

# 3. 扩展协议文件(套用 NM host 名) + 扩展 ID
SYNC="$(BM_HOME="$BM_HOME" "$NODE_BIN" "$REPO/packages/daemon/extsync.mjs" "$NM_HOST")"
EXT_ID="$("$NODE_BIN" -e 'process.stdout.write(JSON.parse(process.argv[1]).extensionId)' "$SYNC")"

# 4. NM host 包装脚本: 绝对路径 + 写死 BM_HOME(Chrome 拉起 host 时不带我们的环境变量)
# 用 Linux / Windows 安装器同一个生成函数(每个路径单引号转义): 不用 heredoc 拼, 否则目录名里的 $(...) / 反引号会在 Chrome 拉起时被执行
HOST_SCRIPT="$("$NODE_BIN" --input-type=module -e '
const [repo, binDir, node, bmHome] = process.argv.slice(1);
const { pathToFileURL } = await import("node:url");
const { writeShWrapper } = await import(pathToFileURL(repo + "/packages/daemon/platform/unix.mjs").href);
process.stdout.write(writeShWrapper(binDir, { node, stub: repo + "/packages/daemon/nm-stub.mjs", bmHome }));
' "$REPO" "$BM_HOME/bin" "$NODE_BIN" "$BM_HOME")"

# 5. NM manifest(用 node 生成 JSON, 路径含空格不能手拼)
NM_JSON="$PROFILE_DIR/NativeMessagingHosts/$NM_HOST.json"
mkdir -p "$PROFILE_DIR/NativeMessagingHosts"
"$NODE_BIN" -e '
const [out, name, host, id] = process.argv.slice(1);
require("fs").writeFileSync(out, JSON.stringify({ name, description: "Browser Mesh native host", path: host, type: "stdio",
  allowed_origins: ["chrome-extension://" + id + "/"] }, null, 2) + "\n");
' "$NM_JSON" "$NM_HOST" "$HOST_SCRIPT" "$EXT_ID"

# 6. 安装记录: daemon / 卸载脚本从这里读 NM host 名和 label
"$NODE_BIN" -e '
const [out, nmHost, label, node, repo, profile] = process.argv.slice(1);
const fs = require("fs"); let cur = {}; try { cur = JSON.parse(fs.readFileSync(out, "utf8")); } catch {}
const profiles = [...new Set([...(cur.profiles || []), profile])];
fs.writeFileSync(out, JSON.stringify({ nmHost, label, node, repo, profiles }, null, 2) + "\n");
' "$BM_HOME/install.json" "$NM_HOST" "$LABEL" "$NODE_BIN" "$REPO" "$PROFILE_DIR"

# 7. LaunchAgent plist(node 拼 XML 并转义; plist 不认 ~, 全部写绝对路径)
gen_plist() {
  "$NODE_BIN" -e '
  const [out, label, nodeBin, daemon, repo, plistPath, bmHome, logDir] = process.argv.slice(1);
  const e = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const kv = (k, v) => `    <key>${k}</key><string>${e(v)}</string>\n`;
  require("fs").writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${e(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${e(nodeBin)}</string>
    <string>${e(daemon)}</string>
  </array>
  <key>WorkingDirectory</key><string>${e(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${kv("PATH", plistPath)}${kv("LANG", "en_US.UTF-8")}${kv("LC_ALL", "en_US.UTF-8")}${kv("BM_HOME", bmHome)}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${e(logDir)}/daemon.out.log</string>
  <key>StandardErrorPath</key><string>${e(logDir)}/daemon.err.log</string>
</dict>
</plist>
`);
  ' "$1" "$LABEL" "$NODE_BIN" "$REPO/packages/daemon/daemon.mjs" "$REPO" "$PLIST_PATH" "$BM_HOME" "$LOG_DIR"
}

# 8. 生成并加载
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PLIST_SHOWN="$PLIST"
if [ "$NO_LAUNCHD" -eq 1 ]; then
  PLIST_SHOWN="(跳过, --no-launchd)"
elif [ "$DRY_RUN" -eq 1 ]; then
  TMP_PLIST="$(mktemp -t browsermesh).plist"
  gen_plist "$TMP_PLIST"; chmod 644 "$TMP_PLIST"; /usr/bin/plutil -lint "$TMP_PLIST"
  PLIST_SHOWN="$TMP_PLIST (dry-run, 未写入 LaunchAgents、未加载)"
else
  mkdir -p "$HOME/Library/LaunchAgents"
  gen_plist "$PLIST"
  chmod 644 "$PLIST"   # 不是 644 时 launchctl 会报 EIO 5
  /usr/bin/plutil -lint "$PLIST"
  /bin/launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  /bin/launchctl bootstrap "gui/$(id -u)" "$PLIST"
  /bin/launchctl print "gui/$(id -u)/$LABEL" | grep -E '^\s+(state|pid) =' || true
fi

cat <<EOF

=== Browser Mesh 已安装 ===
扩展 ID:     $EXT_ID
NM host:     $NM_HOST → $NM_JSON
host 脚本:   $HOST_SCRIPT
LaunchAgent: $PLIST_SHOWN
数据目录:    $BM_HOME (配置: config.json)

下一步: Chrome 打开 chrome://extensions → 开启「开发者模式」→「加载已解压的扩展程序」→ 选 $REPO/packages/extension
MCP 注册(二选一):
  claude mcp add browser-mesh -- "$NODE_BIN" "$REPO/packages/daemon/mcp-stdio.mjs"
  claude mcp add --transport http browser-mesh http://127.0.0.1:47801/mcp
EOF
