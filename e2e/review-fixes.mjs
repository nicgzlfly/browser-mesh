// codex 主线审查(锁定 dfe95bb)的回归用例: B1 规则放宽绕过确认 / B2 对象身份冒充 / B3 急停不统一与在途派发 / B4 peer 畸形输入,
// 以及重要项 #1 临时授权跨重启 / #6 签发确认显示完整边界 / #7 审计异常安全 / #8 设置先记后改 / #9 站点权限回滚 / #10 重启目标一致
// (B5 / #2 #3 #4 #5 是纯逻辑, 在 packages/daemon/review.test.mjs; #11 在 e2e/uninstall-purge.sh)
// 用法: e2e/isolated.sh e2e/review-fixes.mjs(测试 daemon 自动确认, 用审计里的 confirm 事件判断「有没有走确认门」)
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CTL_SOCK, HOME } from '../packages/daemon/config.mjs';
import { extensionId } from '../packages/daemon/extsync.mjs';
import { findTailscale, tsStatus } from '../packages/daemon/peer.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r?.ok ? 'OK' : r?.error?.code);

function session(sock = CTL_SOCK) {
  const c = net.connect(sock); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  c.on('error', () => {});
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); setTimeout(() => { if (w.delete(id)) r({ ok: false, error: { code: 'NO_REPLY' } }); }, 20000); });
  return { req, close: () => c.end() };
}
const children = [];
process.on('exit', () => { for (const c of children) try { c.kill(); } catch {} }); // 中途失败也不留孤儿 daemon
function spawnDaemon(name, mcp, peer, cfg = {}) {
  const home = path.join(REPO, '.dev-run', name);
  fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg));
  const c = spawn(process.execPath, ['packages/daemon/daemon.mjs'], { cwd: REPO, stdio: 'ignore', env: { ...process.env, BM_HOME: home, BM_LOGS: home, BM_MCP_PORT: String(mcp), BM_PEER_PORT: String(peer), BM_TEST_AUTOCONFIRM: '1' } });
  children.push(c);
  return { home, ctl: path.join(home, 'run/ctl.sock'), proc: c };
}
const waitSock = async (f) => { for (let i = 0; i < 50 && !fs.existsSync(f); i++) await sleep(100); await sleep(300); };
const S = session();
await S.req({ op: 'resume', by: 'e2e' });
// 不带参数 = 取当前最新审计 id 作起点; 带起点 = 数这之后新增的确认。
// 不能直接数「最近 400 条里有几条确认」: 测试库审计跨轮累积, 新进一条确认可能正好挤出一条老的, 净值不变
const confirms = async (since) => { const r = (await S.req({ op: 'audit', limit: 400 })).result; return since === undefined ? Math.max(0, ...r.map((x) => x.id)) : r.filter((x) => x.tool === 'confirm' && x.id > since).length; };

console.log('== B1 放宽站点规则必须走确认门(按变更前后的有效策略判断)');
const cleanup = async () => { for (const x of (await S.req({ op: 'grants' })).result.sites.filter((x) => x.note === 'e2e-b1')) await S.req({ op: 'site_rm', target: x.id }); };
await cleanup();
let c0 = await confirms();
await S.req({ op: 'site_add', pattern: '*.b1.test', policy: 'deny', note: 'e2e-b1' });
expect('新增 deny(收紧) → 不确认', (await confirms(c0)) === 0);
c0 = await confirms();
await S.req({ op: 'site_add', pattern: 'secure.b1.test', policy: 'read_only', note: 'e2e-b1' });
expect('在 wildcard deny 下新增更具体的 read_only(实际放宽) → 要确认', (await confirms(c0)) === 1);
c0 = await confirms();
await S.req({ op: 'site_add', pattern: 'b1.test/admin', policy: 'deny', note: 'e2e-b1' });
expect('新增更具体的 deny → 不确认', (await confirms(c0)) === 0);
c0 = await confirms();
await S.req({ op: 'site_add', pattern: 'open.b1.test', policy: 'read_only', note: 'e2e-b1' });
await S.req({ op: 'site_add', pattern: 'plain.b1-other.test', policy: 'read_only', note: 'e2e-b1' });
expect('原本无规则的站点新增 read_only(收紧) → 不确认; 覆盖 deny 的那条要确认', (await confirms(c0)) === 1);
// 预设: 启用一个带 read_only 的预设, 它覆盖了用户已有的 wildcard deny → 也是放宽
fs.mkdirSync(path.join(HOME, 'presets'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'presets', 'e2e-b1.json'), JSON.stringify({ description: 'e2e', rules: [{ pattern: 'pre.b1.test', policy: 'read_only' }] }));
c0 = await confirms();
await S.req({ op: 'config', key: 'sitePresets', value: 'e2e-b1', by: 'e2e' });
expect('启用会覆盖 deny 的预设 → 要确认', (await confirms(c0)) === 1);
await S.req({ op: 'config', key: 'sitePresets', value: '', by: 'e2e' });
fs.rmSync(path.join(HOME, 'presets', 'e2e-b1.json'));
await cleanup();

console.log('== ctl 通道: 一行 JSON 在中文字符的字节中间被切成两块, 也要按 UTF-8 正确拼回');
{
  const raw = Buffer.from(JSON.stringify({ op: 'config', key: 'relayPublicUrl', value: 'https://中继.example/路径', by: 'e2e', id: 1 }) + '\n');
  const cut = raw.indexOf(Buffer.from('中')) + 1; // 「中」的 3 个字节从第 1 个之后切开
  const got = await new Promise((resolve) => {
    const c = net.connect(CTL_SOCK); let b = '';
    c.on('data', (d) => { b += d; if (b.includes('\n')) { c.end(); resolve(JSON.parse(b.slice(0, b.indexOf('\n')))); } });
    c.on('connect', async () => { c.write(raw.subarray(0, cut)); await sleep(100); c.write(raw.subarray(cut)); });
  });
  expect('跨块的中文参数原样落进配置', got.ok && got.result?.relayPublicUrl === 'https://中继.example/路径', JSON.stringify(got.result?.relayPublicUrl ?? got.error));
  await S.req({ op: 'config', key: 'relayPublicUrl', value: '', by: 'e2e' });
}

console.log('== B2 ctl 入口只接受规范的本机身份字符串');
const g = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'tailnet:B2DEVICE:*', scopes: ['browser_admin', 'read'], validity_type: 'standing', approval: 'pre_approved' } });
for (const [label, controller] of [
  ['对象 { kind: tailnet }', { kind: 'tailnet', device: 'B2DEVICE', agent: 'x' }],
  ['数组', ['tailnet:B2DEVICE:x']],
  ['数字', 42],
  ['大写前缀 TAILNET:', 'TAILNET:B2DEVICE:x'],
  ['前导空格', ' tailnet:B2DEVICE:x'],
  ['relay:', 'relay:abc'],
]) {
  const r = await S.req({ op: 'tool', name: 'browser_status', args: {}, controller });
  expect(`controller = ${label} → 拒绝`, ['NOT_ALLOWED', 'BAD_ARGS'].includes(code(r)), code(r));
}
expect('正常本机名字照常可用', code(await S.req({ op: 'tool', name: 'tabs_list', args: {}, controller: 'e2e-b2' })) === 'OK');
await S.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });

console.log('== B3 急停: 在途调用派发前二次检查');
await S.req({ op: 'tool', name: 'tab_new', args: { url: 'http://127.0.0.1:47899/plain.html' }, controller: 'e2e-b3' });
const hook = await S.req({ op: 'test_hooks', targetDelayMs: 1500 });
expect('测试钩子可用(只在隔离测试 daemon)', hook.ok, code(hook));
const p = S.req({ op: 'tool', name: 'evaluate', args: { expression: "document.title = 'B3-HIT'" }, controller: 'e2e-b3' });
await sleep(400);
const S2 = session();
await S2.req({ op: 'stop', by: 'e2e-b3' });
await S2.req({ op: 'resume', by: 'e2e' });
const r3 = await p;
await S.req({ op: 'test_hooks', targetDelayMs: 0 });
expect('通过检查后、派发前发生急停(随后又恢复) → 这次调用不派发, 返回 STOPPED', code(r3) === 'STOPPED', code(r3));
const title = await S.req({ op: 'tool', name: 'evaluate', args: { expression: 'document.title' }, controller: 'e2e-b3' });
expect('页面上没有发生那次操作', !String(title.result?.text).includes('B3-HIT'), title.result?.text);

console.log('== B3 扩展急停 = 全局急停(断开 peer 连接)');
const TS = findTailscale(); const st = await tsStatus(TS);
const SELF_IP = st.self.ips.find((x) => !x.includes(':')), NODE_A = `${(st.self.dns || st.self.name).split('.')[0]}:47810`;
const B = spawnDaemon('bm-test-b3', 47831, 47830, { extraPeers: [`${SELF_IP}:47810`] });
await waitSock(B.ctl);
const SB = session(B.ctl);
await SB.req({ op: 'tool', name: 'tabs_list', args: { node: NODE_A }, controller: 'e2e-b3' });
let inbound = (await S.req({ op: 'status' })).result.peer.inbound;
expect('B 连着 A 的 peer 端口', inbound >= 1, `inbound ${inbound}`);
// 宿主在扩展弹出页点「断开全部」(真实点击)
const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock'));
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { pw.shift()(JSON.parse(pb.slice(0, i))); pb = pb.slice(i + 1); } });
const cdp = (method, params, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });
const { result: { targetId } } = await cdp('Target.createTarget', { url: `chrome-extension://${extensionId()}/popup.html` });
await sleep(1500);
const sid = (await cdp('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
const pos = (await cdp('Runtime.evaluate', { expression: `(() => { const r = document.getElementById('estop').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`, returnByValue: true }, sid)).result.result.value;
await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos[0], y: pos[1], button: 'left', clickCount: 1, buttons: 1 }, sid);
await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos[0], y: pos[1], button: 'left', clickCount: 1 }, sid);
await sleep(800);
await cdp('Target.closeTarget', { targetId }); pipe.end();
const sa = (await S.req({ op: 'status' })).result;
expect('扩展急停后 A 已停', sa.stopped, sa.stoppedBy);
expect('扩展急停也断开了别的节点连进来的 peer 连接', sa.peer.inbound === 0, `inbound ${sa.peer.inbound}`);
const aud = (await S.req({ op: 'audit', limit: 20 })).result;
expect('走的是统一急停入口(广播 stopAll, 记 released)', aud.some((x) => x.tool === 'released'));
await S.req({ op: 'resume', by: 'e2e' });

console.log('== 复核补: B1 已有 wildcard 路径级 deny 时新增精确主机 read_only → 要确认');
{
  let c0 = await confirms();
  const d = await S.req({ op: 'site_add', pattern: '*.b1x.test/private', policy: 'deny', note: 'e2e-b1' });
  const r = await S.req({ op: 'site_add', pattern: 'secure.b1x.test', policy: 'read_only', note: 'e2e-b1' });
  expect('要确认(确认框里列出被盖住的 /private)', (await confirms(c0)) === 1 && /\/private/.test((await S.req({ op: 'audit', limit: 5 })).result.find((x) => x.tool === 'confirm')?.args || ''));
  await S.req({ op: 'site_rm', target: r.result.id }); await S.req({ op: 'site_rm', target: d.result.id });
}

console.log('== 复核补: B3 入站 —— 等接入确认期间急停又恢复, 旧请求作废');
{
  await S.req({ op: 'node_rm', target: st.self.id, by: 'e2e' });
  const g = await S.req({ op: 'grant', by: 'e2e', spec: { controller: `tailnet:${st.self.id}:*`, scopes: ['read', 'act'], validity_type: 'standing', approval: 'pre_approved' } });
  await S.req({ op: 'tool', name: 'evaluate', args: { expression: "document.title = 'B3IN-BEFORE'" }, controller: 'e2e-b3' });
  await S.req({ op: 'test_hooks', joinDelayMs: 1500 });
  const p = SB.req({ op: 'tool', name: 'evaluate', args: { node: NODE_A, expression: "document.title = 'B3IN-HIT'" }, controller: 'e2e-b3in' });
  await sleep(500);
  await S2.req({ op: 'stop', by: 'e2e-b3in' }); await S2.req({ op: 'resume', by: 'e2e' });
  const r = await p;
  await S.req({ op: 'test_hooks', joinDelayMs: 0 });
  expect('返回 STOPPED(或连接被急停切断)', ['STOPPED', 'PEER_UNAVAILABLE'].includes(code(r)), `${code(r)} ${r.error?.message || ''}`);
  const t = await S.req({ op: 'tool', name: 'evaluate', args: { expression: 'document.title' }, controller: 'e2e-b3' });
  expect('页面上没有执行那次操作', !/B3IN-HIT/.test(t.result?.text || ''), t.result?.text);
  await S.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });
}

console.log('== 复核补: R4 设置的锁 / 失败补偿 / 重放失败 / 本地等待期间急停');
{
  const g = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-r4', scopes: ['settings', 'read'], validity_type: 'standing', approval: 'pre_approved' } });
  const T = (name, args) => S.req({ op: 'tool', name, args: { browser: 'profile:.dev-profile', ...args }, controller: 'e2e-r4' });
  const val = async (site) => (await T('settings_get', { key: 'content.notifications', url: `http://${site}/` })).result.text.split(' = ')[1];
  const idOf = async (site) => Number((await T('settings_get', {})).result.text.split('\n').find((l) => l.includes(site) && !l.includes('已回滚'))?.match(/^#(\d+)/)?.[1]);
  const base = await val('r4-none.example');
  // 并发: 回滚 Y 与新增 X 同时进行, 同一把类型锁下不会互相把对方清掉
  await T('permission_grant', { origin: 'http://r4y.example', permissions: ['notifications'], setting: 'block' });
  const idY = await idOf('r4y.example');
  const [a, b] = await Promise.all([T('settings_rollback', { change_id: idY }), T('permission_grant', { origin: 'http://r4x.example', permissions: ['notifications'], setting: 'block' })]);
  expect('并发: 回滚 Y 和新增 X 都成功', a.ok && b.ok, `${code(a)} ${code(b)}`);
  expect('并发: X 的规则在, Y 恢复默认', (await val('r4x.example')) === '"block"' && (await val('r4y.example')) === base, `X ${await val('r4x.example')} Y ${await val('r4y.example')}`);
  // 写入成功后读回失败 → 自动恢复原值
  await S.req({ op: 'test_hooks', failAfterWrite: true });
  const f = await T('permission_grant', { origin: 'http://r4f.example', permissions: ['notifications'], setting: 'block' });
  expect('写入后失败 → 报错并说明已自动恢复', !f.ok && /已自动恢复/.test(f.error.message), f.error?.message);
  expect('该站点确实恢复了原值, X 不受影响', (await val('r4f.example')) === base && (await val('r4x.example')) === '"block"');
  // 回滚时重放失败 → 整体恢复到回滚之前, 别的规则不丢
  await T('permission_grant', { origin: 'http://r4p.example', permissions: ['notifications'], setting: 'block' });
  const idP = await idOf('r4p.example');
  await S.req({ op: 'test_hooks', failReplayAt: 1 });
  const rb = await T('settings_rollback', { change_id: idP });
  expect('重放中途失败 → ROLLBACK_FAILED, 说明什么都没变', rb.error?.code === 'ROLLBACK_FAILED' && /什么都没变/.test(rb.error.message), rb.error?.message);
  expect('P 和 X 的规则都还在', (await val('r4p.example')) === '"block"' && (await val('r4x.example')) === '"block"');
  const rb2 = await T('settings_rollback', { change_id: idP });
  expect('之后再回滚 P 成功, X 仍在', rb2.ok && (await val('r4p.example')) === base && (await val('r4x.example')) === '"block"');
  // 本地设置在等待期间急停 → 不写
  const f0 = (await T('settings_get', { key: 'font.defaultFontSize' })).result.text;
  await S.req({ op: 'test_hooks', settingDelayMs: 1500 });
  const pf = T('settings_set', { key: 'font.defaultFontSize', value: 31 });
  await sleep(500);
  await S2.req({ op: 'stop', by: 'e2e-r4' }); await S2.req({ op: 'resume', by: 'e2e' });
  const rf = await pf;
  await S.req({ op: 'test_hooks', settingDelayMs: 0 });
  expect('等待期间急停又恢复 → STOPPED, 字号没变', rf.error?.code === 'STOPPED' && (await T('settings_get', { key: 'font.defaultFontSize' })).result.text === f0, `${code(rf)} ${f0}`);
  await T('settings_rollback', { change_id: await idOf('r4x.example') });
  await S.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });
}

console.log('== #1 临时授权: 会话 ID 带进程前缀, 重启后遗留的作废, 断开的会话的待批申请作废');
{
  const C = spawnDaemon('bm-test-r1', 47841, 47840);
  await waitSock(C.ctl);
  const a = session(C.ctl), admin = session(C.ctl);
  await a.req({ op: 'tool', name: 'mesh_request_grant', args: { scopes: ['read'], validity_type: 'temporary', wait_seconds: 0 }, controller: 'e2e-r1' });
  const pend = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.includes('e2e-r1'));
  await admin.req({ op: 'decide', target: pend.id, approve: true, by: 'e2e' });
  const g1 = (await admin.req({ op: 'grants' })).result.grants.find((g) => g.validity_type === 'temporary');
  expect('会话 ID 形如 ctl:<进程随机前缀>:<序号>', /^ctl:[0-9a-f]{8}:\d+$/.test(g1?.session_id || ''), g1?.session_id);
  const b = session(C.ctl);
  await b.req({ op: 'tool', name: 'mesh_request_grant', args: { scopes: ['act'], validity_type: 'temporary', wait_seconds: 0 }, controller: 'e2e-r1b' });
  b.close(); await sleep(400);
  const req2 = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.includes('e2e-r1b'));
  expect('申请人会话断开后, 它的 temporary 申请不再待批', !req2);
  C.proc.kill('SIGKILL'); await sleep(500); // 模拟崩溃: 来不及关会话
  const C2 = spawn(process.execPath, ['packages/daemon/daemon.mjs'], { cwd: REPO, stdio: 'ignore', env: { ...process.env, BM_HOME: C.home, BM_LOGS: C.home, BM_MCP_PORT: '47841', BM_PEER_PORT: '47840', BM_TEST_AUTOCONFIRM: '1' } });
  children.push(C2);
  await sleep(1500);
  const admin2 = session(C.ctl);
  const all = (await admin2.req({ op: 'grants', all: true })).result.grants.find((g) => g.grant_id === g1.grant_id);
  expect('daemon 崩溃重启后, 遗留的 temporary 授权作废', all?.revoke_reason === 'daemon_restart', all?.revoke_reason);
  const r = await session(C.ctl).req({ op: 'tool', name: 'mesh_my_grants', args: {}, controller: 'e2e-r1' });
  expect('重启后新会话拿不到旧的 temporary 授权', !/temporary/.test(r.result?.text || ''));
  admin2.close(); C2.kill();
}

console.log('== #6 签发确认框显示完整边界');
{
  const g = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-r6', scopes: ['read'], validity_type: 'schedule', schedule: { days: [1, 2], start: '22:00', end: '02:00', tz: 'UTC' }, approval: 'pre_approved', site_overrides: [{ pattern: 'r6.example', policy: 'allow' }], note: 'r6' } });
  const c = (await S.req({ op: 'audit', limit: 10 })).result.find((x) => x.tool === 'confirm' && /签发授权/.test(x.result));
  expect('确认框里有时间窗口(含跨夜)、站点覆盖、会话确认方式、备注', c && /每周一二 22:00–02:00\(UTC\) 跨夜/.test(c.args) && /r6\.example → allow/.test(c.args) && /不需要/.test(c.args) && /备注: r6/.test(c.args), c?.args?.replace(/\n/g, ' | '));
  const bad = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-r6', scopes: ['read'], validity_type: 'period' } });
  const c2 = (await S.req({ op: 'audit', limit: 3 })).result.filter((x) => x.tool === 'confirm').length;
  expect('不合法的授权在弹确认框之前就被拒(不让人批一个存不进去的东西)', !bad.ok && /expires_at/.test(bad.error.message));
  await S.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });
  const p = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-r6', scopes: ['read'], validity_type: 'period', expires_at: '2030-01-01T00:00:00Z', approval: 'pre_approved' } });
  const c3 = (await S.req({ op: 'audit', limit: 10 })).result.find((x) => x.tool === 'confirm' && /签发授权/.test(x.result));
  expect('period 显示到期时间', /到 2030-01-01T00:00:00Z/.test(c3?.args || ''));
  await S.req({ op: 'revoke', target: p.result.grant_id, reason: 'e2e', by: 'e2e' });
}

console.log('== #7 审计: 异常路径也记、站点规则增删有事件');
{
  await S.req({ op: 'tool', name: 'tabs_list', args: [1, 2], controller: 'e2e-r7' });
  const row = (await S.req({ op: 'audit', limit: 5 })).result.find((x) => x.kind === 'tool' && x.controller === 'e2e-r7');
  expect('args 不合法的调用也留了审计(BAD_ARGS)', row?.error_code === 'BAD_ARGS', row?.error_code);
  const add = await S.req({ op: 'site_add', pattern: 'r7.example', policy: 'deny', note: 'e2e-r7' });
  await S.req({ op: 'site_rm', target: add.result.id });
  const aud = (await S.req({ op: 'audit', limit: 10 })).result;
  expect('site_rule_added / site_rule_removed 都有记录', aud.some((x) => x.tool === 'site_rule_added' && /r7\.example/.test(x.result)) && aud.some((x) => x.tool === 'site_rule_removed' && /r7\.example/.test(x.result)));
}

console.log('== #8 #9 设置: 失败也有记录可回滚 / 站点权限回滚不留显式规则, 别的规则保留');
{
  const g = await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-r8', scopes: ['settings', 'read', 'browser_admin'], validity_type: 'standing', approval: 'pre_approved' } });
  const T = (name, args) => S.req({ op: 'tool', name, args: { browser: 'profile:.dev-profile', ...args }, controller: 'e2e-r8' });
  const r = await T('settings_set', { key: 'content.notifications', value: 'bogus-value', pattern: 'http://r8.example/*' });
  expect('写入失败 → 报错里给出变更编号, 并已自动恢复(R4)', !r.ok && /变更 #\d+/.test(r.error.message) && /已自动恢复/.test(r.error.message), r.error?.message?.slice(-40));
  const hist = (await T('settings_get', {})).result.text;
  expect('失败的那次在修改记录里', /content\.notifications @http:\/\/r8\.example\/\*/.test(hist));
  await T('settings_rollback', {});
  const n0 = (await T('settings_get', { key: 'content.notifications', url: 'http://r9a.example/' })).result.text;
  await T('permission_grant', { origin: 'http://r9a.example', permissions: ['notifications'], setting: 'block' });
  await T('permission_grant', { origin: 'http://r9b.example', permissions: ['notifications'], setting: 'block' });
  const changes = (await T('settings_get', {})).result.text.split('\n');
  const idA = Number(changes.find((l) => /r9a/.test(l))?.match(/^#(\d+)/)?.[1]), idB = Number(changes.find((l) => /r9b/.test(l))?.match(/^#(\d+)/)?.[1]);
  await T('settings_rollback', { change_id: idA });
  const a = (await T('settings_get', { key: 'content.notifications', url: 'http://r9a.example/' })).result.text;
  const b = (await T('settings_get', { key: 'content.notifications', url: 'http://r9b.example/' })).result.text;
  expect('回滚 A: A 恢复原值, B 的规则还在', a === n0 && /"block"/.test(b), `A ${a} / B ${b}`);
  await T('settings_rollback', { change_id: idB });
  expect('再回滚 B: B 也恢复', (await T('settings_get', { key: 'content.notifications', url: 'http://r9b.example/' })).result.text.endsWith(n0.split(' = ')[1]));

  console.log('== #10 browser_restart 关和起是同一个浏览器');
  const rr = await S.req({ op: 'tool', name: 'browser_restart', args: {}, controller: 'e2e-r8' });
  expect('auto 模式下唯一连着的是非 daemon 管理的实例 → 直接拒绝, 不去关它再起一个专用的', rr.error?.code === 'NOT_ALLOWED', rr.error?.message);
  const bs = (await S.req({ op: 'tool', name: 'browser_status', args: {}, controller: 'e2e-r8' })).result?.text || '';
  expect('没有被拉起专用 profile', !/dedicated\s+运行中/.test(bs));
  await S.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });
}

console.log('== B4 peer 畸形输入只断该连接, daemon 不受影响');
const raw = (payload, waitMs = 1500) => new Promise((resolve) => {
  const s = net.connect({ host: SELF_IP, port: 47810, localAddress: SELF_IP });
  let got = ''; const t = setTimeout(() => { s.destroy(); resolve({ closed: false, got }); }, waitMs);
  s.on('data', (d) => { got += d; });
  s.on('error', () => {});
  s.on('close', () => { clearTimeout(t); resolve({ closed: true, got }); });
  s.on('connect', () => { if (typeof payload === 'function') payload(s); else s.write(payload); });
});
const alive = async () => code(await S.req({ op: 'status' })) === 'OK';
for (const [label, payload] of [['null', 'null\n'], ['数组', '[1,2]\n'], ['字符串', '"x"\n'], ['op 不是字符串', '{"id":1,"op":5}\n'], ['name 不是字符串', '{"id":1,"op":"tool","name":{},"args":[]}\n'], ['args 是 null', '{"id":1,"op":"tool","name":"tabs_list","args":null}\n'], ['re 指向不存在的请求', '{"re":99,"res":null}\n']]) {
  const r = await raw(payload);
  expect(`发 ${label} → daemon 仍存活`, await alive(), `连接${r.closed ? '已断' : '未断'} ${r.got.slice(0, 60)}`);
}
const big = await raw((s) => { const chunk = Buffer.alloc(1024 * 1024, 0x61); let n = 0; const go = () => { while (n < 40 && s.write(chunk)) n++; if (n < 40 && !s.destroyed) s.once('drain', go); }; go(); }, 8000);
expect('40MB 没有换行的流 → 连接被断开', big.closed);
expect('之后 daemon 仍存活', await alive());
const many = await raw((s) => { for (let i = 1; i <= 40; i++) s.write(JSON.stringify({ id: i, op: 'tool', name: 'mesh_request_grant', args: { scopes: ['read'], validity_type: 'period', expires_in_minutes: 1, wait_seconds: 3 }, agent: 'e2e-b4' }) + '\n'); }, 6000);
const busy = (many.got.match(/"BUSY"/g) || []).length;
expect('同一连接并发请求超过上限 → 多出来的返回 BUSY', busy >= 20, `BUSY ${busy} 条`);
for (const r of (await S.req({ op: 'grants' })).result.pending.filter((x) => x.controller.endsWith('/e2e-b4'))) await S.req({ op: 'decide', target: r.id, approve: false, by: 'e2e' });
expect('最后 daemon 仍存活', await alive());

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
await S.req({ op: 'node_rm', target: st.self.id, by: 'e2e' });
SB.close(); S.close(); S2.close();
process.exit(failN ? 1 : 0);
