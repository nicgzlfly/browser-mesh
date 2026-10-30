// v0.1.0 安全审查(codex)的反例转成回归: 探针 P1–P10 + G1。每条在修复前的代码上都会失败
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const within = (p, ms = 500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${ms}ms 内没有结果`)), ms))]);

// 扩展的 tools.js 去掉 import 后放进替身环境里跑
function extTools(c) {
  const code = read('../extension/tools.js').replace(/^import .*\n/gm, '').replace('export function createTools', 'function createTools');
  vm.createContext(c); vm.runInContext(`${code}\nglobalThis.tools = createTools();`, c);
  return c.tools;
}
function evalHarness({ pwField = false } = {}) {
  const t = { pwAutofilled: false, paused: false, refs: new Map(), dialogWaiters: [], mainFrame: 'F1' };
  const calls = []; let finish; const isolated = [];
  const c = {
    setTimeout, clearTimeout, ctx: { currentTab: 1 }, tabs: new Map([[1, t]]), tabState: () => t, ensureAttached: async () => t, toOverlay: async () => {},
    isolateIfScripted: (id, tt) => { if (tt.scripted) isolated.push(id); }, ERR: { PASSWORD_PROTECTED: 'PASSWORD_PROTECTED', BAD_ARGS: 'BAD_ARGS' },
    ToolError: class extends Error { constructor(code, m) { super(m); this.code = code; } },
    chrome: { tabs: { get: async () => ({ id: 1, title: 'fixture', url: 'https://example.test/' }) } },
    cdp: async (id, name, p) => {
      calls.push(p?.expression);
      if (/input\[type=password\]:autofill/.test(p?.expression)) return { result: { value: t.pwAutofilled } };
      if (/shadowRoot/.test(p?.expression)) return { result: { value: pwField } };
      return new Promise((r) => { finish = () => r({ result: { value: 'fixture-saved-password' } }); });
    },
  };
  return { t, calls, isolated, tools: extTools(c), finish: () => finish() };
}

test('S4/P6: evaluate 派发后才发生自动填充 → 返回前重查, 不返回结果, 并触发隔离', async () => {
  const h = evalHarness();
  const p = h.tools.evaluate({ tabId: 1, expression: 'new Promise((r) => setInterval(() => { const p = document.querySelector("input[type=password]"); if (p?.value) r(p.value); }, 50))' });
  for (let i = 0; i < 5 && !h.calls.some((x) => /setInterval/.test(x || '')); i++) await tick();
  assert.equal(h.t.scripted, 'F1', '记下这个文档执行过 agent 脚本');
  h.t.pwAutofilled = true; // 期间浏览器自动填充了密码
  h.finish();
  await assert.rejects(p, (e) => e.code === 'PASSWORD_PROTECTED' && !/fixture-saved-password/.test(e.message));
});

test('S4: 页面上有密码框 → 拒绝执行脚本(防止先埋定时器等自动填充); 没有才执行', async () => {
  const h = evalHarness({ pwField: true });
  await assert.rejects(within(h.tools.evaluate({ tabId: 1, expression: '1' })), (e) => e.code === 'PASSWORD_PROTECTED' && /密码输入框/.test(e.message));
  assert.ok(!h.calls.includes('1'), '脚本没有派发');
  assert.equal(h.t.scripted, undefined);
  const ok = evalHarness();
  const p = ok.tools.evaluate({ tabId: 1, expression: '1' });
  for (let i = 0; i < 5 && !ok.calls.includes('1'); i++) await tick();
  ok.finish();
  assert.match((await p).text, /fixture-saved-password/, '(替身)没有密码框、没有自动填充时照常返回');
});

test('S4: 执行过脚本的文档被自动填充 → 重载页面; 别的文档 / 没执行过脚本不动', () => {
  const sw = read('../extension/sw.js');
  const code = sw.slice(sw.indexOf('export function isolateIfScripted'), sw.indexOf('function pause(')).replace('export function', 'function');
  const reloaded = [], events = [];
  const c = { chrome: { tabs: { reload: async (id) => { reloaded.push(id); } } }, post: (m) => events.push(m) };
  vm.createContext(c); vm.runInContext(`${code}\nglobalThis.iso = isolateIfScripted;`, c);
  assert.equal(c.iso(1, { scripted: null, mainFrame: 'F1' }), false);
  assert.equal(c.iso(1, { scripted: 'F0', mainFrame: 'F1' }), false, '脚本是在上一个文档里执行的');
  const t = { scripted: 'F1', mainFrame: 'F1', console: [{ text: 'leak' }] };
  assert.equal(c.iso(7, t), true);
  assert.deepEqual(reloaded, [7]); assert.equal(JSON.stringify(events), JSON.stringify([{ type: 'event', name: 'password_isolated', tabId: 7, push: true }]), '事件不带标题 / URL');
  assert.equal(t.isolating, true, '重载完成前到的控制台消息丢掉');
  assert.equal(t.scripted, null, '只重载一次');
  assert.equal(t.console.length, 0, '控制台缓存清空(脚本可能已打印出密码)');
});

// ---------- S5 下载归属 / 取回 ----------
function dlHarness() {
  const sw = read('../extension/sw.js');
  const code = sw.slice(sw.indexOf('const DL_ACT_MS'), sw.indexOf('async function popupState(')).replace('export function', 'function');
  const tabsM = new Map(); let created, changed; const items = new Map(); const posted = [];
  const c = { tabs: tabsM, post: (m) => posted.push(m), setTimeout, Date,
    chrome: { downloads: { onCreated: { addListener: (f) => { created = f; } }, onChanged: { addListener: (f) => { changed = f; } }, search: async ({ id }) => [items.get(id)] } } };
  vm.createContext(c); vm.runInContext(`${code}\nglobalThis.note = noteDownload; globalThis.pending = dlPending;`, c);
  const finish = async (it) => { items.set(it.id, it); created(it); await c.pending.get(it.id); await changed({ id: it.id, state: { current: 'complete' } }); };
  return { c, tabsM, posted, finish };
}
const dlItem = (id, url, f = '/nonexistent') => ({ id, url, finalUrl: url, referrer: 'https://uncontrolled.test/private', filename: f, fileSize: 21, mime: 'text/plain', endTime: new Date().toISOString() });

test('S5/P7: 用户在别的 tab 下载 → 不归给刚操作过的 agent tab(没有该 tab 报来的下载开始)', async () => {
  const h = dlHarness();
  const t = { attached: true, downloads: [], lastAct: Date.now(), paused: false };
  h.tabsM.set(1, t);
  await h.finish(dlItem(99, 'https://uncontrolled.test/export'));
  assert.equal(t.downloads.length, 0); assert.equal(h.posted.length, 0, '也不推事件');
});

test('S5: 只认被控 tab 自己报来的下载, 且 agent 30 秒内操作过、没被接管', async () => {
  const h = dlHarness();
  const t = { attached: true, downloads: [], lastAct: Date.now(), paused: false };
  h.tabsM.set(1, t);
  h.c.note(1, t, 'https://agent.test/report.csv');
  await h.finish(dlItem(5, 'https://agent.test/report.csv'));
  assert.equal(t.downloads.length, 1); assert.equal(t.downloads[0].referrer, 'https://uncontrolled.test/private');
  const paused = { attached: true, downloads: [], lastAct: Date.now(), paused: true };
  h.tabsM.set(2, paused); h.c.note(2, paused, 'https://agent.test/b');
  const idle = { attached: true, downloads: [], lastAct: Date.now() - 60000, paused: false };
  h.tabsM.set(3, idle); h.c.note(3, idle, 'https://agent.test/c');
  await h.finish(dlItem(6, 'https://agent.test/b')); await h.finish(dlItem(7, 'https://agent.test/c'));
  assert.equal(paused.downloads.length + idle.downloads.length, 0, '用户接管中 / agent 很久没动过的 tab 不认');
});

function readDl(az) {
  const src = read('./daemon.mjs');
  const code = src.slice(src.indexOf('const DL_TEXT_MAX'), src.indexOf('// ---------- M7:'));
  const c = { fs, Buffer, az, ERR: { BAD_ARGS: 'BAD_ARGS' }, done: (text) => ({ ok: true, result: { text } }), fail: (code, message) => ({ ok: false, error: { code, message } }) };
  vm.createContext(c); vm.runInContext(code, c);
  return c.readDownload;
}
test('S5: download_get 按下载来源重新授权, 并核对文件身份(链接 / 被改 / 被换都拒绝)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-s5-')); const f = path.join(dir, 'a.txt'); fs.writeFileSync(f, 'fixture-download-body');
  const st = fs.statSync(f);
  const d = { file: f, name: 'a.txt', url: 'https://agent.test/a.txt', referrer: 'https://agent.test/', bytes: st.size, end: st.mtimeMs + 1000, mime: 'text/plain' };
  const allow = { check: () => ({ ok: true }) };
  const r0 = (dd, az = allow) => readDl(az)({ result: { text: 'dl', download: dd } }, {}, { controller: 'A', session: 's' });
  assert.match(r0(d).result.text, /fixture-download-body/);
  const seen = [];
  const deny = { check: (q) => { seen.push(q); return q.url.startsWith('https://denied.test') ? { ok: false, code: 'SITE_DENIED', message: 'deny' } : { ok: true }; } };
  const bad = r0({ ...d, url: 'https://denied.test/x' }, deny);
  assert.equal(bad.error?.code, 'SITE_DENIED'); assert.equal(seen[0].controller, 'A'); assert.equal(seen[0].session, 's');
  assert.equal(r0({ ...d, referrer: 'https://denied.test/page' }, deny).error?.code, 'SITE_DENIED', '发起页面也要过授权');
  assert.match(r0({ ...d, bytes: st.size + 1 }).error?.message || '', /被改动过/);
  assert.match(r0({ ...d, end: st.mtimeMs - 60000 }).error?.message || '', /被改动过/, '下完之后又被写过');
  let linked = true; try { fs.symlinkSync(f, path.join(dir, 'link.txt')); } catch { linked = false; } // Windows 上建链接要权限
  if (linked) assert.match(r0({ ...d, file: path.join(dir, 'link.txt') }).error?.message || '', /链接/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- S11 batch 审计 ----------
test('S11/P10: batch 外层审计里嵌套的密码 / 输入 / 文件内容都只留长度, 落库后也查不到', async () => {
  const { summarizeArgs, openAudit, record, recent } = await import('./audit.mjs');
  const args = { actions: [
    { tool: 'handle_auth', args: { username: 'fixture', password: 'fixture-audit-password' } },
    { tool: 'type', args: { ref: 'e1', text: 'fixture-sensitive-text' } },
    { tool: 'fill_form', args: { fields: [{ ref: 'e2', value: 'fixture-fill-secret' }, { ref: 'e3', value: true }] } },
    { tool: 'upload_file', args: { ref: 'e4', files: [{ name: 'a.txt', content_base64: Buffer.from('fixture-file-body').toString('base64') }] } },
    { tool: 'x', args: { nested: { deeper: [{ password: 'fixture-deep-password' }] } } },
  ] };
  const s = summarizeArgs(args);
  for (const secret of ['fixture-audit-password', 'fixture-sensitive-text', 'fixture-fill-secret', Buffer.from('fixture-file-body').toString('base64'), 'fixture-deep-password']) assert.ok(!s.includes(secret), secret);
  assert.match(s, /"username":"fixture"/, '账号名照常记'); assert.match(s, /"tool":"handle_auth"/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-s11-'));
  openAudit(path.join(dir, 'audit.db'));
  record({ kind: 'tool', controller: 'A', tool: 'batch', args: s, ok: false, errorCode: 'X', result: 'step failed' });
  assert.ok(!JSON.stringify(recent(5)).includes('fixture-audit-password'));
  assert.equal(summarizeArgs({ actions: 'not-an-array', password: null }), '{"actions":"not-an-array","password":"<0 字符>"}', '类型不对也不抛错');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} // Windows: audit.db 句柄到进程退出才释放
});

// ---------- S1 HTTP 入口 ----------
test('S1/P5: 坏 JSON / 类型不对 / 太大 / 跨源 / 半途断流都只回错误, daemon 进程不退出, 之后的正常请求照常处理', async () => {
  const { spawn } = await import('node:child_process');
  const http = await import('node:http');
  const src = read('./daemon.mjs');
  let code = src.slice(src.indexOf('// HTTP 入口:'), src.indexOf('// ---------- M4 peer'));
  code = code.replace(/\.listen\(PORT, '127\.0\.0\.1', \(\) => [^;]*;/, ".listen(0, '127.0.0.1', function () { console.log('PORT ' + this.address().port); });");
  const child = `import http from 'node:http';
const ALLOWED_HOSTS = ['127.0.0.1:47801'];
const log = () => {}; const status = () => ({}); const recent = () => []; const statusPage = () => ''; const pendingList = () => []; const az = { listGrants: () => [] }; const nodeName = (x) => x; const PAGE_TOKEN = 't';
const runTool = () => ({}); const decide = async () => ({ ok: true });
const buildMcpServer = () => ({ connect: async () => {}, close() {} });
class StreamableHTTPServerTransport { close() {} handleRequest(req, res, body) { res.writeHead(200); res.end(JSON.stringify({ got: body })); } }
${code}`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', child], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const port = await new Promise((res, rej) => { p.stdout.on('data', (d) => { const m = String(d).match(/PORT (\d+)/); if (m) res(Number(m[1])); }); p.on('exit', (c) => rej(new Error(`exit ${c}`))); });
    const send = (body, headers = {}, { abort = false } = {}) => new Promise((res) => {
      const q = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, headers: { Host: '127.0.0.1:47801', 'Content-Type': 'application/json', ...headers } }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res({ status: r.statusCode, body: b })); });
      q.on('error', () => res({ status: 'aborted' }));
      if (abort) { q.write('{"a":'); setTimeout(() => q.destroy(), 50); } else q.end(body);
    });
    assert.equal((await send('{', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await send('{')).status, 400, '坏 JSON → 400');
    assert.ok([413, 'aborted'].includes((await send('x'.repeat(5 * 1024 * 1024))).status), '超过 4MB → 413(客户端还在写时可能先看到连接被断开)');
    assert.equal((await send('{}', { Origin: 'https://evil.example' })).status, 403, '跨源网页 → 403');
    await send('', {}, { abort: true });
    const ok = await send('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    assert.equal(ok.status, 200, `之后正常请求照常处理(进程 exit=${p.exitCode})`); assert.match(ok.body, /ping/);
    assert.equal(p.exitCode, null, 'daemon 进程还在');
  } finally { p.kill(); }
});

// ---------- S2 / S3 / S6 / S7: 按 codex 探针的替身环境跑 daemon 的 runTool 这一段 ----------
const OK1 = { ok: true, result: { text: 'ok' }, meta: { tabId: 1 } };
function rt() {
  const src = read('./daemon.mjs');
  const body = src.slice(src.indexOf('async function runTool('), src.indexOf('// 站点策略按'));
  const sent = []; let gate = null;
  const c = { state: { gen: 0, stopped: false }, config: { writeLockIdleSec: 60, guardMode: 'lock' }, TOOL_SCOPES: { click: 'act', get_text: 'read' }, LOCAL_TOOLS: {}, META_TOOLS: [], CONTENT_TOOLS: new Set(),
    ERR: { STOPPED: 'STOPPED', TAB_LOCKED: 'TAB_LOCKED' }, fail: (code, message) => ({ ok: false, error: { code, message } }), target: () => ({ conn: { browserId: 'b' } }), authorize: () => ({ ok: true, guard: null }),
    parseController: (x) => ({ kind: 'local', agent: x }), nodeName: (x) => x, record: () => {}, summarizeArgs: () => '', support: { isSupportNode: () => false }, peerIn: new Map(), B: { profileName: () => null },
    az: { check: () => ({ ok: true }) },
    callExt: async (_c, name, args) => { if (name === '_target') { if (gate) await gate; return { ok: true, result: { url: 'https://example.test/', tabId: 1 } }; } return new Promise((resolve) => sent.push({ name, args, resolve })); } };
  vm.createContext(c); vm.runInContext(body, c);
  const run = (x) => vm.runInContext(x, c);
  run("for (const s of ['ctl:a', 'ctl:b', 'ctl:c']) ctlLive.add(s)");
  return { c, sent, run, block: () => { let release; gate = new Promise((r) => { release = r; }); return release; } };
}

test('S2/P1: 等目标页期间来源连接断了 → 不派发, 返回 STOPPED(单步 batch 和单个调用都一样)', async () => {
  for (const viaBatch of [true, false]) {
    const h = rt(); h.c.peerIn.set('peer:p', {}); const release = h.block();
    const p = viaBatch ? h.c.runTool('batch', { actions: [{ tool: 'click' }] }, 'tailnet:n:a', null, 0, 'peer:p') : h.c.runTool('click', {}, 'tailnet:n:a', 'peer:p');
    await tick(); h.c.peerIn.delete('peer:p'); release(); await tick(); await tick();
    assert.equal(h.sent.length, 0, '没有派发');
    const r = await p; assert.equal(r.ok, false); assert.match(r.error.code, /STOPPED/);
  }
});

test('S3/P2: 会话结束删锁后别人重新取得, 旧调用的收尾不会删掉新持有者的锁', async () => {
  const h = rt();
  const a = h.c.runTool('click', {}, 'A', 'ctl:a'); await tick();
  h.run("for (const [k, v] of tabLocks) if (v.session === 'ctl:a') tabLocks.delete(k)");
  const b = h.c.runTool('click', {}, 'B', 'ctl:b'); await tick();
  h.sent[0].resolve({ ok: false, error: { code: 'NO_BROWSER', message: 'old failure' } }); await a;
  assert.equal(h.run('tabLocks.size'), 1, 'B 的锁还在');
  const c2 = await h.c.runTool('click', {}, 'C', 'ctl:c');
  assert.equal(c2.error?.code, 'TAB_LOCKED', 'C 不能和 B 并发写');
  assert.equal(h.sent.length, 2); h.sent[1].resolve(OK1); await b;
});

test('S6/P3: 别的控制方读这个 tab → 不带 _ctl; 扩展 applyCtl 遇到没有 guard 的也不改', async () => {
  const h = rt();
  const a = h.c.runTool('click', {}, 'A', 'ctl:a'); await tick(); h.sent[0].resolve(OK1); await a;
  const b = h.c.runTool('get_text', {}, 'B', 'ctl:b'); await tick();
  assert.equal(h.sent[1].args._ctl, null);
  const sw = read('../extension/sw.js'); const code = sw.slice(sw.indexOf('async function applyCtl('), sw.indexOf('async function onCall('));
  const tab = { guard: 'lock', attached: true, label: 'A', color: 'yellow' }; const ctx = { tabState: () => tab, setOverlay: async () => {} };
  vm.createContext(ctx); vm.runInContext(code, ctx);
  await ctx.applyCtl(1, h.sent[1].args._ctl); await ctx.applyCtl(1, {}); await ctx.applyCtl(1, { owner: { label: 'A', color: 'yellow' } });
  assert.equal(tab.guard, 'lock');
  h.sent[1].resolve(OK1); await b;
});

test('S7/P4: 授权撤销后, 排队的事件取出时被滤掉, 实时推送也不发', async () => {
  const h = rt();
  const written = [];
  h.run("ctlSessions.set('ctl:a', { sock: { destroyed: false, write: (x) => __w.push(x) }, controllers: new Set(['A']) })".replace('__w', 'globalThis.__w')); h.c.__w = written;
  const a = h.c.runTool('click', {}, 'A', 'ctl:a'); await tick(); h.sent[0].resolve(OK1); await a;
  h.c.az.check = () => ({ ok: false, code: 'NO_GRANT' });
  h.c.onTabEvent('b', { name: 'nav_done', tabId: 1, url: 'https://example.test/private', title: 'fixture confidential title' });
  assert.equal(written.length, 0, '实时推送不发');
  assert.doesNotMatch(JSON.stringify(h.c.withEvents({ ok: true, result: { text: 'x' } }, 'A', 'ctl:a')), /confidential/);
  h.c.az.check = (q) => ({ ok: q.session === 'ctl:a' && q.url === 'https://example.test/next' });
  h.c.onTabEvent('b', { name: 'nav_done', tabId: 1, url: 'https://example.test/next', title: 'next title' });
  assert.equal(written.length, 1, '有授权(按会话查)才推');
  assert.match(JSON.stringify(h.c.withEvents({ ok: true, result: { text: 'x' } }, 'A', 'ctl:a')), /next title/);
});

// ---------- S9 macOS 安装器的包装脚本 ----------
test('S9/P9: 安装目录名里有 $(...) / 反引号 / 单引号 → 生成的包装脚本按字面用, 运行时不执行', { skip: process.platform !== 'darwin' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-s9-'));
  const marker = path.join(root, 'expanded');
  const home = path.join(root, `h $(touch ${marker}) \`touch ${marker}\` it's`);
  const prof = path.join(root, 'profile');
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  try {
    const r = spawnSync('/bin/bash', [path.join(repo, 'scripts/install.sh'), '--profile-dir', prof, '--no-launchd'], { env: { ...process.env, BM_HOME: home, BM_LOGS: path.join(root, 'logs') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const wrapper = path.join(home, 'bin', 'browsermesh-nm-host');
    assert.ok(fs.readFileSync(wrapper, 'utf8').includes(`$(touch ${marker})`), '路径按字面写进包装脚本');
    assert.equal(fs.existsSync(marker), false, '安装时没执行');
    const x = spawnSync('/bin/sh', [wrapper], { input: '', timeout: 10000, encoding: 'utf8' }); // stdin 立刻关闭: stub 自己退出
    assert.equal(x.status, 0, x.stderr);
    assert.equal(fs.existsSync(marker), false, 'Chrome 拉起包装脚本时也没执行');
    const manifest = JSON.parse(fs.readFileSync(path.join(prof, 'NativeMessagingHosts', 'dev.browsermesh.json'), 'utf8'));
    assert.equal(manifest.path, wrapper);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---------- S10 依赖与集合上限 ----------
test('S10: zod 在修复版本(≥ 4.6.6); 数组参数在 schema 层就有上限, 一大串坏元素只报一条', async () => {
  const pkg = JSON.parse(read('../../package.json'));
  const [maj, min, pat] = pkg.dependencies.zod.split('.').map(Number);
  assert.ok(maj > 4 || (maj === 4 && (min > 6 || (min === 6 && pat >= 6))), pkg.dependencies.zod);
  const { TOOLS } = await import('./mcp-tools.mjs');
  const { z } = await import('zod');
  const sch = (n) => z.object(TOOLS[n][1]);
  const f = (k) => Array.from({ length: k }, (_, i) => ({ ref: `e${i}`, value: 'x' }));
  assert.equal(sch('fill_form').safeParse({ fields: f(200) }).success, true);
  assert.equal(sch('fill_form').safeParse({ fields: f(201) }).success, false);
  assert.equal(sch('batch').safeParse({ actions: Array(51).fill({ tool: 'click' }) }).success, false);
  assert.equal(sch('upload_file').safeParse({ ref: 'e1', files: Array(21).fill({ name: 'a', content_base64: 'eA==' }) }).success, false);
  assert.equal(sch('upload_file').safeParse({ ref: 'e1', files: Array(20).fill({ name: 'a', content_base64: 'eA==' }) }).success, true);
  assert.ok(sch('fill_form').safeParse({ fields: Array(2000).fill({ ref: 1, value: {} }) }).error.issues.length < 10);
});

// ---------- G1 systemd 单元 ----------
test('G1: systemd 单元里路径的 % 和 ExecStart 的 $ 按字面转义; 换行和不合法的服务名拒绝', { skip: process.platform === 'win32' }, async () => {
  const { loadPlatform } = await import('./platform/index.mjs');
  const p = await loadPlatform('linux', { home: '/home-u', env: {}, exists: () => false });
  const u = p.service.render({ label: 'dev.bm', node: '/opt/n%h/node', daemon: '/r/$HOME/daemon.mjs', repo: '/r%i', bmHome: '/h%u', logs: '/l%t' });
  assert.match(u, /^ExecStart="\/opt\/n%%h\/node" "\/r\/\$\$HOME\/daemon\.mjs"$/m);
  assert.match(u, /^WorkingDirectory="\/r%%i"$/m);
  assert.match(u, /^Environment="BM_HOME=\/h%%u" "BM_LOGS=\/l%%t"/m);
  assert.match(u, /^StandardOutput=append:\/l%%t\/daemon\.out\.log$/m);
  assert.doesNotMatch(u.replace(/%%/g, ''), /%[a-zA-Z]/, '没有残留的说明符');
  assert.throws(() => p.service.render({ label: 'dev.bm', node: '/n', daemon: '/d\nExecStartPre=/bin/evil', repo: '/r', bmHome: '/h', logs: '/l' }), /换行/);
  assert.throws(() => p.service.render({ label: 'x y', node: '/n', daemon: '/d', repo: '/r', bmHome: '/h', logs: '/l' }), /服务名/);
});
