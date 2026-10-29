#!/bin/bash
# Windows 平台生成的 PowerShell 脚本语法校验: 经替身导出全部脚本, 在 PowerShell 容器里只做 Parser::ParseFile(不执行)
# 本机不是 Windows, 这只能证明语法对; 能不能在真机上跑通要 Windows 实测(见 docs/install.md#windows)
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$PWD/.dev-run/ps1"   # colima 只共享家目录, 放在仓库(已忽略)里才挂得进容器
mkdir -p "$OUT"
node e2e/win/dump-ps.mjs "$PWD" "$OUT"
docker run --rm -v "$OUT:/ps:ro" mcr.microsoft.com/powershell:mariner-2.0-arm64 pwsh -NoProfile -Command '
  $bad = 0
  foreach ($f in Get-ChildItem /ps/*.ps1) {
    $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$e)
    if ($e.Count) { $bad++; "  ✘ $($f.Name): " + (($e | ForEach-Object { "L$($_.Extent.StartLineNumber) $($_.Message)" }) -join "; ") } else { "  ✔ $($f.Name)" }
  }
  exit $bad'
