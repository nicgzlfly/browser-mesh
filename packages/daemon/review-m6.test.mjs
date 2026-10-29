// codex M6 审查(0bd2b41)的回归单测: 阻断 1 并发重放 / 2 会话结束后仍派发 / 3 中继资源耗尽, 以及 WS 协议校验、映射清理与续租、open/close 竞态、密钥释放
// 「远程支援里 evaluate 每次都要确认并显示代码」是定下的产品口径
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import vm from 'node:vm';
import crypto from 'node:crypto';
import * as E from '../protocol/e2e.mjs';
import { startRelay } from '../relay/relay.mjs';
import { expose } from './expose.mjs';
import { createSupport } from './support.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pair() {
  const h = await E.keyPair(), s = await E.keyPair();
  const a = { pubH: h.pub, pubS: s.pub, code: '123456' };
  return { tx: await E.session({ ...a, priv: h.priv, role: 'helper' }), rx: await E.session({ ...a, priv: s.priv, role: 'supported' }) };
}

test('M6-1 同一密文并发 open 两次 → 只有一次成功(codex probe)', async () => {
  const { tx, rx } = await pair();
  const box = await tx.seal({ k: 'call', id: 1, tool: 'click' });
  const r = await Promise.allSettled([rx.open(box), rx.open(box)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected'], JSON.stringify(r.map((x) => x.status)));
});

test('M6-1 正常并发: 并发 seal 再按序号并发 open → 全部成功; 乱序 / 重复 → 终止', async () => {
  let { tx, rx } = await pair();
  const boxes = await Promise.all([1, 2, 3].map((i) => tx.seal({ i })));
  boxes.sort((a, b) => a.n - b.n);
  assert.deepEqual((await Promise.all(boxes.map((b) => rx.open(b)))).map((m) => m.i).sort(), [1, 2, 3]);
  ({ tx, rx } = await pair());
  const [b1, b2] = [await tx.seal({ i: 1 }), await tx.seal({ i: 2 })];
  await assert.rejects(rx.open(b2), (e) => e.code === 'E2E_REPLAY');
  await assert.rejects(rx.open(b1), (e) => e.code === 'E2E_DEAD', '乱序之后会话已死');
  ({ tx, rx } = await pair());
  const c1 = await tx.seal({ i: 1 });
  await rx.open(c1);
  await assert.rejects(rx.open(c1), (e) => e.code === 'E2E_REPLAY');
});

test('M6-6 会话 destroy 之后不能再加解密', async () => {
  const { tx, rx } = await pair();
  const box = await tx.seal({ i: 1 });
  tx.destroy(); rx.destroy();
  await assert.rejects(tx.seal({ i: 2 }), (e) => e.code === 'E2E_DEAD');
  await assert.rejects(rx.open(box), (e) => e.code === 'E2E_DEAD');
});

// 扩展里的 runCall 依赖 chrome, 抽出函数体放进 VM, 注入 mock(同 codex probe)
function runCallHarness(over = {}) {
  const src = fs.readFileSync(new URL('../extension/support.js', import.meta.url), 'utf8');
  const f = src.slice(src.indexOf('  async function runCall('), src.indexOf('\n  // 高危动作:', src.indexOf('  async function runCall(')));
  const ctx = { dispatch: 0, asked: [], st: { status: 'active', scopes: ['read', 'act'] }, TOOL_SCOPES: { click: 'act', evaluate: 'act' }, ERR: { NOT_CONFIRMED: 'NOT_CONFIRMED' }, note: () => {}, ...over };
  ctx.tools = { _risk: async () => null, click: async () => { ctx.dispatch++; return { text: 'ok' }; }, evaluate: async () => { ctx.dispatch++; return { text: '1' }; }, ...over.tools };
  ctx.askUser = over.askUser || (async (tool, why) => { ctx.asked.push(why); return true; });
  vm.createContext(ctx); vm.runInContext(f, ctx);
  return ctx;
}

test('M6-2 等高危确认期间会话结束 → 不派发(codex probe)', async () => {
  let release;
  const ctx = runCallHarness({ tools: { _risk: () => new Promise((r) => { release = r; }) } });
  const p = ctx.runCall('click', {});
  ctx.st.status = 'ended'; release(null);
  const r = await p;
  assert.equal(ctx.dispatch, 0); assert.equal(r.ok, false);
});

test('M6-2 换成了新会话(st 被替换)也不派发, 结果不发给新会话', async () => {
  let release;
  const ctx = runCallHarness({ tools: { _risk: () => new Promise((r) => { release = r; }) } });
  const p = ctx.runCall('click', {});
  ctx.st = { status: 'active', scopes: ['read', 'act'] }; release(null);
  assert.equal((await p).ok, false); assert.equal(ctx.dispatch, 0);
});

test('M6-2 用户在确认框里允许之前会话结束 → 不派发', async () => {
  let answer;
  const ctx = runCallHarness({ tools: { _risk: async () => '点击提交按钮' }, askUser: () => new Promise((r) => { answer = r; }) });
  const p = ctx.runCall('click', {});
  await sleep(0); ctx.st.status = 'ended'; answer(true);
  assert.equal((await p).ok, false); assert.equal(ctx.dispatch, 0);
});

test('口径: 远程支援里 evaluate 每次都要确认, 确认框显示代码(过长截断并注明)', async () => {
  const ctx = runCallHarness();
  await ctx.runCall('evaluate', { expression: 'document.cookie' });
  await ctx.runCall('evaluate', { expression: 'document.cookie' });
  assert.equal(ctx.asked.length, 2, '每次都问');
  assert.ok(ctx.asked[0].includes('document.cookie'), ctx.asked[0]);
  const long = 'x'.repeat(5000);
  await ctx.runCall('evaluate', { expression: long });
  assert.ok(ctx.asked[2].length < 1500 && /共 5000 字符/.test(ctx.asked[2]), ctx.asked[2].slice(-80));
});

// —— 中继: 原始 socket 发畸形 / 恶意帧 ——
function frame(op, payload = Buffer.alloc(0), { fin = true, rsv = 0, mask = true } = {}) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | rsv | op, (mask ? 0x80 : 0) | n]) : Buffer.from([(fin ? 0x80 : 0) | rsv | op, (mask ? 0x80 : 0) | 126, n >> 8, n & 255]);
  if (!mask) return Buffer.concat([head, payload]);
  const k = Buffer.from([1, 2, 3, 4]); const p = Buffer.from(payload); for (let i = 0; i < p.length; i++) p[i] ^= k[i & 3];
  return Buffer.concat([head, k, p]);
}
const upgrade = (version = '13') => `GET /bm-relay HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: ${version}\r\n\r\n`;
function raw(port, first = Buffer.from(upgrade())) {
  const s = net.connect(port, '127.0.0.1');
  const c = { s, buf: Buffer.alloc(0), closed: new Promise((r) => s.on('close', r)) };
  s.on('data', (d) => { c.buf = Buffer.concat([c.buf, d]); });
  s.on('error', () => {});
  s.write(first);
  c.has = async (str, ms = 1500) => { for (let t = 0; t < ms; t += 20) { if (c.buf.toString('latin1').includes(str)) return true; await sleep(20); } return false; };
  c.isClosed = async (ms = 1500) => Promise.race([c.closed.then(() => true), sleep(ms).then(() => false)]);
  return c;
}

test('M6-3 未入房的连接有总数上限', async () => {
  const R = await startRelay({ maxConns: 3 });
  const cs = [raw(R.port), raw(R.port), raw(R.port)];
  for (const c of cs) assert.ok(await c.has('101 Switching'));
  const extra = raw(R.port);
  assert.ok(await extra.isClosed(), '第 4 条被拒');
  assert.ok(!extra.buf.toString().includes('101 Switching'));
  await R.close();
});

test('M6-3 升级后一直不开房 / 不 join → 空闲超时断开', async () => {
  const R = await startRelay({ idleMs: 300 });
  const c = raw(R.port);
  assert.ok(await c.has('101 Switching'));
  assert.ok(await c.isClosed(1500));
  await R.close();
});

test('M6-3 零长度续帧不能无限堆积', async () => {
  const R = await startRelay({ maxFragments: 50 });
  const c = raw(R.port);
  assert.ok(await c.has('101 Switching'));
  c.s.write(frame(1, Buffer.alloc(0), { fin: false }));
  for (let i = 0; i < 200; i++) c.s.write(frame(0, Buffer.alloc(0), { fin: false }));
  assert.ok(await c.isClosed(), '分片数超上限就断开');
  await R.close();
});

test('M6-3 relay.close 把没入房的连接也关掉', async () => {
  const R = await startRelay();
  const c = raw(R.port);
  assert.ok(await c.has('101 Switching'));
  await R.close();
  assert.ok(await c.isClosed(1000));
});

test('M6-4 WS 协议校验: 版本 / RSV / 未知 opcode / 控制帧过长 / 孤立续帧 / 未分片控制帧', async () => {
  const R = await startRelay();
  const v = raw(R.port, Buffer.from(upgrade('8')));
  assert.ok(await v.isClosed()); assert.ok(!v.buf.toString().includes('101'), '版本不是 13 → 不升级');
  for (const [label, bytes] of [
    ['RSV 位', frame(1, Buffer.from('{"t":"ping"}'), { rsv: 0x40 })],
    ['未知 opcode', frame(3, Buffer.from('x'))],
    ['控制帧超过 125 字节', frame(9, Buffer.alloc(126))],
    ['控制帧分片', frame(9, Buffer.from('x'), { fin: false })],
    ['没有起始帧的续帧', frame(0, Buffer.from('{"t":"ping"}'))],
    ['未加掩码', frame(1, Buffer.from('{"t":"ping"}'), { mask: false })],
  ]) {
    const c = raw(R.port);
    assert.ok(await c.has('101 Switching'), label);
    c.s.write(bytes);
    assert.ok(await c.isClosed(), label);
  }
  await R.close();
});

test('M6-4 和升级请求一起到达的第一帧不会丢', async () => {
  const R = await startRelay();
  const c = raw(R.port, Buffer.concat([Buffer.from(upgrade()), frame(1, Buffer.from('{"t":"host"}'))]));
  assert.ok(await c.has('"t":"code"'), c.buf.toString('latin1'));
  c.s.destroy(); await R.close();
});

test('M6-4 畸形请求目标不会打崩中继', async () => {
  const R = await startRelay();
  const c = raw(R.port, Buffer.from(upgrade().replace('GET /bm-relay', 'GET http://[::1')));
  await c.isClosed();
  const ok = raw(R.port);
  assert.ok(await ok.has('101 Switching'), '中继还活着');
  await R.close();
});

// —— NAT-PMP: 本机假网关 ——
async function fakePmp({ failExternalIp = false } = {}) {
  const s = dgram.createSocket('udp4'); const seen = [];
  s.on('message', (m, from) => {
    const op = m[1];
    seen.push({ op, lifetime: op === 2 ? m.readUInt32BE(8) : null, ext: op === 2 ? m.readUInt16BE(6) : null });
    const r = Buffer.alloc(op === 0 ? 12 : 16); r[0] = 0; r[1] = 128 + op;
    if (op === 0) { if (failExternalIp) r.writeUInt16BE(3, 2); else { r[8] = 203; r[9] = 0; r[10] = 113; r[11] = 9; } }
    else { r.writeUInt16BE(m.readUInt16BE(4), 8); r.writeUInt16BE(m.readUInt16BE(6) || 50000, 10); r.writeUInt32BE(m.readUInt32BE(8), 12); }
    s.send(r, from.port, from.address);
  });
  await new Promise((r) => s.bind(0, '127.0.0.1', r));
  return { port: s.address().port, seen, close: () => s.close() };
}

test('M6-5 NAT-PMP 映射成功后查公网 IP 失败 → 先删映射再报错', async () => {
  const g = await fakePmp({ failExternalIp: true });
  await assert.rejects(expose({ method: 'natpmp', internalPort: 40000, leaseSec: 60, gw: '127.0.0.1', pmpPort: g.port }));
  assert.ok(g.seen.some((x) => x.op === 2 && x.lifetime === 0), JSON.stringify(g.seen));
  g.close();
});

test('M6-5 映射按租期续租, close 后停止续租并删除', async () => {
  const g = await fakePmp();
  const m = await expose({ method: 'natpmp', internalPort: 40001, leaseSec: 2, gw: '127.0.0.1', pmpPort: g.port });
  await sleep(2300);
  const maps = g.seen.filter((x) => x.op === 2 && x.lifetime > 0).length;
  assert.ok(maps >= 2, `续租过(${maps} 次申请)`);
  await m.close();
  assert.ok(g.seen.some((x) => x.op === 2 && x.lifetime === 0), '删除');
  const n = g.seen.length; await sleep(1200);
  assert.equal(g.seen.length, n, 'close 之后不再续租');
  g.close();
});

test('M6-5 open 还在进行时 close → open 结束后中继也是关的', async () => {
  const sup = createSupport({ log: () => {}, record: () => {} });
  const p = sup.open({ method: 'local' });
  await sup.close('测试');
  await p.catch(() => {});
  assert.equal(sup.status().relay, null);
});

// ---------- 远程支援多候选地址 ----------
import { encodeCandidates, parseTargets, candidateFailure } from '../protocol/index.mjs';
import { lanIp } from './expose.mjs';

test('连接码: 多个候选打包 / 解析; 单个地址照旧; 截断或乱码报清楚', () => {
  const list = [{ k: 'lan', u: 'ws://192.168.1.5:51234/bm-relay' }, { k: 'public', u: 'ws://203.0.113.5:51234/bm-relay' }, { k: 'external', u: 'wss://relay.example.test/bm-relay' }];
  assert.deepEqual(parseTargets(encodeCandidates(list)), list);
  assert.deepEqual(parseTargets('203.0.113.5:9'), [{ k: 'manual', u: 'ws://203.0.113.5:9/bm-relay' }]);
  assert.throws(() => parseTargets(encodeCandidates(list).slice(0, -5)), /不完整/);
  assert.throws(() => parseTargets('bm1.' + Buffer.from('[{"k":"lan","u":"javascript:alert(1)"}]').toString('base64url')), /地址不对/);
  assert.match(candidateFailure('lan', list[0].u, 'timeout'), /客户端隔离/);
  assert.match(candidateFailure('public', list[1].u, 'timeout'), /只放行 80\/443/);
  assert.match(candidateFailure('external', list[2].u, 'timeout'), /代理/);
});

test('中继同时监听两个地址(同端口、共用房间); closeHost 只停新连接, 已连上的照常', { skip: !lanIp() && '没有局域网 IP' }, async () => {
  const lan = lanIp();
  const r = await startRelay({ hosts: [lan, '127.0.0.1'], port: 0 });
  const open = (h) => new Promise((res) => { const w = new WebSocket(`ws://${h}:${r.port}/bm-relay`); w.onopen = () => res(w); w.onerror = () => res(null); });
  const viaLan = await open(lan), viaLo = await open('127.0.0.1');
  assert.ok(viaLan && viaLo, '两个地址都能连');
  assert.equal(await r.closeHost('127.0.0.1'), true);
  assert.equal(await open('127.0.0.1'), null, '停掉之后新连接进不来');
  assert.equal(viaLo.readyState, 1, '已经连上的不断');
  assert.ok(await open(lan), '另一个地址照常');
  await r.close();
});

test('auto: 被支援方走本机入口(反向隧道)配对后, 局域网监听被关; 公网映射失败不影响别的候选', { skip: !lanIp() && '没有局域网 IP' }, async () => {
  const events = [];
  const sup = createSupport({ log: () => {}, record: (e) => events.push(e), publicUrl: () => 'wss://relay.example.test/bm-relay' });
  const st = await sup.open({ method: 'auto' });
  assert.deepEqual(st.relay.candidates.map((c) => c.k), ['lan', 'external']);
  assert.deepEqual(parseTargets(st.relay.address).map((c) => c.k), ['lan', 'external']);
  const port = Number(st.relay.candidates[0].u.match(/:(\d+)\//)[1]);
  // 被支援方经 127.0.0.1(隧道落地处)开房间, 支援方用配对码加入
  const host = new WebSocket(`ws://127.0.0.1:${port}/bm-relay`);
  const code = await new Promise((res) => { host.onopen = () => host.send(JSON.stringify({ t: 'host' })); host.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'code') res(m.code); }; });
  sup.join(code).catch(() => {});
  for (let i = 0; i < 40 && !/已关闭/.test(sup.status().relay?.note || ''); i++) await sleep(50);
  assert.match(sup.status().relay.note, /external.*已关闭没用上的: 局域网监听/);
  const lanTry = await new Promise((res) => { const w = new WebSocket(st.relay.candidates[0].u); w.onopen = () => { w.close(); res('open'); }; w.onerror = () => res('refused'); });
  assert.equal(lanTry, 'refused', '没用上的局域网监听已停');
  host.close(); await sup.close('测试');
});
