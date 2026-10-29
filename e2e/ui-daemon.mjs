// 真 daemon ↔ UI 助手(macOS): 助手按 pid 文件 + 命令行认出隔离测试 daemon; 没授权时 ui_status 报 trusted=false, 列对话框报 NO_PERMISSION
// 授权之后再跑: trusted=true, 能列出 Chrome 窗口; 非 Chrome 进程被拒
// 用法: e2e/isolated.sh e2e/ui-daemon.mjs
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CTL_SOCK, UI_SOCK, DAEMON_PID_FILE, HOME } from '../packages/daemon/config.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (m.id != null) { w.get(m.id)?.(m); w.delete(m.id); } } });
const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });

let r = await req({ op: 'ui_status' });
expect('助手没在跑 → 说明怎么装', !r.ok && /没在运行/.test(r.error.message), r.error?.message);

// 不在测试里编译: 重编会换签名, 辅助功能授权随之失效(要人重新勾)。源码改过就停下, 让人决定何时重编 + 重新授权
let app;
try { app = execFileSync(path.join(REPO, 'scripts/build-ui-helper.sh'), ['--no-build', path.join(HOME, 'bin')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').at(-1).replace(/\(.*$/, ''); }
catch (e) { console.log(`✘ ${String(e.stderr || e.message).trim()}`); process.exit(1); }
// 经 open(LaunchServices)启动: 辅助功能授权按「负责进程」算, 当 node 的子进程会算到父进程头上
const HPID = path.join(HOME, 'run/ui-helper.pid');
try { fs.unlinkSync(HPID); } catch {}
execFileSync('/usr/bin/open', ['-n', '-g', '-a', app, '--args', '--serve', UI_SOCK, '--daemon-pid-file', DAEMON_PID_FILE, '--daemon-script', path.join(REPO, 'packages/daemon/daemon.mjs'), '--pid-file', HPID]);
for (let i = 0; i < 50 && !(fs.existsSync(UI_SOCK) && fs.existsSync(HPID)); i++) await sleep(100);
const helperPid = Number(fs.readFileSync(HPID, 'utf8'));

r = await req({ op: 'ui_status' });
expect('测试 daemon(相对路径启动)被助手认出, 返回状态', r.ok && typeof r.result.trusted === 'boolean', JSON.stringify(r.result || r.error));
const trusted = r.result?.trusted;
const helperVer = (r.result?.version || '0').split('.').map(Number);
const atLeast = (...v) => { for (let i = 0; i < v.length; i++) { if ((helperVer[i] || 0) !== v[i]) return (helperVer[i] || 0) > v[i]; } return true; };
const chromePid = (await req({ op: 'status' })).result.browsers[0]?.pid;
r = await req({ op: 'ui_status', pid: chromePid });
if (!trusted) expect('没有辅助功能授权 → 列对话框报 NO_PERMISSION', r.error?.code === 'NO_PERMISSION', r.error?.message);
else {
  expect('有授权 → 列出 Chrome 窗口', r.ok && Array.isArray(r.result.windows) && r.result.windows.length > 0, `${r.result?.windows?.length} 个窗口`);
  r = await req({ op: 'ui_status', pid: process.pid });
  expect('不是图形应用的进程 → 拒绝', r.error?.code === 'NOT_ALLOWED', r.error?.message);
  const finder = Number(execFileSync('/usr/bin/pgrep', ['-x', 'Finder'], { encoding: 'utf8' }).trim().split('\n')[0]);
  r = await req({ op: 'ui_status', pid: finder });
  expect('别的图形应用(Finder) → 拒绝, 说明不是 Chrome', r.error?.code === 'NOT_ALLOWED' && /不是 Chrome/.test(r.error.message), r.error?.message);

  console.log('== 授权后: browser_ui 语义化动作');
  // 下载只落测试目录(经 dev-chrome 的浏览器级 pipe), 不碰用户的「下载」文件夹
  {
    const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock')); const DL = path.join(REPO, '.dev-run/m8b-dl'); fs.mkdirSync(DL, { recursive: true });
    await new Promise((res) => { pipe.once('data', res); pipe.write(JSON.stringify({ method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: DL } }) + '\n'); });
    pipe.end();
  }
  const t = (name, args, who = 'e2e-ui') => req({ op: 'tool', name, args, controller: who });
  const txt = (x) => (x.ok ? x.result.text : `[${x.error.code}] ${x.error.message}`);
  const sleep2 = (ms) => new Promise((res) => setTimeout(res, ms));
  // browser_ui 经 daemon 走 pressAndVerify(没关会再按一次, 回复里注明): 标签里记下按了几次
  const n = (r) => (/点了两次/.test(txt(r)) ? '按了 2 次' : '按了 1 次');
  const waitKind = async (kind, present = true) => { for (let i = 0; i < 30; i++) { const l = txt(await t('browser_ui', { action: 'list' })); if (l.includes(`${kind}:`) === present) return l; await sleep2(200); } return txt(await t('browser_ui', { action: 'list' })); };
  r = await t('browser_ui', { action: 'list' }, 'e2e-noui');
  expect('没有 browser_ui 授权 → SCOPE_DENIED(默认关)', r.error?.code === 'SCOPE_DENIED', r.error?.message);
  await req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-ui', scopes: ['read', 'act', 'browser_ui', 'settings'], validity_type: 'standing', approval: 'pre_approved' } });
  // 保存密码气泡: 在没有已存账号的源上提交登录(假账号)
  // 每次用一个没见过的源(随机 *.localhost 子域): 同一个源上点多了「不用了」, Chrome 就不再提示保存; 扩展设的站点规则又优先于用户在气泡里的选择, 不能拿来重置
  const fresh = () => `http://p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.localhost:47899`;
  const tabId = Number(txt(await t('tab_new', { url: `${fresh()}/login.html?ui` })).match(/tab (\d+)/)[1]);
  let snap = txt(await t('snapshot', { tabId }));
  const ref = (re) => snap.split('\n').find((l) => re.test(l) && /ref=/.test(l)).match(/ref=(e\d+)/)[1];
  await t('fill_form', { tabId, fields: [{ ref: ref(/textbox "用户名"/), value: 'ui-test@example.test' }, { ref: ref(/textbox "密码"/), value: 'not-a-real-pw-ui' }] });
  await t('click', { tabId, ref: ref(/button "登录"/) });
  let l = await waitKind('password_save');
  expect('list: 看得到「保存密码」气泡(只有类型和标题)', /password_save: 要保存密码吗/.test(l) && !/not-a-real-pw/.test(l), l.split('\n').join(' | '));
  r = await t('browser_ui', { action: 'password_dismiss' });
  expect(`password_dismiss → 点了「不用了」(${n(r)})`, r.ok && /不用了/.test(txt(r)), txt(r));
  l = await waitKind('password_save', false);
  expect('气泡关掉了', !/password_save:/.test(l), l);
  // 探测「没有气泡」只用无害动作(不用了); 万一气泡还在, 也不会存下任何东西
  r = await t('browser_ui', { action: 'password_dismiss' });
  expect('没有气泡时 → NOT_FOUND, 不乱点', r.error?.code === 'NOT_FOUND', r.error?.message);
  // 网站权限: 「控制您的 MIDI 设备」(按钮 关闭 / 屏蔽 / 允许, 已观察)。每次请求开新 tab + 没见过的源, 天然是「询问」
  // 不用通知: Chrome 按历史(屏蔽 / 忽略过几次)自动改成地址栏安静图标, 不弹气泡(Preferences 里 prompt_disposition 12 → 9 实证)
  // 不用定位: 新样式按钮(在访问期间允许 / 仅此一次 / 一律不允许), 助手下次重编时再支持
  let ptab;
  const state = async () => txt(await t('evaluate', { tabId: ptab, expression: "navigator.permissions.query({ name: 'midi', sysex: true }).then((p) => p.state)" })).replace(/"/g, '');
  const ask = async () => {
    if (ptab) await t('tab_close', { tabId: ptab });
    ptab = Number(txt(await t('tab_new', { url: `${fresh()}/login.html?perm` })).match(/tab (\d+)/)[1]);
    await sleep2(800);
    await t('evaluate', { tabId: ptab, expression: 'navigator.requestMIDIAccess({ sysex: true }).catch(() => {}), 1' });
    return waitKind('permission');
  };
  l = await ask();
  expect('list: 看得到网站权限请求', /permission: .*MIDI/.test(l), l.split('\n').join(' | '));
  r = await t('browser_ui', { action: 'permission_block' });
  expect(`permission_block → 点了「屏蔽」(${n(r)})`, r.ok && /屏蔽/.test(txt(r)), txt(r));
  expect('页面看到的结果是 denied(真的屏蔽了, 不只是关掉)', (await state()) === 'denied', await state());
  r = await t('browser_ui', { action: 'permission_block' });
  expect('没有权限请求时 → NOT_FOUND, 不乱点', r.error?.code === 'NOT_FOUND' && /没有 permission 类/.test(r.error.message), r.error?.message);
  l = await ask();
  expect('换一个源再请求 → 又弹出来', /permission: .*MIDI/.test(l), l.split('\n').join(' | '));
  r = await t('browser_ui', { action: 'permission_allow' });
  expect(`permission_allow 过了人工确认门再点「允许」(${n(r)})`, r.ok && /允许/.test(txt(r)), txt(r));
  expect('页面看到的结果是 granted', (await state()) === 'granted', await state());
  {
    // 测试 daemon 的确认门是自动批准的, 这里核对确实走了门: 审计里有「允许网站权限」的确认, 正文带权限框标题, 排在点击之前
    const a = (await req({ op: 'audit', limit: 20 })).result;
    const ci = a.findIndex((x) => x.tool === 'confirm' && /允许网站权限: 已批准/.test(x.result) && /MIDI/.test(x.args));
    const ui = a.findIndex((x) => x.tool === 'browser_ui' && /permission_allow/.test(x.args));
    expect('允许之前先过了人工确认门(审计里有确认记录, 先于点击)', ci >= 0 && ui >= 0 && a[ci].id < a[ui].id, `confirm#${ci} ui#${ui}`);
  }
  await t('tab_close', { tabId: ptab });
  // 定位权限是新样式按钮(在访问期间允许 / 仅此一次 / 一律不允许): 助手 0.2.0 起支持, 老版本(授权时的那份)跳过
  if (!atLeast(0, 2, 0)) console.log(`  · 助手 ${helperVer.join('.')} < 0.2.0, 跳过定位权限用例(重编 + 重新授权后再跑)`);
  else {
    const geo = async () => txt(await t('evaluate', { tabId: ptab, expression: "navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state)" })).replace(/"/g, '');
    // 以 Chrome 记下的站点设置为准: 页面的 permissions.query 还受 macOS「定位服务」管, 测试 Chrome 没开时允许了也读到 denied(实测)
    let geoOrigin;
    const site = async () => txt(await t('settings_get', { key: 'content.location', url: `${geoOrigin}/` })).replace(/^.*= /, '').replace(/"/g, '');
    const askGeo = async () => {
      if (ptab) await t('tab_close', { tabId: ptab });
      geoOrigin = fresh();
      ptab = Number(txt(await t('tab_new', { url: `${geoOrigin}/login.html?geo` })).match(/tab (\d+)/)[1]);
      await sleep2(800);
      await t('evaluate', { tabId: ptab, expression: 'navigator.geolocation.getCurrentPosition(() => {}, () => {}), 1' });
      return waitKind('permission');
    };
    l = await askGeo();
    expect('定位: list 看得到', /permission: .*获取您的位置/.test(l), l.split('\n').join(' | '));
    r = await t('browser_ui', { action: 'permission_block' });
    expect(`定位: permission_block → 点了「一律不允许」(${n(r)})`, r.ok && /一律不允许/.test(txt(r)), txt(r));
    expect('定位: Chrome 记下的是 block', (await site()) === 'block', `站点设置 ${await site()} · 页面 ${await geo()}`);
    l = await askGeo();
    r = await t('browser_ui', { action: 'permission_allow' });
    expect(`定位: permission_allow 过了确认门 → 点了「在访问期间允许」(${n(r)})`, r.ok && /在访问期间允许/.test(txt(r)), txt(r));
    expect('定位: Chrome 记下的是 allow', (await site()) === 'allow', `站点设置 ${await site()} · 页面 ${await geo()}(页面还受 macOS 定位服务管)`);
    await t('tab_close', { tabId: ptab });
  }
  // 打印对话框的「取消」在 Chrome 内置网页里, 按钮文字所在的属性还没观察到, 本轮不提供(见 docs/install.md)
  const aud = (await req({ op: 'audit', limit: 60 })).result.filter((x) => x.tool === 'browser_ui');
  expect('每个动作都进审计, 没有密码', aud.length >= 5 && aud.every((x) => !/not-a-real-pw/.test(`${x.args} ${x.result}`)));
  await t('tab_close', { tabId });
  for (const g of (await req({ op: 'grants' })).result.grants.filter((x) => x.controller_agent === 'e2e-ui')) await req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理', by: 'e2e' });
}
process.kill(helperPid); c.end();
console.log(`\n结果: ${pass} 通过, ${failN} 失败${trusted ? '' : '(未授权: 授权后的用例没跑)'}`);
process.exit(failN ? 1 : 0);
