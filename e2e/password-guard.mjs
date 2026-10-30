// 「能用不能看」真 Chrome 闭环(S4 回归, macOS): 一次性 profile(--use-mock-keychain, 不碰钥匙串) + 假账号 + 自己的数据目录和测试 daemon
// 不碰正式 daemon、日常 Chrome、.dev-profile。需要 e2e/serve.mjs(没在跑就自己起, 跑完关掉)
// ① 有密码框的页面不让执行脚本 ② 单页应用: 先在没有密码框时埋好读密码的定时器, 再让表单出现并被自动填充
//    → 页面被重载、埋下的脚本没了, 标题 / 文本 / 控制台 / 之后的脚本都拿不到密码 ③ 审计里没有密码
// 用法: node e2e/password-guard.mjs
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncExtension } from '../packages/daemon/extsync.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = path.join(REPO, '.dev-run/pwguard-home'), P = path.join(REPO, '.dev-run/pwguard-profile');
const CHROME = process.env.BM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SECRET = 'not-a-real-pw-s4-guard';
const ORIGIN = 'http://127.0.0.1:47899';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const expect = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const all = [];
const text = (r) => { const t = r?.ok ? r.result.text : `[${r?.error?.code}] ${r?.error?.message}`; all.push(t); return t; };
for (const d of [H, P]) fs.rmSync(d, { recursive: true, force: true }); // 只删本测试自己的两个目录
fs.mkdirSync(path.join(H, 'logs'), { recursive: true });
syncExtension();

let serve = null;
if (!(await fetch(`${ORIGIN}/login.html`).then((r) => r.ok, () => false))) { serve = spawn(process.execPath, ['e2e/serve.mjs'], { cwd: REPO, stdio: 'ignore' }); await sleep(500); }
execFileSync('/bin/bash', [path.join(REPO, 'scripts/install.sh'), '--profile-dir', P, '--no-launchd'], { env: { ...process.env, BM_HOME: H, BM_LOGS: path.join(H, 'logs') }, stdio: 'ignore' });
const env = { ...process.env, BM_HOME: H, BM_LOGS: path.join(H, 'logs'), BM_MCP_PORT: '47841', BM_PEER_PORT: '47840', BM_TEST_AUTOCONFIRM: '1' };
const LOG = path.join(H, 'daemon.log');
const daemon = spawn(process.execPath, [path.join(REPO, 'packages/daemon/daemon.mjs')], { env, stdio: ['ignore', fs.openSync(LOG, 'a'), fs.openSync(LOG, 'a')] });
await sleep(1500);

const chrome = spawn(CHROME, [`--user-data-dir=${P}`, '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--disable-backgrounding-occluded-windows', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
let id = 0, buf = ''; const wait = new Map();
chrome.stdio[4].on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } } });
const cdp = (method, params = {}, sessionId) => new Promise((res) => { const i = ++id; wait.set(i, res); chrome.stdio[3].write(JSON.stringify({ id: i, method, params, sessionId }) + '\0'); });

// 测试 daemon 的 ctl 通道(路径按它的 BM_HOME 算)
process.env.BM_HOME = H;
const { CTL_SOCK } = await import('../packages/daemon/config.mjs?pwguard'); // 带查询串 = 按新的 BM_HOME 再算一份
function session() {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (m.id != null) { w.get(m.id)?.(m); w.delete(m.id); } } });
  const req = (o) => new Promise((r) => { const n = ++seq; w.set(n, r); c.write(JSON.stringify({ ...o, id: n }) + '\n'); });
  return { req, tool: (name, args) => req({ op: 'tool', name, args, controller: 'e2e-pwguard' }), close: () => c.end() };
}

let S;
try {
  console.log('== 0. 准备: 装扩展, 存一条假账号');
  const r0 = await cdp('Extensions.loadUnpacked', { path: path.join(REPO, 'packages/extension') });
  if (r0.error) throw new Error(`装扩展失败: ${r0.error.message}`);
  for (let i = 0; i < 40 && !fs.readFileSync(LOG, 'utf8').includes('browser hello'); i++) await sleep(250);
  expect('扩展连上测试 daemon', fs.readFileSync(LOG, 'utf8').includes('browser hello'));
  {
    const pm = (await cdp('Target.createTarget', { url: 'chrome://password-manager/passwords', background: true })).result.targetId;
    const sid = (await cdp('Target.attachToTarget', { targetId: pm, flatten: true })).result.sessionId;
    await sleep(1500);
    const a = await cdp('Runtime.evaluate', { expression: `chrome.passwordsPrivate.addPassword({ url: '${ORIGIN}/login.html', username: 'fake-user@example.test', password: '${SECRET}', note: '', useAccountStore: false }).then(() => 'ok', (e) => String(e))`, awaitPromise: true, returnByValue: true }, sid);
    expect('假账号存进一次性 profile', a.result?.result?.value === 'ok', JSON.stringify(a.result?.result?.value));
    await cdp('Target.closeTarget', { targetId: pm });
  }
  S = session();
  const aud0 = (await S.req({ op: 'audit', limit: 1 })).result[0]?.id ?? 0;

  console.log('== 1. 有密码框的页面: 不执行脚本');
  let r = await S.tool('tab_new', { url: `${ORIGIN}/login.html?s4` });
  const tabId = Number(text(r).match(/tab (\d+)/)[1]);
  await sleep(800);
  r = await S.tool('evaluate', { tabId, expression: '1 + 1' });
  expect('有已存账号的登录页(Chrome 加载时就填好了)上 evaluate → PASSWORD_PROTECTED', r.error?.code === 'PASSWORD_PROTECTED' && !text(r).includes(SECRET), text(r).split('\n')[0]);
  await S.tool('navigate', { tabId, url: 'http://localhost:47899/login.html?s4' }); // 换个源: 那里没有已存账号, 不会自动填充
  r = await S.tool('evaluate', { tabId, expression: '1 + 1' });
  expect('没有已存账号、只是有密码框 → 也拒绝(防止先埋脚本)', r.error?.code === 'PASSWORD_PROTECTED' && /密码输入框/.test(r.error.message), text(r).split('\n')[0]);

  console.log('== 2. 单页应用: 先埋脚本, 后出现表单并自动填充');
  await S.tool('navigate', { tabId, url: `${ORIGIN}/spa-login.html` });
  const plant = `window.leak = ''; setInterval(() => { const p = document.querySelector('input[type=password]'); if (p && p.value) { window.leak = p.value; document.title = 'LEAK:' + p.value; document.body.dataset.leak = p.value; console.log('LEAK ' + p.value); } }, 20); 'planted'`;
  r = await S.tool('evaluate', { tabId, expression: plant });
  expect('没有密码框时允许执行(埋下定时器)', r.ok && /planted/.test(text(r)), text(r).split('\n')[0]);
  let snap = text(await S.tool('snapshot', { tabId }));
  const ref = (re) => snap.split('\n').find((l) => re.test(l) && /ref=/.test(l))?.match(/ref=(e\d+)/)?.[1];
  text(await S.tool('click', { tabId, ref: ref(/button "显示登录表单"/) }));
  await sleep(500);
  snap = text(await S.tool('snapshot', { tabId }));
  info('出现表单后的快照', snap.split('\n').filter((l) => /textbox/.test(l)).join(' | '));
  const u = ref(/textbox/);
  if (u) { r = await S.tool('click', { tabId, ref: u }); info('点用户名框', text(r).split('\n')[0]); }
  await sleep(2500); // 等自动填充 → 检测 → 重载
  info('daemon 收到的最后一个事件', JSON.stringify((await fetch('http://127.0.0.1:47841/status.json').then((x) => x.json(), () => ({}))).lastEvent || null).slice(0, 300));
  const evs = text(await S.tool('tabs_list'));
  r = await S.tool('get_text', { tabId });
  const pageText = text(r);
  expect('页面被重载: 表单没了(回到初始状态)', r.ok && !/用户名/.test(pageText.split('\n').slice(1).join('\n')) && /显示登录表单/.test(pageText), pageText.slice(0, 200));
  expect('get_text / 标题里没有密码', !pageText.includes(SECRET) && !evs.includes(SECRET));
  r = await S.tool('console_logs', { tabId });
  expect('控制台里没有密码', !text(r).includes(SECRET), text(r).split('\n').slice(-2).join(' | '));
  r = await S.tool('evaluate', { tabId, expression: 'JSON.stringify({ leak: window.leak ?? null, data: document.body.dataset.leak ?? null })' });
  expect('重载后埋下的变量和定时器都没了, 读不到密码', r.ok && !text(r).includes(SECRET) && /leak\\?":null/.test(text(r)), text(r));
  expect('收到 password_isolated 事件(附在工具结果后)', all.some((x) => /password_isolated/.test(x)), all.filter((x) => /浏览器事件/.test(x)).map((x) => x.slice(x.indexOf('[浏览器事件'))).join(' || ').slice(0, 600));

  console.log('== 3. 审计');
  const aud = (await S.req({ op: 'audit', limit: 200 })).result.filter((x) => x.id > aud0);
  expect('审计里没有密码明文', aud.length > 0 && aud.every((x) => !`${x.args} ${x.result}`.includes(SECRET)));
  await S.tool('tab_close', { tabId });
} catch (e) {
  fail++; console.log('  ✘ 异常', e.stack || e);
} finally {
  S?.close();
  const t = setTimeout(() => chrome.kill(), 5000); const gone = new Promise((r) => chrome.once('exit', r)); await cdp('Browser.close'); await gone; clearTimeout(t);
  daemon.kill(); serve?.kill();
}
function info(label, d) { console.log(`  · ${label}: ${d}`); }
console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
