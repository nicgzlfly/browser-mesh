#!/usr/bin/env node
// 安装 UI 助手(操作 Chrome 自身界面)。Windows: dotnet publish 到 BM_HOME\bin\ui-helper, 注册登录任务 BrowserMesh\<label>.ui; macOS 转给 install-ui-helper.sh
// Windows 没有要人去点的授权(也就没有隔离): 同用户的程序本来都能用 UI Automation, 见 docs/install.md#browser-ui-helper
// 用法: node scripts/install-ui-helper.mjs [--exe PATH(用编好的, 不 publish)] [--dry-run] [--uninstall]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const usage = (msg) => { if (msg) console.error(`错误: ${msg}`); console.error('用法: node scripts/install-ui-helper.mjs [--exe PATH] [--dry-run] [--uninstall]'); process.exit(1); };

if (process.platform === 'darwin') {
  const r = spawnSync('/bin/bash', [path.join(REPO, 'scripts/install-ui-helper.sh'), ...argv], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (process.platform !== 'win32') usage(`UI 助手只有 macOS / Windows 版(当前 ${process.platform})`);

let exe = null, dryRun = false, uninstall = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--exe') { if (!argv[i + 1]) usage(); exe = path.resolve(argv[++i]); }
  else if (argv[i] === '--dry-run') dryRun = true;
  else if (argv[i] === '--uninstall') uninstall = true;
  else usage(`不认识的参数 ${argv[i]}`);
}

const { platform: P } = await import('../packages/daemon/platform/index.mjs');
const { HOME: BM_HOME, LOGS, UI_SOCK, DAEMON_PID_FILE } = await import('../packages/daemon/config.mjs');
const LABEL = process.env.BM_LABEL || 'dev.browsermesh.daemon';
const S = P.uiHelper.service;

const stopOld = () => { const left = S.stop?.(LABEL, { bmHome: BM_HOME }) || []; if (left.length) console.log(`[ok] 结束旧 UI 助手进程 ${left.join(', ')}`); };
if (uninstall) {
  stopOld();
  for (const [bin, args] of S.uninstall(LABEL)) { const r = spawnSync(bin, args, { stdio: 'inherit', windowsHide: true }); if (r.status) console.log(`[跳过] ${bin} ${args.join(' ')}`); }
  process.exit(0);
}

if (!exe) {
  const out = path.join(BM_HOME, 'bin', 'ui-helper');
  const r = spawnSync('dotnet', ['publish', path.join(REPO, 'packages/ui-helper/windows/App/App.csproj'), '-c', 'Release', '-o', out, '--nologo'], { stdio: 'inherit', windowsHide: true });
  if (r.error || r.status) usage('dotnet publish 失败(需要 .NET 8 SDK: https://dotnet.microsoft.com/download), 或用 --exe 给编好的 BrowserMeshUIHelper.exe');
  exe = path.join(out, 'BrowserMeshUIHelper.exe');
}
if (!fs.existsSync(exe)) usage(`没有 ${exe}`);
const check = JSON.parse(execFileSync(exe, ['--check'], { encoding: 'utf8', windowsHide: true }));

fs.mkdirSync(LOGS, { recursive: true });
const task = S.render({ label: LABEL, exe, pipe: UI_SOCK, pidFile: DAEMON_PID_FILE, daemon: path.join(REPO, 'packages/daemon/daemon.mjs'), logs: LOGS, bmHome: BM_HOME });
const f = dryRun ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'browsermesh-')), path.basename(S.file(LABEL))) : S.file(LABEL);
fs.mkdirSync(path.dirname(f), { recursive: true });
S.write(f, task);
if (dryRun) { console.log(`dry-run: ${f}(未注册、未启动)`); process.exit(0); }
stopOld();
for (const [bin, args] of S.install(LABEL, f)) execFileSync(bin, args, { stdio: 'inherit', windowsHide: true });
console.log(`
=== UI 助手已安装: BrowserMesh\\${LABEL}.ui (版本 ${check.version}) ===
程序: ${exe}
管道: ${UI_SOCK}
没有要授权的步骤: Windows 上同用户的程序本来都能用 UI Automation(见 docs/install.md#browser-ui-helper)
检查: node packages\\daemon\\cli.mjs ui-status`);
