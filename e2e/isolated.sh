#!/bin/bash
# 在隔离的测试 daemon 上跑 e2e(主要是 authz.mjs): 独立 BM_HOME + 端口 47811(peer 47810) + 自动确认
# 正式 daemon(LaunchAgent)不动, 它的人工确认门照常生效; 测试实例(.dev-profile)跑完后指回正式 daemon
# 用法: e2e/isolated.sh [e2e 脚本...](缺省 e2e/authz.mjs)
set -uo pipefail
cd "$(dirname "$0")/.."
REPO=$PWD
TEST_HOME=$REPO/.dev-run/bm-test-home
SCRIPTS=${*:-e2e/authz.mjs}
NODE=$(command -v node)

restore() {
  [ -n "${TD:-}" ] && ps -o args= -p "$TD" 2>/dev/null | grep -q "packages/daemon/daemon.mjs" && kill "$TD"
  env -u BM_HOME -u BM_LOGS scripts/install.sh --profile-dir "$REPO/.dev-profile" --no-launchd > /dev/null
  scripts/dev-chrome.sh stop > /dev/null; scripts/dev-chrome.sh start > /dev/null
  echo "[isolated] 已恢复: 测试实例重新连回正式 daemon"
}
trap restore EXIT

mkdir -p "$TEST_HOME/logs"
BM_HOME=$TEST_HOME BM_LOGS=$TEST_HOME/logs scripts/install.sh --profile-dir "$REPO/.dev-profile" --no-launchd > /dev/null
BM_HOME=$TEST_HOME BM_LOGS=$TEST_HOME/logs BM_MCP_PORT=47811 BM_PEER_PORT=47810 BM_TEST_AUTOCONFIRM=1 BM_TEST_PASTEBOARD=dev.browsermesh.e2e nohup "$NODE" packages/daemon/daemon.mjs > "$TEST_HOME/daemon.log" 2>&1 &
TD=$!
sleep 1.5
grep -m1 "测试模式" "$TEST_HOME/daemon.log" || { echo "测试 daemon 没进入测试模式, 中止"; exit 1; }
scripts/dev-chrome.sh stop > /dev/null; scripts/dev-chrome.sh start > /dev/null
for i in $(seq 30); do grep -q "browser hello" "$TEST_HOME/daemon.log" && break; sleep 0.5; done
grep -m1 "browser hello" "$TEST_HOME/daemon.log" || { echo "测试实例没连上测试 daemon, 中止"; exit 1; }
for S in $SCRIPTS; do
  echo "[isolated] ▶ $S"
  case "$S" in *.sh) BM_HOME=$TEST_HOME BM_MCP_PORT=47811 bash "$S" ;; *) BM_HOME=$TEST_HOME BM_MCP_PORT=47811 "$NODE" "$S" ;; esac
done
