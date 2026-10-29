// M7 e2e: 多控制方写锁 / 锁定模式 / 事件推送 / batch(spec §7 §9 §15 M7)
// 「用户」= 经 dev-chrome 的 pipe.sock 另开一条 CDP 会话派发的 trusted 输入(和真实输入走同一条命中测试), 同 yield.mjs
// 用法: e2e/isolated.sh e2e/m7.mjs(要先 node e2e/serve.mjs)
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { CTL_SOCK } from '../packages/daemon/config.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const PAGE = 'http://127.0.0.1:47899/m7.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r?.ok ? 'OK' : r?.error?.code);
const text = (r) => (r?.ok ? r.result.text : `[${r?.error?.code}] ${r?.error?.message}`);

// 一条 ctl 连接 = 一个会话; 收集 daemon 主动推来的事件
function session(controller) {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map(); const events = [];
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (m.type === 'event' && m.id == null) events.push(m); else { w.get(m.id)?.(m); w.delete(m.id); } } });
  c.on('error', () => {});
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); setTimeout(() => { if (w.delete(id)) r({ ok: false, error: { code: 'NO_REPLY', message: '' } }); }, 30000); });
  return { req, events, tool: (name, args = {}) => req({ op: 'tool', name, args, controller }), close: () => new Promise((r) => { c.on('close', r); c.end(); }) };
}

// 浏览器级 CDP(pipe), 扮演用户
const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock'));
// 中转按请求顺序回包(回包里的 id 是中转自己的), 所以按先进先出配对
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { const m = JSON.parse(pb.slice(0, i)); pb = pb.slice(i + 1); pw.shift()?.(m); } });
let pq = Promise.resolve();
const cdp = (method, params = {}, sessionId) => (pq = pq.then(() => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); })));
async function userOn(urlPart) {
  const { result: { targetInfos } } = await cdp('Target.getTargets');
  const t = targetInfos.filter((x) => x.type === 'page' && x.url.includes(urlPart)).at(-1);
  const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const ev = async (expr) => (await cdp('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result?.result?.value;
  const self = {
    targetId: t.targetId, ev,
    click: async (x, y) => {
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 }, sessionId);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
      await sleep(250);
    },
    key: async (k) => {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k, unmodifiedText: k }, sessionId);
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k }, sessionId);
      await sleep(250);
    },
    center: async (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`),
    size: () => ev('[innerWidth, innerHeight]'),
    // 页面标签上的按钮: 每次现量视口(调试提示条是浏览器级的, 开关 tab 后视口高度会变 56px)
    hand: async (which) => { const [w, h] = await ev('[innerWidth, innerHeight]'); await self.click(w - (which === 'take' ? 93 : 40), h - (which === 'take' ? 28 : 26)); },
    detach: () => cdp('Target.detachFromTarget', { sessionId }),
  };
  return self;
}

const S = session('e2e-admin');
await S.req({ op: 'resume', by: 'e2e' });
await S.req({ op: 'config', key: 'guardMode', value: 'yield', by: 'e2e' });
await S.req({ op: 'config', key: 'writeLockIdleSec', value: 60, by: 'e2e' });
const status = async () => (await S.req({ op: 'status' })).result;
const tabIdOf = (r) => Number(text(r).match(/tab (\d+)/)?.[1]);
// 读页面计数走「用户」那条 CDP 会话: agent 被暂停时写类工具(evaluate)会被拒
const counter = (u) => u.ev('[n, k, box.value]');

console.log('== 1. 多控制方写锁');
const A = session('e2e-a'), B = session('e2e-b');
let r = await A.tool('tab_new', { url: `${PAGE}?a` });
const tabA = tabIdOf(r);
let st = await status();
const lockA = st.locks.find((x) => x.tabId === tabA);
expect('A 开的 tab 由 A 持写锁, 颜色是黄色(第一个控制方)', lockA?.holder === 'e2e-a' && lockA.color === '#f5c400', JSON.stringify(lockA));
r = await B.tool('click', { tabId: tabA, x: 100, y: 100 });
expect('B 对 A 的 tab 写 → TAB_LOCKED, 说清谁在用、怎么办', code(r) === 'TAB_LOCKED' && /e2e-a/.test(text(r)) && /tab_new/.test(text(r)), text(r).split('\n')[0]);
r = await B.tool('get_text', { tabId: tabA, max_chars: 20 });
expect('B 对 A 的 tab 读 → 照常可以', r.ok);
r = await B.tool('tab_new', { url: `${PAGE}?b` });
expect('A 正在这个浏览器里干活 → B 的新 tab 自动开成独立窗口(同窗后台 tab 收不到模拟输入)', /^\(新窗口\)/.test(text(r)), text(r).split('\n')[0]);
const tabB = tabIdOf(r);
st = await status();
const lockB = st.locks.find((x) => x.tabId === tabB);
expect('B 自己开的 tab 由 B 持锁, 换了一种颜色', lockB?.holder === 'e2e-b' && lockB.color !== '#f5c400', lockB?.color);
// 两个控制方都不给 tabId: 各自落在自己上次操作的 tab 上, 不会抢扩展里那个全局「当前 tab」
r = await A.tool('find', { selector: '#inc' });
r = await A.tool('click', { x: 100, y: (await (await userOn('m7.html?a')).center('#inc'))[1] });
expect('A 不给 tabId 点击 → 落在 A 自己的 tab(而不是 B 刚开的)', r.ok && tabIdOf(r) === tabA, text(r).split('\n')[1]);
expect('A 的计数 = 1, B 的计数 = 0', (await counter(await userOn('m7.html?a')))[0] === 1 && (await counter(await userOn('m7.html?b')))[0] === 0);
// 停手超时后锁自动释放
await S.req({ op: 'config', key: 'writeLockIdleSec', value: 5, by: 'e2e' });
await sleep(5500);
r = await B.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('A 停手超过 writeLockIdleSec 后 B 可以接手', r.ok, text(r).split('\n')[0]);
st = await status();
expect('接手后锁归 B', st.locks.find((x) => x.tabId === tabA)?.holder === 'e2e-b');
await S.req({ op: 'config', key: 'writeLockIdleSec', value: 60, by: 'e2e' });
// 会话结束释放
await B.close();
await sleep(300);
st = await status();
expect('B 的会话断开 → B 持有的锁全部释放', !st.locks.some((x) => x.holder === 'e2e-b'), JSON.stringify(st.locks));
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('A 重新拿回自己的 tab', r.ok, text(r).split('\n')[0]);
await A.tool('tab_close', { tabId: tabB }); // B 的窗口随之关闭, 后面「切 tab」要在 A 的窗口里发生

console.log('== 2. 锁定模式');
await S.req({ op: 'config', key: 'guardMode', value: 'lock', by: 'e2e' });
await A.tool('snapshot', { tabId: tabA, max_chars: 10 }); // 下一次操作把模式带给扩展
const uA = await userOn('m7.html?a');
const [ix, iy] = await uA.center('#inc');
let c0 = await counter(uA);
await uA.click(ix, iy);
let c1 = await counter(uA);
expect('「用户」点页面按钮 → 页面收不到(计数不变)', c1[0] === c0[0], `${c0[0]} → ${c1[0]}`);
r = await A.tool('tabs_list');
expect('用户点击被挡下, agent 没有被暂停', !/\[paused\]/.test(text(r).split('\n').find((l) => l.includes(`tab ${tabA}`)) || ''));
r = await A.tool('click', { tabId: tabA, x: ix, y: iy });
c1 = await counter(uA);
expect('agent 点同一个按钮 → 生效(锁定模式下用户点击不影响 agent)', r.ok && c1[0] === c0[0] + 1, `${c0[0]} → ${c1[0]}`);
const [bx, by] = await uA.center('#box');
await A.tool('click', { tabId: tabA, x: bx, y: by }); // agent 把焦点放进输入框
c0 = await counter(uA);
await uA.key('x');
c1 = await counter(uA);
expect('「用户」在 agent 聚焦的输入框里按键 → 挡住(keydown 计数不变、没输入字符)', c1[1] === c0[1] && c1[2] === c0[2], JSON.stringify([c0, c1]));
r = await A.tool('type', { tabId: tabA, text: 'abc' });
r = await A.tool('press_key', { tabId: tabA, key: 'd' });
c1 = await counter(uA);
expect('agent 输入 / 按键 → 生效', c1[2].endsWith('abcd') && c1[1] === c0[1] + 1, JSON.stringify(c1));
// iframe 里的点击也挡住(事件不会冒泡到顶层, 内容脚本要注入每个 frame)
const inFrame = (sel) => uA.ev(`(() => { const f = fr.getBoundingClientRect(), r = fr.contentDocument.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(f.x + r.x + r.width / 2), Math.round(f.y + r.y + r.height / 2)]; })()`);
const [fx, fy] = await inFrame('#fb');
const frameN = () => uA.ev('fr.contentWindow.n2');
const f0 = await frameN(); await uA.click(fx, fy); const f1 = await frameN();
expect('锁定模式: 「用户」点 iframe 里的按钮 → iframe 收不到', f1 === f0, `${f0} → ${f1}`);
r = await A.tool('click', { tabId: tabA, x: fx, y: fy });
expect('agent 点 iframe 里的按钮 → 生效', r.ok && (await frameN()) === f0 + 1, `${f0} → ${await frameN()}`);
// 焦点在 iframe 里时按键只到 iframe 的 document, 顶层收不到 —— 这是要往每个 frame 注入的真正原因
const fiPos = await inFrame('#fi');
r = await A.tool('click', { tabId: tabA, x: fiPos[0], y: fiPos[1] });
await uA.key('z');
expect('锁定模式: 焦点在 iframe 输入框里, 「用户」按键 → 挡住', (await uA.ev("fr.contentDocument.getElementById('fi').value")) === '', JSON.stringify(await uA.ev("fr.contentDocument.getElementById('fi').value")));
r = await A.tool('type', { tabId: tabA, text: 'ok' });
expect('agent 往 iframe 输入框里输入 → 生效', (await uA.ev("fr.contentDocument.getElementById('fi').value")) === 'ok');
// 页面把遮罩删了: 重新挂回, 锁定模式下 agent 暂停
await uA.ev("document.querySelector('browser-mesh-overlay').remove(), 1");
await sleep(300);
expect('页面删掉遮罩 → 自动挂回', await uA.ev("!!document.querySelector('browser-mesh-overlay')"));
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('锁定模式下页面删遮罩 → agent 暂停(overlay_removed)', code(r) === 'USER_TAKEOVER', text(r).split('\n')[0]);
await uA.hand('stop');
await uA.ev("document.querySelector('browser-mesh-overlay').style.display = 'none', 1");
await sleep(300);
expect('页面把遮罩藏起来 → 改回显示', await uA.ev("getComputedStyle(document.querySelector('browser-mesh-overlay')).display !== 'none'"));
r = await A.tool('navigate', { tabId: tabA, url: `${PAGE}?a2` });
r = await A.tool('tabs_list');
expect('agent 自己导航不算用户接管', !/\[paused\]/.test(text(r).split('\n').find((l) => l.includes(`tab ${tabA}`)) || ''));
// 「接管」按钮: 用户随时拿回页面
const u2 = await userOn('m7.html?a2');
await u2.hand('take'); // 标签上「接管」(截图量过: 「停止」左边)
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('用户点标签上的「接管」→ agent 暂停(USER_TAKEOVER)', code(r) === 'USER_TAKEOVER', text(r).split('\n')[0]);
c0 = await counter(u2);
const [ix2, iy2] = await u2.center('#inc');
await u2.click(ix2, iy2);
c1 = await counter(u2);
expect('接管后用户的点击能到页面', c1[0] === c0[0] + 1);
await u2.hand('stop'); // 「交还」(和「停止」同一个位置)
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('用户点「交还」→ agent 继续, 重新锁定', r.ok);
c0 = await counter(u2); await u2.click(ix2, iy2); c1 = await counter(u2);
expect('交还后又挡住用户点击', c1[0] === c0[0]);
await u2.hand('stop'); await u2.hand('stop'); // 「停止」两步确认
expect('锁定模式下用户连点两次「停止」→ 急停生效(遮罩挡不住自己的标签)', (await status()).stopped === true);
await S.req({ op: 'resume', by: 'e2e' });
await A.tool('click', { tabId: tabA, x: 5, y: 5 }); // 急停断开了 tab, 重新接上并带上锁定模式
// 浏览器界面层: 地址栏导航 / 切走被控 tab
await cdp('Page.navigate', { url: `${PAGE}?typed`, transitionType: 'address_bar' }, (await cdp('Target.attachToTarget', { targetId: u2.targetId, flatten: true })).result.sessionId);
await sleep(800);
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
let aud = (await S.req({ op: 'audit', limit: 30 })).result;
expect('用户在地址栏导航 → agent 暂停, 原因记为 browser_ui:address_bar', code(r) === 'USER_TAKEOVER' && aud.some((x) => x.tool === 'takeover' && x.result === 'browser_ui:address_bar'), text(r).split('\n')[0]);
const u3 = await userOn('m7.html?typed');
await u3.hand('stop'); // 交还
r = await A.tool('tab_new', { url: 'http://127.0.0.1:47899/form.html?other' });
const tabO = tabIdOf(r);
await A.tool('tab_select', { tabId: tabA });
await sleep(300);
await cdp('Target.activateTarget', { targetId: (await userOn('form.html?other')).targetId });
await sleep(800);
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
aud = (await S.req({ op: 'audit', limit: 30 })).result;
expect('锁定模式下用户切走被控 tab → agent 暂停(browser_ui:tab_switch)', code(r) === 'USER_TAKEOVER' && aud.some((x) => x.tool === 'takeover' && x.result === 'browser_ui:tab_switch'), text(r).split('\n')[0]);
await A.tool('tab_select', { tabId: tabA });
await sleep(500); // 刚切回来的 tab 要等一下才接收输入
await u3.hand('stop');
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('切回来点「交还」→ agent 继续', r.ok, text(r).split('\n')[0]);
await A.tool('tab_close', { tabId: tabO });
// 授权里指定的模式优先于宿主设置
await S.req({ op: 'config', key: 'guardMode', value: 'yield', by: 'e2e' });
const gG = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-g', scopes: ['read', 'act'], validity_type: 'standing', approval: 'pre_approved', guard: 'lock', note: 'e2e-m7' } });
const G = session('e2e-g');
r = await G.tool('tab_new', { url: `${PAGE}?g` });
const tabG = tabIdOf(r);
await G.tool('click', { tabId: tabG, x: 5, y: 5 });
const uG = await userOn('m7.html?g');
const [gx, gy] = await uG.center('#inc');
c0 = await counter(uG); await uG.click(gx, gy); c1 = await counter(uG);
r = await G.tool('click', { tabId: tabG, x: 5, y: 5 });
expect('宿主设置是让位, 但授权指定 lock → 这个控制方的 tab 是锁定(用户点击被挡, agent 没暂停)', c1[0] === c0[0] && r.ok);
await G.tool('tab_close', { tabId: tabG });
await S.req({ op: 'revoke', target: gG.result.grant_id, reason: 'e2e 清理', by: 'e2e' });
await G.close();
// 让位模式回归: 用户点击 → 暂停
await A.tool('navigate', { tabId: tabA, url: `${PAGE}?y` });
const uY = await userOn('m7.html?y');
await uY.click(300, 300);
r = await A.tool('click', { tabId: tabA, x: 5, y: 5 });
expect('切回让位: 用户点击 → agent 暂停', code(r) === 'USER_TAKEOVER');
await uY.hand('stop');

console.log('== 3. 事件推送');
A.events.length = 0;
await A.tool('navigate', { tabId: tabA, url: `${PAGE}?ev` });
const uE = await userOn('m7.html?ev');
const [nx, ny] = await uE.center('#later-nav');
r = await A.tool('click', { tabId: tabA, x: nx, y: ny });
expect('agent 自己的导航 / 点击不产生事件(结果里已经带了)', !/\[浏览器事件/.test(text(r)) && !A.events.some((e) => e.event === 'nav_done'));
await sleep(2500);
expect('页面 1.5 秒后自己跳走 → 不用轮询, 事件实时推到 A 的会话', A.events.some((e) => e.event === 'nav_done' && e.tabId === tabA && /after-m7/.test(e.page?.url)), JSON.stringify(A.events));
r = await A.tool('tabs_list');
expect('同一事件附在 A 下一次工具结果里(模型一定看得到)', /\[浏览器事件 \d+ 条 · [^\]]*不可信[^\]]*\]\n- .*nav_done.*页面加载完成.*page=\{.*after-m7/.test(text(r)), text(r).split('\n').slice(-2).join(' ⏎ '));
r = await A.tool('tabs_list');
expect('取走一次就清掉, 不重复', !/\[浏览器事件/.test(text(r)));
await A.tool('navigate', { tabId: tabA, url: `${PAGE}?dlg` });
const uD = await userOn('m7.html?dlg');
const [ax, ay] = await uD.center('#later-alert');
await A.tool('click', { tabId: tabA, x: ax, y: ay });
await sleep(1500);
expect('页面稍后弹出对话框 → 推送事件', A.events.some((e) => e.event === 'dialog' && /迟到的对话框/.test(e.page?.message) && /不可信/.test(e.note)));
r = await A.tool('handle_dialog', { tabId: tabA });
expect('事件里提示用 handle_dialog, 处理成功', A.events.some((e) => e.event === 'dialog' && /handle_dialog/.test(e.what)) && r.ok && /alert/.test(text(r)), text(r).split('\n')[0]);
const DL = path.join(REPO, '.dev-run/m7-dl');
fs.rmSync(DL, { recursive: true, force: true }); fs.mkdirSync(DL, { recursive: true });
await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL }); // 只下到测试目录, 不碰用户的「下载」文件夹
const [dx, dy] = await uD.center('#dl');
await A.tool('click', { tabId: tabA, x: dx, y: dy });
await sleep(2000);
expect('下载完成 → 推送事件(带文件名)', A.events.some((e) => e.event === 'download_done' && e.tabId === tabA && /bm-m7/.test(e.page?.file)), JSON.stringify(A.events.filter((e) => e.event === 'download_done')));
await cdp('Browser.setDownloadBehavior', { behavior: 'default' });
const C = session('e2e-c');
r = await C.tool('tabs_list');
expect('没碰过这个 tab 的控制方收不到它的事件', !/\[浏览器事件/.test(text(r)) && !C.events.length);
await C.close();

console.log('== 4. batch');
await A.tool('navigate', { tabId: tabA, url: `${PAGE}?batch` });
const uB = await userOn('m7.html?batch');
const [kx, ky] = await uB.center('#inc');
const aud0 = (await S.req({ op: 'audit', limit: 1 })).result[0].id;
r = await A.tool('batch', { actions: [{ tool: 'click', args: { x: kx, y: ky } }, { tool: 'click', args: { x: kx, y: ky } }, { tool: 'evaluate', args: { expression: 'n' } }] });
expect('三步一次往返: 两次点击 + 读计数 = 2', r.ok && /#1 click ✓/.test(text(r)) && /#3 evaluate ✓\n2/.test(text(r)), text(r).replace(/\n/g, ' ⏎ ').slice(0, 160));
aud = (await S.req({ op: 'audit', limit: 10 })).result.filter((x) => x.id > aud0);
expect('审计: 每一步单独一行 + batch 本身一行', aud.filter((x) => x.tool === 'click').length === 2 && aud.some((x) => x.tool === 'evaluate') && aud.some((x) => x.tool === 'batch'));
r = await A.tool('batch', { actions: [{ tool: 'click', args: { ref: 'e999' } }, { tool: 'evaluate', args: { expression: 'n' } }] });
expect('某步失败 → 停下, 报这一步的错误码, 说明后面没执行', code(r) === 'BAD_REF' && /后面 1 步没有执行/.test(text(r)));
r = await A.tool('batch', { stop_on_error: false, actions: [{ tool: 'click', args: { ref: 'e999' } }, { tool: 'evaluate', args: { expression: 'n' } }] });
expect('stop_on_error=false → 失败的步骤记 ✗, 后面照常执行', r.ok && /#1 click ✗/.test(text(r)) && /#2 evaluate ✓/.test(text(r)));
r = await A.tool('batch', { actions: [{ tool: 'system_file_read', args: { path: '/etc/hosts' } }] });
expect('batch 不能绕过授权: 每步按自己的 scope 检查', code(r) === 'SCOPE_DENIED', text(r).split('\n')[2]);
r = await A.tool('batch', { actions: [{ tool: 'batch', args: { actions: [] } }] });
expect('不许嵌套 batch', code(r) === 'BAD_ARGS');
r = await A.tool('batch', { actions: [{ tool: 'tabs_list', args: { node: 'x' } }] });
expect('单步不许带 node', code(r) === 'BAD_ARGS' && /整个 batch 加 node/.test(text(r)));
await S.req({ op: 'stop', by: 'e2e' });
r = await A.tool('batch', { actions: [{ tool: 'tabs_list' }] });
expect('急停中 batch 每步都是 STOPPED', code(r) === 'STOPPED');
await S.req({ op: 'resume', by: 'e2e' });
const lat = async (fn, n = 15) => { const a = []; for (let i = 0; i < n; i++) { const t = performance.now(); await fn(); a.push(performance.now() - t); } a.sort((x, y) => x - y); return a[Math.floor(n / 2)]; };
const one = await lat(() => A.tool('get_text', { tabId: tabA, max_chars: 10 }));
const five = await lat(() => A.tool('batch', { actions: Array(5).fill({ tool: 'get_text', args: { tabId: tabA, max_chars: 10 } }) }));
console.log(`  · 本机 P50: 单次 get_text ${one.toFixed(1)}ms, batch 5 次 ${five.toFixed(1)}ms`);

console.log('== 5. stdio MCP: 事件经 notifications/message 实时推到客户端');
const mt = new StdioClientTransport({ command: process.execPath, args: ['packages/daemon/mcp-stdio.mjs'], cwd: REPO, env: { ...process.env, BM_CONTROLLER: 'e2e-mcp' }, stderr: 'pipe' });
const mc = new Client({ name: 'e2e-m7', version: '0' });
const notes = [];
mc.setNotificationHandler(LoggingMessageNotificationSchema, (n) => notes.push(n.params.data));
await mc.connect(mt);
const mcall = async (name, a = {}) => { const x = await mc.callTool({ name, arguments: a }); return x.content?.find((c) => c.type === 'text')?.text || ''; };
const mtab = Number((await mcall('tab_new', { url: `${PAGE}?mcp` })).match(/tab (\d+)/)?.[1]);
await mcall('evaluate', { tabId: mtab, expression: "document.getElementById('later-nav').click(), 1" });
await sleep(2500);
expect('页面自己跳走 → MCP 客户端收到 notifications/message', notes.some((x) => x?.event === 'nav_done' && /after-m7/.test(x.page?.url) && /不可信/.test(x.note)), JSON.stringify(notes));
const bt = await mcall('batch', { actions: [{ tool: 'tabs_list' }, { tool: 'get_text', args: { tabId: mtab, max_chars: 10 } }] });
expect('MCP 入口能调 batch', /#1 tabs_list ✓/.test(bt) && /#2 get_text ✓/.test(bt));
await mcall('tab_close', { tabId: mtab });
await mc.close();

await A.tool('tab_close', { tabId: tabA });
await A.close(); await S.close(); pipe.end();
console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
