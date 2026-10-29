#!/bin/bash
# 测试实例启停(经 dev-chrome.mjs): chrome.sh start [-- chrome flags] | stop | status | kill9(模拟外部结束)
cd "$(dirname "$0")/.."
RUN=.dev-run
mine() { ps -o args= -p "$1" 2>/dev/null | grep -q "user-data-dir=$PWD/.dev-profile"; }
case "$1" in
  start) shift
    nohup "${NODE:-node}" scripts/dev-chrome.mjs "$@" >$RUN/devchrome.log 2>&1 &
    echo $! > $RUN/launcher.pid; sleep 4; cat $RUN/devchrome.log;;
  stop) L=$(cat $RUN/launcher.pid 2>/dev/null)
    ps -o args= -p "$L" 2>/dev/null | grep -q dev-chrome.mjs && kill "$L"
    P=$(cat $RUN/chrome.pid); for i in $(seq 20); do mine "$P" || break; sleep 0.5; done
    mine "$P" && echo "chrome $P 仍在" || echo "stopped";;
  kill9) P=$(cat $RUN/chrome.pid); mine "$P" && kill -9 "$P" && echo "kill -9 $P" || echo "pid $P 不是测试实例,不动";;
  status) P=$(cat $RUN/chrome.pid 2>/dev/null); mine "$P" && echo "up $P" || echo down;;
esac
