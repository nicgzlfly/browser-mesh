#!/usr/bin/env node
// Browser Mesh 安装(Linux / Windows; macOS 转给 scripts/install.sh): 注册 Native Messaging host + 登录会话里常驻的 daemon
// 可重复执行, 第二次跑结果一致
// 用法: node scripts/install.mjs (--chrome | --profile-dir DIR) [--node PATH] [--no-service] [--service-dry-run]
//   --chrome           装进日常 Chrome(Linux: ~/.config/google-chrome; Windows: 注册表, 与 profile 无关)
//   --profile-dir DIR  装进指定的 Chrome user-data-dir(开发 / 测试实例)
// 可选环境变量: BM_HOME(数据目录) BM_LOGS BM_NM_HOST(NM host 名, 缺省 dev.browsermesh) BM_LABEL(服务名, 缺省 dev.browsermesh.daemon)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const usage = (msg) => { if (msg) console.error(`错误: ${msg}`); console.error(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(4, 7).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); };

if (process.platform === 'darwin') {
  const map = { '--no-service': '--no-launchd', '--service-dry-run': '--launchd-dry-run' };
  const r = spawnSync('/bin/bash', [path.join(REPO, 'scripts/install.sh'), ...argv.map((a) => map[a] || a)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const { platform: P } = await import('../packages/daemon/platform/index.mjs');
if (!P) usage(`宿主不支持 ${process.platform}`);

let profileDir = null, node = process.execPath, noService = false, dryRun = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--chrome') profileDir = P.dailyUserDataDir;
  else if (a === '--profile-dir') { if (!argv[i + 1]) usage(); profileDir = path.resolve(argv[++i]); }
  else if (a === '--node') { if (!argv[i + 1]) usage(); node = path.resolve(argv[++i]); }
  else if (a === '--no-service') noService = true;
  else if (a === '--service-dry-run') dryRun = true;
  else usage(`不认识的参数 ${a}`);
}
// 目标 profile 必须显式给: 没有缺省值, 防止开发时手滑写进日常 Chrome
if (!profileDir) usage('需要 --chrome 或 --profile-dir DIR');

const BM_HOME = path.resolve(process.env.BM_HOME || P.dirs.home);
const LOGS = path.resolve(process.env.BM_LOGS || P.dirs.logs);
const NM_HOST = process.env.BM_NM_HOST || 'dev.browsermesh';
const LABEL = process.env.BM_LABEL || 'dev.browsermesh.daemon';

// 1. node: 要绝对路径(Chrome 拉起 host、服务拉起 daemon 时都不继承 PATH), node:sqlite 需要 >= 22.13
const ver = execFileSync(node, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim();
const [maj, min] = ver.split('.').map(Number);
if (!(maj > 22 || (maj === 22 && min >= 13))) usage(`需要 Node.js >= 22.13(当前 ${ver}, ${node})`);
if (!fs.existsSync(path.join(REPO, 'node_modules/@modelcontextprotocol/sdk'))) usage(`先在 ${REPO} 执行 npm install`);

// 2. 目录(数据目录只给本用户)
for (const d of [path.join(BM_HOME, 'bin'), path.join(BM_HOME, 'run'), LOGS]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

// 3. 扩展协议文件(套用 NM host 名) + 扩展 ID
const sync = JSON.parse(execFileSync(node, [path.join(REPO, 'packages/daemon/extsync.mjs'), NM_HOST], { env: { ...process.env, BM_HOME }, encoding: 'utf8' }));

// 4. NM host 包装 + manifest
const hostBin = P.writeNmWrapper(path.join(BM_HOME, 'bin'), { node, stub: path.join(REPO, 'packages/daemon/nm-stub.mjs'), bmHome: BM_HOME });
const manifest = { name: NM_HOST, description: 'Browser Mesh native host', path: hostBin, type: 'stdio', allowed_origins: [`chrome-extension://${sync.extensionId}/`] };
const nmAt = P.registerNm(NM_HOST, manifest, { profileDir, bmHome: BM_HOME });

// 5. 安装记录: daemon / 卸载脚本从这里读 NM host 名和服务名
const INSTALL_JSON = path.join(BM_HOME, 'install.json');
let cur = {}; try { cur = JSON.parse(fs.readFileSync(INSTALL_JSON, 'utf8')); } catch {}
fs.writeFileSync(INSTALL_JSON, JSON.stringify({ nmHost: NM_HOST, label: LABEL, node, repo: REPO, profiles: [...new Set([...(cur.profiles || []), profileDir])] }, null, 2) + '\n');

// 6. 登录会话里常驻(Linux: systemd --user; Windows: 登录任务, 不用服务 —— 服务在 session 0 弹不出确认框)
const unit = P.service.render({ label: LABEL, node, daemon: path.join(REPO, 'packages/daemon/daemon.mjs'), repo: REPO, bmHome: BM_HOME, logs: LOGS });
const writeUnit = P.service.write || ((f, c) => fs.writeFileSync(f, c)); // Windows 任务计划要 UTF-16
let serviceShown;
if (noService) serviceShown = '(跳过, --no-service)';
else if (dryRun) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'browsermesh-')), path.basename(P.service.file(LABEL)));
  writeUnit(f, unit);
  serviceShown = `${f} (dry-run, 未注册、未启动)`;
} else {
  const f = P.service.file(LABEL);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  writeUnit(f, unit);
  const left = P.service.stop?.(LABEL, { bmHome: BM_HOME }) || []; // 覆盖安装: 先停旧 daemon, 否则新任务起不来、旧代码继续跑
  if (left.length) console.log(`[ok] 结束旧 daemon 进程 ${left.join(', ')}`);
  for (const [bin, args] of P.service.install(LABEL, f)) execFileSync(bin, args, { stdio: 'inherit', windowsHide: true });
  serviceShown = f;
}

console.log(`
=== Browser Mesh 已安装(${P.name}) ===
扩展 ID:   ${sync.extensionId}
NM host:   ${NM_HOST} → ${nmAt}
host 包装: ${hostBin}
常驻:      ${P.service.kind} ${serviceShown}
数据目录:  ${BM_HOME} (配置: config.json)
确认框:    ${P.confirmMode().how}${P.confirmMode().agentProof ? '' : ' —— 默认拒绝一切升权, 见 docs/security.md'}

下一步: Chrome 打开 chrome://extensions → 开启「开发者模式」→「加载已解压的扩展程序」→ 选 ${path.join(REPO, 'packages/extension')}
MCP 注册(二选一):
  claude mcp add browser-mesh -- "${node}" "${path.join(REPO, 'packages/daemon/mcp-stdio.mjs')}"
  claude mcp add --transport http browser-mesh http://127.0.0.1:47801/mcp`);
