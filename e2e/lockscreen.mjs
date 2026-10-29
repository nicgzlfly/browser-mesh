// macOS 锁屏下 agent 还能做什么: ①网页操作(成功率 / 点击耗时 / 有没有 INPUT_NOT_DELIVERED) ②browser_ui ③整屏截图 + 确认门
// 每一段前后都查一次锁屏状态, 结果标明是不是在锁屏下得到的。下载只落 .dev-run/lock-dl
// 用法: e2e/isolated.sh e2e/lockscreen.mjs                     (测试实例带 --disable-backgrounding-occluded-windows, 同专用 profile)
//       BM_DEV_DAILY_LIKE=1 e2e/isolated.sh e2e/lockscreen.mjs  (不带, 模拟日常 Chrome)
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CTL_SOCK, UI_SOCK, DAEMON_PID_FILE, HOME } from '../packages/daemon/config.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(REPO, '.dev-run/lockscreen'); fs.mkdirSync(OUT, { recursive: true });
const VARIANT = process.env.BM_DEV_DAILY_LIKE === '1' ? 'daily-like' : 'dedicated-like';
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const info = (label, detail = '') => console.log(`  ℹ ${label}${detail ? ` · ${detail}` : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const locked = () => /"CGSSessionScreenIsLocked"=Yes/.test(execFileSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], { encoding: 'utf8' }));
const stamp = (what) => console.log(`  · ${what}: ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 屏幕${locked() ? '锁着' : '**没锁**'}`);

console.log(`== 锁屏实测(${VARIANT})`);
stamp('开始');
{
  const cp = fs.readFileSync(path.join(REPO, '.dev-run/chrome.pid'), 'utf8').trim();
  const args = execFileSync('/bin/ps', ['-o', 'args=', '-p', cp], { encoding: 'utf8' });
  info(`测试 Chrome ${cp} 带 --disable-backgrounding-occluded-windows: ${/disable-backgrounding-occluded-windows/.test(args) ? '是' : '否'}`);
}
const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (m.id != null) { w.get(m.id)?.(m); w.delete(m.id); } } });
const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
const t = async (name, args) => { const t0 = Date.now(); const r = await req({ op: 'tool', name, args, controller: 'e2e-lock' }); return Object.assign(r, { ms: Date.now() - t0 }); };
const txt = (x) => (x.ok ? x.result.text : `[${x.error.code}] ${x.error.message}`);
const ev = async (tabId, expression) => { const r = await t('evaluate', { tabId, expression }); return r.ok ? JSON.parse(r.result.text) : r; };

// 测试页服务(记下自己的子进程, 只停它)
const serve = spawn(process.execPath, [path.join(REPO, 'e2e/serve.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
let sOut = ''; serve.stdout.on('data', (d) => { sOut += d; }); serve.stderr.on('data', (d) => { sOut += d; });
for (let i = 0; i < 30 && !/serve 127/.test(sOut); i++) await sleep(100);
if (!/serve 127/.test(sOut)) { console.log(`✘ 测试页服务没起来: ${sOut.trim()}`); process.exit(1); }
process.on('exit', () => serve.kill());
// 下载只落测试目录
{
  const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock')); const DL = path.join(REPO, '.dev-run/lock-dl'); fs.mkdirSync(DL, { recursive: true });
  await new Promise((res) => { pipe.once('data', res); pipe.write(JSON.stringify({ method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: DL } }) + '\n'); });
  pipe.end();
}
await req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-lock', scopes: ['read', 'act', 'browser_ui', 'system'], validity_type: 'standing', approval: 'pre_approved' } });

console.log('== ① 网页操作');
let r = await t('tab_new', { url: 'http://localhost:47899/m8.html' });
expect(`tab_new(${r.ms}ms)`, r.ok, txt(r).split('\n')[0]);
const tabId = Number(txt(r).match(/tab (\d+)/)?.[1]);
r = await t('navigate', { tabId, url: 'http://localhost:47899/m8.html?lock' });
expect(`navigate(${r.ms}ms)`, r.ok, txt(r).split('\n')[0]);
r = await t('snapshot', { tabId });
expect(`snapshot(${r.ms}ms)`, r.ok && /button "什么都不做"/.test(txt(r)));
const snap = txt(r);
const ref = (re) => snap.split('\n').find((l) => re.test(l) && /ref=/.test(l))?.match(/ref=(e\d+)/)?.[1];
r = await t('find', { tabId, text: '下载二进制' });
expect(`find(${r.ms}ms)`, r.ok && /下载二进制/.test(txt(r)), txt(r).split('\n')[0]);
r = await t('get_text', { tabId });
expect(`get_text(${r.ms}ms)`, r.ok && /M8 上传/.test(txt(r)));
r = await t('screenshot', { tabId });
const shotBytes = r.ok ? Buffer.from(r.result.image.data, 'base64') : null;
if (shotBytes) fs.writeFileSync(path.join(OUT, `page-${VARIANT}.png`), shotBytes);
expect(`网页截图(${r.ms}ms)`, !!shotBytes && shotBytes.length > 2000, shotBytes ? `${shotBytes.length} 字节 → .dev-run/lockscreen/page-${VARIANT}.png` : txt(r));

// 点击 10 次: 页面真的收到(而且是 trusted)才算成功
const before = await ev(tabId, 'window.clicks');
const times = []; let delivered = 0, notDelivered = 0, other = [];
for (let i = 0; i < 10; i++) {
  r = await t('click', { tabId, ref: ref(/button "什么都不做"/) });
  times.push(r.ms);
  if (r.ok) delivered++; else if (r.error.code === 'INPUT_NOT_DELIVERED') notDelivered++; else other.push(r.error.code);
}
const after = await ev(tabId, 'window.clicks');
const last = await ev(tabId, 'window.lastClick');
times.sort((a, b) => a - b);
expect(`点击 10 次: 工具报成功 ${delivered} 次, 页面收到 ${after - before} 次`, delivered === 10 && after - before === 10 && /^trusted nothing$/.test(last),
  `INPUT_NOT_DELIVERED ${notDelivered} 次${other.length ? `, 其它错误 ${other.join(',')}` : ''}; 耗时 中位 ${times[5]}ms / 最慢 ${times[9]}ms; 最后一次 ${last}`);
expect('工具报成功的次数 = 页面收到的次数(没有谎报)', delivered === after - before, `${delivered} vs ${after - before}`);

r = await t('upload_file', { tabId, ref: ref(/button "单个"/), files: [{ name: 'lock.txt', content_base64: Buffer.from('lock screen upload').toString('base64'), mime: 'text/plain' }] });
await sleep(300);
const got = await ev(tabId, 'JSON.stringify(window.got.f1 || null)');
expect(`upload_file(${r.ms}ms)`, r.ok && /lock screen upload/.test(got), r.ok ? got : txt(r));

r = await t('click', { tabId, ref: ref(/link "下载二进制"/) });
let dl;
for (let i = 0; i < 30; i++) { dl = await t('download_get', { tabId, as_base64: true }); if (dl.ok) break; await sleep(200); }
expect(`下载(点链接 → download_get, ${r.ms}ms)`, r.ok && dl.ok && /256/.test(txt(dl)), txt(dl).split('\n')[0]);

r = await t('navigate', { tabId, url: 'http://localhost:47899/login.html?lock' });
const snap2 = txt(await t('snapshot', { tabId }));
const uref = snap2.split('\n').find((l) => /textbox "用户名"/.test(l))?.match(/ref=(e\d+)/)?.[1];
r = await t('type', { tabId, ref: uref, text: 'lock-test' });
const val = await ev(tabId, "document.querySelector('#u').value");
expect(`type(${r.ms}ms)`, r.ok && val === 'lock-test', r.ok ? val : txt(r));

r = await t('batch', { actions: [{ tool: 'get_text', args: { tabId } }, { tool: 'evaluate', args: { tabId, expression: '1 + 1' } }] });
expect(`batch(${r.ms}ms)`, r.ok && /2/.test(txt(r)), txt(r).split('\n').slice(-1)[0]);
stamp('网页操作结束');

console.log('== ② browser_ui(锁屏时浏览器界面不可见)');
// 用已授权的那份助手(不编译), 经 open 启动(辅助功能授权按负责进程算)
const APP = path.join(HOME, 'bin/BrowserMeshUIHelper.app');
const HPID = path.join(HOME, 'run/ui-helper.pid');
try { fs.unlinkSync(HPID); } catch {}
execFileSync('/usr/bin/open', ['-n', '-g', '-a', APP, '--args', '--serve', UI_SOCK, '--daemon-pid-file', DAEMON_PID_FILE, '--daemon-script', path.join(REPO, 'packages/daemon/daemon.mjs'), '--pid-file', HPID]);
for (let i = 0; i < 50 && !(fs.existsSync(UI_SOCK) && fs.existsSync(HPID)); i++) await sleep(100);
const helperPid = Number(fs.readFileSync(HPID, 'utf8'));
process.on('exit', () => { try { process.kill(helperPid); } catch {} });
info('UI 助手', JSON.stringify((await req({ op: 'ui_status' })).result));
r = await t('browser_ui', { action: 'list' });
info(`list(${r.ms}ms)`, txt(r).split('\n').join(' | '));
expect('list → SCREEN_LOCKED, 说明锁屏(不把应用菜单当成弹窗报出来)', locked() ? r.error?.code === 'SCREEN_LOCKED' : r.ok, txt(r).split('\n').join(' | '));
r = await t('browser_ui', { action: 'password_dismiss' });
expect('按按钮 → 失败, 不谎报成功', !r.ok && (!locked() || r.error.code === 'SCREEN_LOCKED'), txt(r));
stamp('browser_ui 结束');

console.log('== ③ 整屏截图 / 确认门');
r = await t('system_screenshot', {});
if (r.ok) { const p = path.join(OUT, `screen-${VARIANT}.png`); fs.writeFileSync(p, Buffer.from(r.result.image.data, 'base64')); info(`整屏截图(${r.ms}ms)`, `${fs.statSync(p).size} 字节 → .dev-run/lockscreen/screen-${VARIANT}.png`); }
// 锁屏时 screencapture 拿到的是全黑图(实测): 应该报 SCREEN_LOCKED, 不把黑图当画面交出去
expect(`整屏截图 → ${locked() ? 'SCREEN_LOCKED(不交出黑图)' : '成功'}(${r.ms}ms)`, locked() ? r.error?.code === 'SCREEN_LOCKED' : r.ok, txt(r));
// 确认门: 测试 daemon 是自动批准的, 这里直接调平台层弹一个真的, 8 秒没人点按拒绝处理
const { platform } = await import('../packages/daemon/platform/index.mjs');
const t0 = Date.now();
const cf = await platform.confirm('Browser Mesh 锁屏测试', '锁屏实测: 这个对话框没人点, 8 秒后自动按拒绝处理', 8);
expect(`确认门: 锁屏时没人能批准 → 拒绝(${Date.now() - t0}ms)`, cf.ok === false, JSON.stringify(cf));
stamp('结束');

await t('tab_close', { tabId });
for (const g of (await req({ op: 'grants' })).result.grants.filter((x) => x.controller_agent === 'e2e-lock')) await req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理', by: 'e2e' });
c.end();
console.log(`\n结果(${VARIANT}): ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
