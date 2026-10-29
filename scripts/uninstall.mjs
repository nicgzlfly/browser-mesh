#!/usr/bin/env node
// Browser Mesh 卸载(Linux / Windows; macOS 转给 scripts/uninstall.sh): 停常驻、删服务文件 / NM 注册 / host 包装。每一步不存在就跳过
// 用法: node scripts/uninstall.mjs [--profile-dir DIR] [--purge [--yes]]
//   --purge 连数据目录(BM_HOME: 审计库、授权、配置)一起删; 日志目录不动。删之前先核对: 解析真实路径、拒绝根目录和用户目录等宽目录、
//   目录里必须有安装标识(install.json 或 audit.db), 并显示目标让你输入 yes; 非交互环境要加 --yes
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { purgeRefusal } from '../packages/daemon/purge.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
if (process.platform === 'darwin') process.exit(spawnSync('/bin/bash', [path.join(REPO, 'scripts/uninstall.sh'), ...argv], { stdio: 'inherit' }).status ?? 1);

const { platform: P } = await import('../packages/daemon/platform/index.mjs');
const bad = () => { console.error('用法: node scripts/uninstall.mjs [--profile-dir DIR] [--purge [--yes]]'); process.exit(1); };
let purge = false, yes = false, extra = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--purge') purge = true;
  else if (argv[i] === '--yes') yes = true;
  else if (argv[i] === '--profile-dir' && argv[i + 1]) extra = path.resolve(argv[++i]);
  else bad();
}

const BM_HOME = path.resolve(process.env.BM_HOME || P.dirs.home);
let inst = {}; try { inst = JSON.parse(fs.readFileSync(path.join(BM_HOME, 'install.json'), 'utf8')); } catch {}
const NM_HOST = process.env.BM_NM_HOST || inst.nmHost || 'dev.browsermesh';
const LABEL = process.env.BM_LABEL || inst.label || 'dev.browsermesh.daemon';

// --purge 的目标先核对(在做任何卸载动作之前): 不对就整个中止
let purgeDir = null;
if (purge && fs.existsSync(BM_HOME)) {
  const why = purgeRefusal(BM_HOME, { repo: REPO });
  if (why) { console.error(`错误: ${why}`); process.exit(1); }
  purgeDir = fs.realpathSync(BM_HOME);
  console.log(`将删除数据目录: ${purgeDir}`);
  if (!yes) {
    if (!process.stdin.isTTY) { console.error('错误: 非交互环境删除数据目录要加 --yes'); process.exit(1); }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = await rl.question('输入 yes 确认删除: '); rl.close();
    if (ans !== 'yes') { console.log('已取消(什么都没删)'); process.exit(1); }
  }
}

const svc = P.service.file(LABEL);
if (fs.existsSync(svc)) {
  const left = P.service.stop?.(LABEL, { bmHome: BM_HOME }) || [];
  for (const [bin, args] of P.service.uninstall(LABEL)) { try { execFileSync(bin, args, { stdio: 'inherit', windowsHide: true }); } catch {} }
  fs.rmSync(svc, { force: true }); console.log(`[ok] 停止并删除常驻 ${svc}${left.length ? `(结束残留进程 ${left.join(', ')})` : ''}`);
} else console.log('[跳过] 常驻没装');
// UI 助手的登录任务(Windows, scripts/install-ui-helper.mjs 装的)
const uiSvc = P.uiHelper.service?.file(LABEL);
if (uiSvc && fs.existsSync(uiSvc)) {
  const left = P.uiHelper.service.stop?.(LABEL, { bmHome: BM_HOME }) || [];
  for (const [bin, args] of P.uiHelper.service.uninstall(LABEL)) { try { execFileSync(bin, args, { stdio: 'inherit', windowsHide: true }); } catch {} }
  fs.rmSync(uiSvc, { force: true }); console.log(`[ok] 停止并删除 UI 助手 ${uiSvc}${left.length ? `(结束残留进程 ${left.join(', ')})` : ''}`);
}

for (const p of new Set([...(inst.profiles || []), ...(extra ? [extra] : []), P.dailyUserDataDir])) {
  const f = P.unregisterNm(NM_HOST, { profileDir: p, bmHome: BM_HOME });
  if (f) console.log(`[ok] 删除 NM 注册 ${f}`);
}
const hostBin = P.nmHostBin(path.join(BM_HOME, 'bin'));
if (fs.existsSync(hostBin)) { fs.rmSync(hostBin); console.log('[ok] 删除 host 包装'); } else console.log('[跳过] host 包装不存在');

if (purgeDir) { fs.rmSync(purgeDir, { recursive: true, force: true }); console.log(`[ok] 删除数据目录 ${purgeDir}`); }
else console.log(`[保留] 数据目录(加 --purge 才删): ${BM_HOME}`);
console.log('=== 卸载完成。Chrome 里的扩展请到 chrome://extensions 手动移除 ===');
