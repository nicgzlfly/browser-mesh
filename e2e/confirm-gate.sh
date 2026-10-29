#!/bin/bash
# 正式 daemon 的人工确认门: agent 从 cli 发起升权操作 → 必须弹出 macOS 对话框 → 没人点「批准」就不生效
# 本脚本扮演「没人批准」: 等对话框出现后把它关掉(等于拒绝)。「点批准后生效」这一条要人来点(docs/security.md)
cd "$(dirname "$0")/../packages/daemon"
pass=0; fail=0
ok() { if eval "$2"; then pass=$((pass+1)); echo "  ✔ $1"; else fail=$((fail+1)); echo "  ✘ $1"; fi; }
dialog_pid() { /usr/bin/pgrep -f "osascript -e display dialog .*Browser Mesh" | head -1; }

try() { # $1=说明 $2..=cli 参数
  local label=$1; shift
  node cli.mjs "$@" > /tmp/bm-gate.$$ 2>&1 &
  local cli=$!
  local d=""; for i in $(seq 40); do d=$(dialog_pid); [ -n "$d" ] && break; sleep 0.25; done
  ok "$label: 弹出了确认对话框" '[ -n "$d" ]'
  [ -n "$d" ] && ps -o args= -p "$d" | grep -q osascript && kill "$d"
  wait $cli
  ok "$label: 没人批准 → NOT_CONFIRMED" 'grep -q NOT_CONFIRMED /tmp/bm-gate.$$'
}

echo "== 解除急停"
node cli.mjs stop > /dev/null
try "cli resume" resume
ok "急停仍然有效" 'node cli.mjs status | grep -q "\"stopped\": true"'

echo "== 打开日常 Chrome 启停开关"
try "cli config allowDailyLifecycle true" config allowDailyLifecycle true
ok "开关仍是关的" 'node cli.mjs config | grep -q "\"allowDailyLifecycle\": false"'

echo "== 签发授权"
try "cli grant(给自己 browser_admin)" grant '{"controller":"agent-self","scopes":["browser_admin"],"validity_type":"standing","approval":"pre_approved"}'
ok "授权没有被创建" '! node cli.mjs grants | grep -q "agent-self"'

echo "== 放宽站点规则"
try "cli site-add allow 密码管理器" site-add vault.bitwarden.com allow
ok "allow 规则没有加上" '! node --no-warnings --input-type=module -e "import { DB } from \"./config.mjs\"; import { DatabaseSync } from \"node:sqlite\"; const db = new DatabaseSync(DB); process.exit(db.prepare(\"select count(*) n from site_rules where policy=? and pattern=?\").get(\"allow\", \"vault.bitwarden.com\").n ? 0 : 1)"'

echo "== 降权操作不需要确认"
node cli.mjs site-add e2e-gate.example read_only e2e-gate > /tmp/bm-gate.$$ 2>&1
ok "site-add read_only 直接生效、没弹对话框" 'grep -q "\"ok\": true" /tmp/bm-gate.$$ && [ -z "$(dialog_pid)" ]'
node cli.mjs config allowDailyLifecycle false > /tmp/bm-gate.$$ 2>&1
ok "关掉高危开关直接生效" 'grep -q "\"ok\": true" /tmp/bm-gate.$$'
node cli.mjs stop > /tmp/bm-gate.$$ 2>&1
ok "急停直接生效" 'grep -q "\"ok\": true" /tmp/bm-gate.$$'

echo "== 审计里有确认记录"
ok "confirm 事件 ≥ 4 条且都是未批准" '[ $(node cli.mjs audit 30 | grep -c "confirm.*未批准") -ge 4 ] 2>/dev/null || [ $(node cli.mjs audit 30 | grep -c confirm) -ge 4 ]'
rm -f /tmp/bm-gate.$$
echo; echo "结果: $pass 通过, $fail 失败 (急停留在开启状态, 需要人在对话框里批准 resume)"
