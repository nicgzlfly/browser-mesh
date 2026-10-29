// Browser Mesh 扩展 service worker: NM 长连接 ↔ daemon; 工具实现在 tools.js
import { NM_HOST, MAX_TO_HOST, ERR, toFrames, Reassembler } from './lib/protocol.mjs';
import { createTools } from './tools.js';
import { createSupport } from './support.js';

const IDLE_RELEASE_MS = 5 * 60 * 1000;
let port = null;
const rx = new Reassembler();

// tabId → { attached, refs, nextRef, dialog, console, paused, lastUsed, loadWaiters, guard, label, color, busy }
export const tabs = new Map();
export const ctx = { currentTab: null };

export function tabState(tabId) {
  let t = tabs.get(tabId);
  if (!t) { t = { attached: false, refs: new Map(), nextRef: 1, dialog: null, console: [], paused: false, lastUsed: 0, loadWaiters: [], dialogWaiters: [], chooserWaiters: [], authWaiters: [], auth: null, downloads: [], guard: 'yield', label: null, color: null, busy: 0 }; tabs.set(tabId, t); }
  return t;
}

export class ToolError extends Error { constructor(code, message) { super(message); this.code = code; } }

export const cdp = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);

export async function ensureAttached(tabId) {
  const t = tabState(tabId);
  t.lastUsed = Date.now();
  if (t.attached) return t;
  // 扩展页(含本扩展的 popup.html: 授权审批 / 急停在这里)绝不交给 agent 操作, 否则 agent 能自己点「批准」
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && /^chrome-extension:/i.test(tab.url || tab.pendingUrl || '')) throw new ToolError(ERR.CANNOT_ATTACH, '扩展页面不允许被控制');
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (e) {
    const msg = String(e.message || e);
    if (/No tab with given id/.test(msg)) throw new ToolError(ERR.NO_TAB, `tab ${tabId} 不存在`);
    throw new ToolError(ERR.CANNOT_ATTACH, `无法控制此页面: ${msg}`);
  }
  t.attached = true;
  await cdp(tabId, 'Page.enable');
  await cdp(tabId, 'Runtime.enable');
  t.mainFrame = (await cdp(tabId, 'Page.getFrameTree')).frameTree.frame.id;
  await setOverlay(tabId);
  badge();
  return t;
}

export async function release(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  if (t.attached) { t.attached = false; try { await chrome.debugger.detach({ tabId }); } catch {} }
  t.paused = false; t.refs.clear();
  await setOverlay(tabId);
  badge();
}

export async function releaseAll() { for (const id of [...tabs.keys()]) await release(id); }

function overlayState(tabId) {
  const t = tabs.get(tabId);
  return { controlled: !!t?.attached, paused: !!t?.paused, guard: t?.guard || 'yield', label: support?.label() || t?.label || 'Agent', color: t?.color || null };
}
export async function setOverlay(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: 'state', state: overlayState(tabId) }); } catch {}
}
export async function toOverlay(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); } catch { return null; }
}

function badge() {
  const all = [...tabs.values()];
  let text = '', color = '#888', title = 'Browser Mesh · 未连接 daemon';
  if (port) {
    if (all.some((t) => t.paused)) { text = '||'; color = '#f08c00'; title = 'Browser Mesh · 已暂停(你在操作) · 点击=急停'; }
    else if (all.some((t) => t.attached)) { text = 'AI'; color = '#f5c400'; title = 'Browser Mesh · Agent 控制中 · 点击=急停'; }
    else { text = 'ON'; color = '#2b8a3e'; title = 'Browser Mesh · 已连接 · 点击=急停'; }
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setTitle({ title });
}

export function post(msg) {
  if (!port) return false;
  try { for (const f of toFrames(msg, MAX_TO_HOST)) port.postMessage(f); return true; }
  catch (e) { console.warn('post failed', e); return false; }
}

// 扩展 → daemon 的查询(弹出页要看急停状态 / 待审批申请)
const asks = new Map(); let askSeq = 0;
function ask(op, args = {}, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const id = `a${++askSeq}`;
    if (!post({ type: 'ask', id, op, args })) return resolve({ ok: false, error: { code: ERR.NO_BROWSER, message: 'daemon 未连接' } });
    asks.set(id, resolve);
    setTimeout(() => { if (asks.delete(id)) resolve({ ok: false, error: { code: ERR.TIMEOUT, message: 'daemon 无响应' } }); }, timeoutMs);
  });
}

// daemon 下发的急停: 断开后回报断了几个 tab, daemon 据此记端到端耗时(M3 验收要 1 秒内)
// 停止锁存: 急停后在 daemon 明确 resume 之前, 扩展这边也拒绝执行任何工具(防急停前已在途的调用随后到达)
let latched = false;

async function stopAll() {
  latched = true;
  const n = [...tabs.values()].filter((t) => t.attached).length;
  const t0 = Date.now();
  await releaseAll();
  post({ type: 'event', name: 'released', count: n, ms: Date.now() - t0 });
}

async function estop(source) {
  latched = true;
  await releaseAll();
  post({ type: 'event', name: 'estop', source });
}

const tools = createTools();
// 远程支援(轻量模式): 不经 daemon, 指令来自中继上的端到端加密会话
const support = createSupport({ tools, releaseAll, refreshOverlays: async () => { for (const id of tabs.keys()) await setOverlay(id); } });

async function meta() {
  const tab = ctx.currentTab != null ? await chrome.tabs.get(ctx.currentTab).catch(() => null) : null;
  return { tabId: tab?.id ?? null, url: tab?.url ?? null };
}

// 正在执行工具的调用数: 期间的导航完成 / 对话框由工具结果自己带回, 不再当事件推; 切 tab 也算 agent 自己切的
let busyAll = 0;

// daemon 附带的 _ctl: 这个 tab 的防干扰模式, 以及写锁持有者的名字和颜色(多控制方时区分)
async function applyCtl(tabId, c) {
  if (tabId == null || !c) return;
  const t = tabState(tabId);
  const before = `${t.guard}|${t.label}|${t.color}`;
  t.guard = c.guard === 'lock' ? 'lock' : 'yield';
  if (c.owner) { t.label = c.owner.label; t.color = c.owner.color; }
  if (t.attached && before !== `${t.guard}|${t.label}|${t.color}`) await setOverlay(tabId);
}

async function onCall(m) {
  const t0 = Date.now();
  const { _ctl, ...args } = m.args || {};
  const bt = args.tabId != null ? tabState(args.tabId) : null;
  busyAll++; if (bt) bt.busy++;
  try {
    if (latched && !['_target', '_risk'].includes(m.tool)) throw new ToolError(ERR.STOPPED, '已急停, 等宿主 resume'); // 只放行只读的内部查询
    if (!tools[m.tool]) throw new ToolError(ERR.BAD_ARGS, `未知工具 ${m.tool}`);
    if (m.tool !== 'tab_new') await applyCtl(args.tabId, _ctl);
    if (_ctl?.owner && args.tabId != null) lastWrite = { tabId: args.tabId, at: Date.now() };
    const result = await tools[m.tool](args);
    if (m.tool === 'tab_new') await applyCtl(result.tabId, _ctl); // 新 tab 归调用方, 模式也跟着它
    if (!post({ type: 'result', id: m.id, ok: true, result, meta: await meta(), ms: Date.now() - t0 }))
      console.warn('result not delivered', m.tool);
  } catch (e) {
    post({ type: 'result', id: m.id, ok: false, error: { code: e.code || ERR.INTERNAL, message: String(e.message || e) }, meta: await meta(), ms: Date.now() - t0 });
  } finally { busyAll--; if (bt) bt.busy--; }
}

// —— 事件推送(spec §7): 导航完成 / 对话框 / 下载完成, 由 daemon 转给控制这个 tab 的控制方 ——
async function pushEvent(name, tabId, extra = {}) {
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  post({ type: 'event', name, tabId, push: true, url: tab?.url, title: tab?.title, ...extra });
}

function pause(tabId, reason) {
  const t = tabs.get(tabId);
  if (!t?.attached || t.paused) return;
  t.paused = true; setOverlay(tabId); badge();
  post({ type: 'event', name: 'takeover', tabId, reason });
}

function connect() {
  if (port) return;
  port = chrome.runtime.connectNative(NM_HOST);
  port.onMessage.addListener((frame) => {
    let m;
    try { m = rx.feed(frame); } catch (e) { console.warn('bad frame', e.message); return; }
    if (!m) return;
    if (m.type === 'call') onCall(m);
    else if (m.type === 'stopAll') stopAll();
    else if (m.type === 'latch') latched = !!m.stopped;
    else if (m.type === 'ping') post({ type: 'pong', id: m.id, version: chrome.runtime.getManifest().version });
    else if (m.type === 'ask_result') { asks.get(m.id)?.(m); asks.delete(m.id); }
    else if (m.type === 'stub_error') console.warn('stub dropped frame', m);
  });
  port.onDisconnect.addListener(() => {
    console.log('nm disconnect', chrome.runtime.lastError?.message);
    port = null; badge();
    setTimeout(connect, 1000);
  });
  post({ type: 'hello', version: chrome.runtime.getManifest().version, ua: navigator.userAgent });
  badge();
}

// HTTP 认证(Basic / Digest): 只接管被控 tab 里的请求, 等 agent 用 handle_auth 给凭据或取消;
// 代理认证(是用户自己的网络凭据)和没被控的 tab 照常交给浏览器自己弹框
chrome.webRequest.onAuthRequired.addListener((d, callback) => {
  const t = tabs.get(d.tabId);
  if (d.isProxy || !t?.attached) return callback({});
  if (t.auth) { clearTimeout(t.auth.timer); t.auth.callback({ cancel: true }); } // 同一 tab 只留最新一个
  const auth = { url: d.url, realm: d.realm || '', scheme: d.scheme, callback };
  auth.timer = setTimeout(() => { if (t.auth === auth) { t.auth = null; callback({ cancel: true }); } }, 120000);
  t.auth = auth;
  for (const w of t.authWaiters.splice(0)) w(auth);
  if (!t.busy) pushEvent('auth_required', d.tabId, { authUrl: d.url, realm: auth.realm, scheme: d.scheme });
}, { urls: ['<all_urls>'] }, ['asyncBlocking']);

chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  const t = tabs.get(tabId);
  if (!t) return;
  if (method === 'Page.loadEventFired') { t.loading = false; for (const w of t.loadWaiters.splice(0)) w(); if (!t.busy) pushEvent('nav_done', tabId); }
  else if (method === 'Page.frameStartedLoading' && params.frameId === t.mainFrame) t.loading = true;
  else if (method === 'Page.javascriptDialogOpening') {
    t.dialog = params; for (const w of t.dialogWaiters.splice(0)) w(params);
    if (!t.busy) pushEvent('dialog', tabId, { dialog: params.type, message: String(params.message || '').slice(0, 300) });
  }
  else if (method === 'Page.javascriptDialogClosed') t.dialog = null;
  else if (method === 'Page.fileChooserOpened') for (const w of t.chooserWaiters.splice(0)) w(params);
  else if (method === 'Page.frameNavigated' && !params.frame.parentId) { t.mainFrame = params.frame.id; t.refs.clear(); t.pwAutofilled = false; } // 离开页面才解除「自动填充过密码」
  else if (method === 'Runtime.consoleAPICalled') {
    t.console.push({ ts: params.timestamp, level: params.type, text: params.args.map((a) => a.value ?? a.description ?? a.type).join(' ') });
    if (t.console.length > 500) t.console.shift();
  } else if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails;
    t.console.push({ ts: params.timestamp, level: 'exception', text: d.exception?.description || d.text });
    if (t.console.length > 500) t.console.shift();
  }
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  const t = tabs.get(tabId);
  if (!t) return;
  t.attached = false; t.refs.clear();
  for (const w of t.loadWaiters.splice(0)) w();
  setOverlay(tabId); badge();
  post({ type: 'event', name: 'detached', tabId, reason }); // canceled_by_user = 用户点了提示条的「取消」
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabs.has(tabId)) post({ type: 'event', name: 'tab_closed', tabId, push: true });
  tabs.delete(tabId); if (ctx.currentTab === tabId) ctx.currentTab = null; badge();
});

// 浏览器界面层(标签栏 / 地址栏)锁不住, 只能发现了就暂停 agent(spec §9.2):
// 地址栏导航 = 用户在这个 tab 上接管(两种模式都算); 锁定模式下切走被控 tab 也暂停
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, transitionQualifiers }) => {
  if (frameId === 0 && transitionQualifiers?.includes('from_address_bar')) pause(tabId, 'browser_ui:address_bar');
});
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  if (busyAll) return;
  for (const [id, t] of tabs) {
    if (id === tabId || !t.attached || t.paused || t.guard !== 'lock') continue;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab?.windowId === windowId) pause(id, 'browser_ui:tab_switch');
  }
});
// 下载归属: 下载本身不带 tab。来源页(referrer)正好是某个被控 tab 的当前页 → 归它; 否则归最近 10 秒内做过写操作的被控 tab;
// 都对不上(比如用户自己下的)就不带 tabId, daemon 不会发给任何控制方
let lastWrite = { tabId: null, at: 0 };
const dlTab = new Map();
const dlPending = new Map(); // 归属判断要逐个查 tab(异步), 小文件可能先下完: 完成事件先等它判断完
chrome.downloads.onCreated.addListener((it) => { dlPending.set(it.id, attribute(it).finally(() => dlPending.delete(it.id))); });
async function attribute(it) {
  const ref = it.referrer || '';
  const byRef = [];
  for (const [id, t] of tabs) {
    if (!t.attached || !ref) continue;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab?.url === ref) byRef.push(id);
  }
  const tabId = byRef.length === 1 ? byRef[0] : (Date.now() - lastWrite.at < 10000 && tabs.get(lastWrite.tabId)?.attached ? lastWrite.tabId : null);
  if (tabId != null) dlTab.set(it.id, tabId);
}
chrome.downloads.onChanged.addListener(async (d) => {
  const st = d.state?.current;
  if (st !== 'complete' && st !== 'interrupted') return;
  await dlPending.get(d.id);
  const tabId = dlTab.get(d.id) ?? null; dlTab.delete(d.id);
  if (tabId == null) return;
  const [it] = await chrome.downloads.search({ id: d.id });
  const t = tabs.get(tabId);
  if (t && st === 'complete') { t.downloads.unshift({ id: d.id, file: it?.filename, url: it?.finalUrl || it?.url, bytes: it?.fileSize, mime: it?.mime || '', at: Date.now() }); t.downloads.length = Math.min(t.downloads.length, 20); }
  post({ type: 'event', name: 'download_done', push: true, tabId, state: st, file: it?.filename, url: it?.finalUrl || it?.url, bytes: it?.fileSize, error: it?.error });
});

async function popupState() {
  const controlled = [];
  for (const [id, t] of tabs) {
    if (!t.attached) continue;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab) controlled.push({ id, title: tab.title, url: tab.url, paused: t.paused });
  }
  const d = port ? await ask('state') : null;
  return { connected: !!port, tabs: controlled, stopped: d?.result?.stopped, stoppedBy: d?.result?.stoppedBy, requests: d?.result?.requests || [], guardMode: d?.result?.guardMode };
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const tabId = sender.tab?.id;
  if (m.type === 'overlay_hello') { reply(overlayState(tabId)); return; }
  if (m.type === 'autofilled') { const t = tabs.get(tabId); if (t) { t.pwAutofilled = true; t.autofillAt = Date.now(); } return; } // 页面里浏览器自动填充了密码
  if (m.type === 'popup_state') { popupState().then(reply); return true; }
  if (m.type === 'popup_estop') { estop('popup').then(() => reply(true)); return true; }
  if (m.type?.startsWith('support_')) {
    const act = { support_state: () => support.view(), support_start: () => support.start(m.relay), support_accept: () => support.accept(m.minutes), support_decline: () => support.decline(),
      support_answer: () => support.answer(m.id, m.ok), support_end: () => support.end(), support_reset: () => support.reset(), support_open: () => support.openWindow() }[m.type];
    if (!act) return;
    // 只认本扩展自己的页面发来的(内容脚本不行: 页面被控时 agent 能驱动它)
    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    Promise.resolve().then(act).then((r) => reply({ ok: true, r }), (e) => reply({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (m.type === 'popup_guard') {
    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(''))) return; // 只认扩展自己的页面
    ask('guard', { mode: m.mode }).then(reply); return true;
  }
  if (m.type === 'popup_decide') { ask('decide', { target: m.id, approve: m.approve }, 150000).then(reply); return true; } // 批准要等人点 macOS 对话框
  if (tabId == null) return;
  const t = tabs.get(tabId);
  if (m.type === 'takeover') pause(tabId, m.reason);
  else if (m.type === 'resume' && t) {
    t.paused = false; setOverlay(tabId); badge();
    post({ type: 'event', name: 'resume', tabId });
  } else if (m.type === 'stop') { if (support.active()) support.end('你点了页面上的「停止」'); estop('overlay'); }
});

// 角标不单击即急停(远程桌面里很容易误点): 角标打开 popup.html, 急停是弹出页里的明确按钮

chrome.alarms.create('tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  connect();
  const now = Date.now();
  for (const [id, t] of tabs) if (t.attached && !t.paused && now - t.lastUsed > IDLE_RELEASE_MS) release(id);
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
