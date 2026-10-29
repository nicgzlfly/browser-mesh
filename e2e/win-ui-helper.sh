#!/bin/bash
# Windows UI 助手: 在 Linux 容器(dotnet SDK)里编译 Windows 版(能编不能跑) + 跑纯逻辑单测(假 UIA)
# 仓库只读挂进容器再拷一份编, 不在本机留 bin/obj。真机(UIA / 命名管道)要在 Windows 上跑
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=${UI_WIN_SRC:-$PWD/packages/ui-helper/windows}
docker run --rm -v "$SRC:/src:ro" mcr.microsoft.com/dotnet/sdk:8.0 bash -c '
  set -eo pipefail
  export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
  cp -r /src ~/w && cd ~/w
  echo "== 编译 Windows 版(net8.0-windows, UI Automation)"
  dotnet build App/App.csproj -c Release -warnaserror 2>&1 | grep -E "error|warn|Build succeeded|->" | sed "s#$HOME/w/##"
  echo "== 纯逻辑单测"
  dotnet run --project Tests/Tests.csproj -c Release
'
