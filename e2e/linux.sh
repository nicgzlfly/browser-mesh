#!/bin/bash
# Linux 宿主测试(本机 Docker / colima 容器里跑): 全量单测 + e2e/linux/host.mjs(安装 → daemon → NM 链路 → 确认门 → 剪贴板 / 截屏 → 卸载)
# 仓库只读挂进容器再拷一份跑, 不改本机文件。不跑 Chrome + 扩展(容器里没有浏览器)
set -euo pipefail
cd "$(dirname "$0")/.."
docker build -q -t browsermesh-linux-test e2e/linux > /dev/null
docker run --rm -v "$PWD:/src:ro" browsermesh-linux-test bash -c '
  set -e
  mkdir ~/bm && tar -C /src --exclude=./.dev-run --exclude=./.dev-profile -cf - . | tar -C ~/bm -xf - && cd ~/bm  # 跳过本机测试现场(里面有 socket, cp 会失败)
  echo "== npm test(Linux)"; npm test 2>&1 | grep -E "^ℹ (tests|pass|fail|cancelled|skipped)|^✖"
  Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 & sleep 1
  echo "== e2e/linux/host.mjs"; DISPLAY=:99 node e2e/linux/host.mjs
'
