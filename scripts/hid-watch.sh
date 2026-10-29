#!/bin/bash
# 排查急停误触发: 每秒采样整机 HID 空闲时间, 空闲计时被重置(=有 OS 层键鼠输入, 物理或注入)就记一行
# CDP 派发的输入不经过 HID, 不会重置它; 所以急停时刻附近有没有记录, 能区分「外部点击」和「代码/Chrome 自己触发」
LOG="$HOME/Library/Logs/BrowserMesh/hid-watch.log"
prev=0
while true; do
  cur=$(/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ {print int($NF/1000000); exit}')
  if [ "$cur" -lt "$prev" ]; then
    front=$(/usr/bin/lsappinfo info -only pid "$(/usr/bin/lsappinfo front)" 2>/dev/null | /usr/bin/grep -o '[0-9]*')
    echo "$(date '+%F %T') 输入 idle=${cur}ms 前台pid=${front}" >> "$LOG"
  fi
  prev=$cur
  sleep 1
done
