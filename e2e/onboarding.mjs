// 扩展安装引导 e2e(macOS): 自带一个空 profile 的 Chrome + 自己的数据目录和测试 daemon, 不碰正式 daemon、日常 Chrome 和 .dev-profile
// 没装 → 自动打开引导页(missing) → 装上但 daemon 没起(waiting) → 起 daemon → 页面切成「已连接」并显示下一步
// → 连上过以后 daemon 掉线不再自动打开 → 重开 Chrome(已安装、daemon 在)不弹
// 用法: node e2e/onboarding.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncExtension, extensionId } from '../packages/daemon/extsync.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = path.join(REPO, '.dev-run/onboard-home'), P = path.join(REPO, '.dev-run/onboard-profile');
const CHROME = process.env.BM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const expect = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? '✔' : '✘'} ${label}${!ok && detail ? ` · ${detail}` : ''}`); };
for (const d of [H, P]) fs.rmSync(d, { recursive: true, force: true }); // 只删本测试自己的两个目录
fs.mkdirSync(path.join(H, 'logs'), { recursive: true });
syncExtension();
const EXT = extensionId();
const PAGE = `chrome-extension://${EXT}/onboarding.html`;

// —— Chrome(pipe, 和 dev-chrome.mjs 一样装会话级扩展) ——
let chrome, w, id = 0; const wait = new Map();
async function startChrome() {
  chrome = spawn(CHROME, [`--user-data-dir=${P}`, '--no-first-run', '--no-default-browser-check', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--disable-backgrounding-occluded-windows', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  w = chrome.stdio[3]; let buf = '';
  chrome.stdio[4].on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } } });
  const r = await cdp('Extensions.loadUnpacked', { path: path.join(REPO, 'packages/extension') });
  if (r.error) throw new Error(`装扩展失败: ${r.error.message}`);
}
const cdp = (method, params = {}, sessionId) => new Promise((res) => { const i = ++id; wait.set(i, res); w.write(JSON.stringify({ id: i, method, params, sessionId }) + '\0'); });
async function stopChrome() { const t = setTimeout(() => chrome.kill(), 5000); const gone = new Promise((r) => chrome.once('exit', r)); await cdp('Browser.close'); await gone; clearTimeout(t); }
const pages = async () => (await cdp('Target.getTargets')).result.targetInfos.filter((t) => t.type === 'page' && t.url.startsWith(PAGE));
async function waitPage(ms) { for (let t = 0; t < ms; t += 250) { const p = await pages(); if (p.length) return p[0]; await sleep(250); } return null; }
async function ev(sessionId, expression) { return (await cdp('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.result?.value; }
async function waitState(sessionId, want, ms) { let v; for (let t = 0; t < ms; t += 250) { v = await ev(sessionId, 'document.body.dataset.state'); if (v === want) break; await sleep(250); } return v; }

// —— 测试 daemon(自己的 BM_HOME 和端口, 确认门自动批准) ——
let daemon;
async function startDaemon() {
  daemon = spawn(process.execPath, [path.join(REPO, 'packages/daemon/daemon.mjs')], {
    env: { ...process.env, BM_HOME: H, BM_LOGS: path.join(H, 'logs'), BM_MCP_PORT: '47831', BM_PEER_PORT: '47830', BM_TEST_AUTOCONFIRM: '1' },
    stdio: ['ignore', fs.openSync(path.join(H, 'daemon.log'), 'a'), fs.openSync(path.join(H, 'daemon.log'), 'a')] });
  await sleep(1500);
}
async function stopDaemon() { if (!daemon || daemon.exitCode != null) return; const gone = new Promise((r) => daemon.once('exit', r)); daemon.kill(); await gone; }

try {
  console.log('== 1. 没装: 自动打开引导页');
  await startChrome();
  let pg = await waitPage(10000);
  expect('NM host 没注册 → 自动打开 onboarding.html', !!pg);
  const { result: { sessionId: s1 } } = await cdp('Target.attachToTarget', { targetId: pg.targetId, flatten: true });
  expect('状态是 missing(没装)', (await waitState(s1, 'missing', 5000)) === 'missing');
  const cmd = await ev(s1, "document.getElementById('cmd').textContent");
  expect('给出 macOS 安装命令(git clone / npm ci / install.sh)', cmd.includes('git clone https://github.com/nicgzlfly/browser-mesh.git') && /npm ci/.test(cmd) && /scripts\/install\.sh --chrome/.test(cmd), cmd);
  expect('有检查清单(Node 版本、Chrome)', /node -v/.test(await ev(s1, "document.getElementById('checks').textContent")));
  expect('「下一步」还没显示', await ev(s1, "document.getElementById('done').hidden"));
  await sleep(3000);
  expect('同一会话里不重复打开', (await pages()).length === 1);

  console.log('== 2. 装上但 daemon 没起');
  execFileSync('/bin/bash', [path.join(REPO, 'scripts/install.sh'), '--profile-dir', P, '--no-launchd'], { env: { ...process.env, BM_HOME: H, BM_LOGS: path.join(H, 'logs') }, stdio: 'ignore' });
  { const v = await waitState(s1, 'waiting', 12000); expect('状态变成 waiting(装了, daemon 没在运行), 并给出启动命令', v === 'waiting' && /launchctl kickstart/.test(await ev(s1, "document.getElementById('statehelp').textContent")), v); }

  console.log('== 3. 起 daemon: 切成已连接');
  await startDaemon();
  { const v = await waitState(s1, 'connected', 10000); expect('状态变成 connected', v === 'connected', v); }
  expect('显示下一步(注册 MCP 的命令), 隐藏安装步骤', !(await ev(s1, "document.getElementById('done').hidden")) && (await ev(s1, "document.getElementById('install').hidden")) && /mcp-stdio\.mjs/.test(await ev(s1, "document.getElementById('mcp').textContent")));
  await cdp('Target.closeTarget', { targetId: pg.targetId });

  console.log('== 4. 连上过之后 daemon 掉线: 不再自动打开');
  { // 清掉「本次会话已打开过」的标记, 只剩「连上过」能挡住, 才测得到它
    const sw = (await cdp('Target.getTargets')).result.targetInfos.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${EXT}/sw.js`);
    const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    const v = (await cdp('Runtime.evaluate', { expression: 'chrome.storage.session.clear().then(() => chrome.storage.local.get("everLinked")).then((x) => !!x.everLinked)', awaitPromise: true, returnByValue: true }, sessionId)).result?.result?.value;
    expect('连上后记下了 everLinked', v === true, String(v));
  }
  await stopDaemon();
  await sleep(14000); // 掉线 10 秒后才算「没在运行」, 再多等一轮检测
  expect('daemon 掉线 14 秒, 没有自动打开引导页', (await pages()).length === 0);

  console.log('== 5. 已安装、daemon 在: 重开 Chrome 不弹');
  await startDaemon();
  await stopChrome();
  await startChrome();
  pg = await waitPage(12000);
  expect('12 秒内没有自动打开引导页', !pg, pg?.url);
} catch (e) {
  fail++; console.log('  ✘ 异常', e.stack || e);
} finally {
  await stopDaemon().catch(() => {});
  if (chrome && chrome.exitCode == null) await stopChrome().catch(() => chrome.kill());
}
console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
