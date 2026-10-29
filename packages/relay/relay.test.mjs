// 中继单测: 用 Node 自带的 WebSocket 客户端连真实中继
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRelay } from './relay.mjs';

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/bm-relay`);
  const q = [], waits = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = waits.shift(); w ? w(m) : q.push(m); };
  const closed = new Promise((r) => { ws.onclose = (e) => r(e.code); });
  return {
    ws, closed,
    open: new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }),
    send: (o) => ws.send(JSON.stringify(o)),
    next: (ms = 2000) => (q.length ? Promise.resolve(q.shift()) : new Promise((r, j) => { waits.push(r); setTimeout(() => j(new Error('timeout')), ms); })),
  };
}
async function pairUp(R) {
  const h = client(R.port); await h.open; h.send({ t: 'host' });
  const { code } = await h.next();
  const j = client(R.port); await j.open; j.send({ t: 'join', code });
  assert.equal((await h.next()).t, 'paired'); assert.equal((await j.next()).t, 'paired');
  return { h, j, code };
}

test('开房间 → 6 位码 → 本机 join → 双向原样转发', async () => {
  const R = await startRelay();
  const { h, j } = await pairUp(R);
  const blob = { k: 'box', n: 1, ct: 'x'.repeat(1000) };
  j.send({ t: 'fwd', d: blob });
  assert.deepEqual(await h.next(), { t: 'fwd', d: blob });
  h.send({ t: 'fwd', d: 'back' });
  assert.deepEqual(await j.next(), { t: 'fwd', d: 'back' });
  assert.equal(R.stats.paired(), 1);
  h.ws.close(); await R.close();
});

test('大消息(5MB)能过, 超过上限断开', async () => {
  const R = await startRelay();
  const { h, j } = await pairUp(R);
  const big = 'a'.repeat(5 * 1024 * 1024);
  j.send({ t: 'fwd', d: big });
  assert.equal((await h.next(5000)).d.length, big.length);
  j.send({ t: 'fwd', d: 'b'.repeat(17 * 1024 * 1024) });
  assert.equal(await j.closed, 1009);
  await R.close();
});

test('错码 → BAD_CODE; 连错 5 次后限流; 码用过一次就失效', async () => {
  const R = await startRelay();
  const { h, code } = await pairUp(R);
  const third = client(R.port); await third.open; third.send({ t: 'join', code });
  assert.equal((await third.next()).code, 'BAD_CODE');
  for (let i = 0; i < 4; i++) { const c = client(R.port); await c.open; c.send({ t: 'join', code: '000000' }); assert.equal((await c.next()).code, 'BAD_CODE'); }
  const c = client(R.port); await c.open; c.send({ t: 'join', code: '000000' });
  assert.equal((await c.next()).code, 'RATE_LIMITED');
  h.ws.close(); await R.close();
});

test('join 只接受本机: 外部来源 → JOIN_LOCAL_ONLY; 外部仍可开房间', async () => {
  const R = await startRelay({ isLocal: () => false });
  const h = client(R.port); await h.open; h.send({ t: 'host' });
  const { code } = await h.next();
  const j = client(R.port); await j.open; j.send({ t: 'join', code });
  assert.equal((await j.next()).code, 'JOIN_LOCAL_ONLY');
  h.ws.close(); await R.close();
});

test('一方断开 → 另一方收到 bye 并被断开, 房间清掉', async () => {
  const R = await startRelay();
  const { h, j } = await pairUp(R);
  j.ws.close();
  assert.equal((await h.next()).t, 'bye');
  await h.closed;
  assert.equal(R.stats.rooms(), 0);
  await R.close();
});

test('配对码过期 → 房主收到 CODE_EXPIRED', async () => {
  const R = await startRelay({ codeTtlMs: 300 });
  const h = client(R.port); await h.open; h.send({ t: 'host' });
  await h.next();
  assert.equal((await h.next()).code, 'CODE_EXPIRED');
  await R.close();
});

test('配对前发 fwd / 未知消息 → 不转发并断开', async () => {
  const R = await startRelay();
  const c = client(R.port); await c.open; c.send({ t: 'fwd', d: 'x' });
  assert.equal((await c.next()).code, 'BAD_MSG');
  await R.close();
});

test('畸形消息(null / 数组 / 非 JSON / 缺 t)只断该连接, 中继照常工作', async () => {
  const R = await startRelay();
  for (const raw of ['null', '[1]', 'not json', '{"x":1}', '"s"']) {
    const c = client(R.port); await c.open; c.ws.send(raw);
    assert.equal(await c.closed, 1003, raw);
  }
  const { h } = await pairUp(R);
  h.ws.close(); await R.close();
});
