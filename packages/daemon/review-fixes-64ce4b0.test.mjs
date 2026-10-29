// codex 复核 64ce4b0 的回归单测: F1 B1 漏了授权内 site_overrides / F2 握手取消后旧回调污染新会话 /
// F3 关闭后才回来的续租重建映射 / F4 SSDP 出错后旧定时器二次 close。场景照 review-fixes-64ce4b0-probes.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openAuthz } from './authz.mjs';
import { parseTargets, candidateFailure } from '../protocol/index.mjs';

const src = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

test('F1 授权内 *.example.test deny, 新增全局 secure.example.test read_only → 判为放宽(codex probe)', () => {
  const az = openAuthz(new DatabaseSync(':memory:'));
  const g = az.createGrant({ controller: 'review', scopes: ['read'], validity_type: 'standing', approval: 'pre_approved', site_overrides: [{ pattern: '*.example.test', policy: 'deny' }] });
  const gate = az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'read_only' }]);
  assert.equal(gate.length, 1, JSON.stringify(gate));
  assert.match(gate[0].by, new RegExp(g.grant_id));
  assert.equal(az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'deny' }]).length, 0, '收紧不算');
  assert.equal(az.wouldLoosen([{ pattern: '*.example.test', policy: 'read_only' }]).length, 0, '同 pattern 时授权内 override 胜, 新规则不生效');
  az.revokeGrant(g.grant_id, 'test');
  assert.equal(az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'read_only' }]).length, 0, '撤销的授权不算');
});

// 扩展 support.js 的完整被支援方状态机放进 VM, 密钥派生做成可控的慢操作
function supportHarness() {
  const code = src('../extension/support.js').replace(/^import .*;\r?\n/gm, '').replace('export function createSupport', 'function createSupport');
  class WS { static all = []; readyState = 1; constructor() { WS.all.push(this); setTimeout(() => this.onopen?.(), 0); } send() {} close() { this.readyState = 3; } } // 连上(start 等 onopen)
  const h = { WS, finishKey: null };
  const ctx = { WebSocket: WS, URL, console, TOOL_SCOPES: {}, ERR: {}, parseTargets, candidateFailure, Date, keyPair: async () => ({ priv: {}, pub: 'p' }), checkCommit: async () => {},
    e2eSession: () => new Promise((r) => { h.finishKey = r; }), setTimeout, clearTimeout, setInterval, clearInterval };
  vm.createContext(ctx); vm.runInContext(code, ctx);
  h.api = ctx.createSupport({ tools: {}, releaseAll: async () => {}, refreshOverlays: () => {} });
  return h;
}

test('F2 派生密钥期间结束并开新会话 → 旧回调不碰新会话, 派生出的密钥被销毁(codex probe)', async () => {
  const h = supportHarness();
  await h.api.start('ws://a.test/bm-relay');
  const old = h.WS.all[0], msg = (d) => old.onmessage({ data: JSON.stringify(d) });
  await msg({ t: 'code', code: '123456' }); await msg({ t: 'paired' }); await msg({ t: 'fwd', d: { k: 'commit', c: 'c' } });
  const reveal = msg({ t: 'fwd', d: { k: 'reveal', pub: 'p' } });
  await tick();
  h.api.end('取消'); await h.api.start('ws://b.test/bm-relay');
  let destroyed = 0;
  h.finishKey({ sas: '654321', destroy() { destroyed++; } }); await reveal;
  const v = h.api.view();
  assert.equal(v.status, 'connecting'); assert.equal(v.error, undefined); assert.equal(v.sas, undefined);
  assert.equal(destroyed, 1);
  h.api.end('清理');
});

test('F2 旧连接晚到的普通消息(code)也不写进新会话', async () => {
  const h = supportHarness();
  await h.api.start('ws://a.test/bm-relay');
  const old = h.WS.all[0];
  h.api.end('取消'); await h.api.start('ws://b.test/bm-relay');
  await old.onmessage({ data: JSON.stringify({ t: 'code', code: '999999' }) });
  assert.equal(h.api.view().code, undefined);
  h.api.end('清理');
});

// expose.mjs 里的真实函数放进 VM, 网关 / socket 用 mock(不碰真实路由器)
const exposeSrc = src('./expose.mjs');

test('F4 SSDP socket 出错后, 旧的超时回调再触发也不会二次 close 抛错(codex probe)', async () => {
  const ssdp = exposeSrc.slice(exposeSrc.indexOf('function ssdp('), exposeSrc.indexOf('export async function igd('));
  let timeout, cleared = 0;
  class UDP extends EventEmitter { closed = 0; bind() {} close() { if (this.closed++) throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' }); } }
  const udp = new UDP();
  const ctx = { dgram: { createSocket: () => udp }, setTimeout: (fn) => { timeout = fn; return 1; }, clearTimeout: () => { cleared++; } };
  vm.createContext(ctx); vm.runInContext(ssdp, ctx);
  const p = ctx.ssdp();
  udp.emit('error', new Error('boom'));
  assert.equal((await p).length, 0);
  assert.doesNotThrow(() => timeout(), '定时器即使没被清掉, 再触发也是空操作');
  assert.equal(udp.closed, 1); assert.equal(cleared, 1);
});

function exposeHarness() {
  const ef = exposeSrc.slice(exposeSrc.indexOf('export async function expose('), exposeSrc.indexOf('// 中继应该')).replace('export async function', 'async function');
  const h = { mapped: false, adds: 0, dels: 0, pending: [], renew: null };
  const ctx = { DESC: 'x', gateway: () => 'gw', lanIp: () => '192.0.2.1', randPort: () => 50000, pmpExternalIp: async () => '203.0.113.1',
    setInterval: (fn) => { h.renew = fn; return { unref() {} }; }, clearInterval: () => {},
    pmpMap: async (g, i, e, life) => {
      if (!life) { h.dels++; h.mapped = false; return {}; }
      if (++h.adds === 1) { h.mapped = true; return { external: 50000, lifetime: 600 }; }
      return new Promise((r) => h.pending.push(() => { h.mapped = true; r({ external: 50000, lifetime: 600 }); }));
    } };
  vm.createContext(ctx); vm.runInContext(ef, ctx);
  h.expose = ctx.expose;
  return h;
}

test('F3 续租在途时 close 删除, 续租随后才成功 → 补删, 映射不残留(codex probe)', async () => {
  const h = exposeHarness();
  const m = await h.expose({ method: 'natpmp', internalPort: 40000 });
  h.renew(); await m.close();
  assert.equal(h.mapped, false);
  h.pending.shift()(); await tick();
  assert.equal(h.mapped, false, '晚到的续租被补删'); assert.equal(h.dels, 2);
});

test('F3 续租串行: 上一次没回来不发下一次; close 之后不再续租', async () => {
  const h = exposeHarness();
  const m = await h.expose({ method: 'natpmp', internalPort: 40000 });
  h.renew(); h.renew(); h.renew();
  assert.equal(h.adds, 2, '只有一次续租在途');
  h.pending.shift()(); await tick();
  assert.equal(h.dels, 0, '没关闭时续租成功不删');
  await m.close(); h.renew();
  assert.equal(h.adds, 2, 'close 后不再续租');
});
