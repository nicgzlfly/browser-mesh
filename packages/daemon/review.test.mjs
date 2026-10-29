// codex 主线审查(dfe95bb)的回归单测: B1 放宽判定 / B5 悬空链接 / #2 站点匹配规范化 / #3 跨夜 schedule / #4 NM 分片按字节 / #5 升级不删旧默认规则
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAuthz } from './authz.mjs';
import { allowedPath, fileWrite, fileRead } from './system.mjs';
import { toFrames, Reassembler, MAX_TO_EXT, NM_HARD_LIMIT } from '../protocol/index.mjs';

const fresh = () => openAuthz(new DatabaseSync(':memory:'));
const ok = (az, url, tool = 'get_text') => az.check({ controller: 'r', tool, url });

test('B1 新增更具体的 read_only 盖住 wildcard deny → 判为放宽; 收紧不算', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.test', policy: 'deny' });
  assert.equal(az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'read_only' }]).length, 1);
  assert.equal(az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'deny' }]).length, 0);
  assert.equal(az.wouldLoosen([{ pattern: 'other.test', policy: 'read_only' }]).length, 0);
  assert.equal(az.wouldLoosen([{ pattern: '*.example.test', policy: 'allow' }]).length, 0, '同一 pattern 先入者胜, 不生效');
  assert.equal(az.wouldLoosen([{ pattern: '*.sub.example.test', policy: 'allow' }]).length, 1);
  az.addSiteRule({ pattern: 'ro.test', policy: 'read_only' });
  assert.equal(az.wouldLoosen([{ pattern: 'ro.test/x', policy: 'allow' }]).length, 1);
  assert.equal(az.wouldLoosen([{ pattern: 'ro.test/x', policy: 'deny' }]).length, 0);
});

test('#2 站点匹配: 尾点 / 大小写 / IDN / 百分号编码的非保留字符都按同一主机路径处理', () => {
  const az = fresh();
  az.createGrant({ controller: 'r', scopes: ['read', 'act'], validity_type: 'standing', approval: 'pre_approved' });
  az.addSiteRule({ pattern: '*.example.test', policy: 'deny' });
  for (const u of ['https://example.test./', 'https://EXAMPLE.test/', 'https://a.example.test./x', 'https://user@example.test/']) assert.equal(ok(az, u).code, 'SITE_DENIED', u);
  az.addSiteRule({ pattern: 'bücher.example', policy: 'deny' });
  assert.equal(ok(az, 'https://bücher.example/').code, 'SITE_DENIED');
  assert.equal(ok(az, 'https://xn--bcher-kva.example/').code, 'SITE_DENIED');
  az.addSiteRule({ pattern: 'xn--mnchen-3ya.example', policy: 'deny' });
  assert.equal(ok(az, 'https://münchen.example/').code, 'SITE_DENIED');
  az.addSiteRule({ pattern: 'example.org/security', policy: 'deny' });
  for (const u of ['https://example.org/security', 'https://example.org/%73ecurity', 'https://example.org/security/x', 'https://EXAMPLE.org:443/security']) assert.equal(ok(az, u).code, 'SITE_DENIED', u);
  assert.equal(ok(az, 'https://example.org/securityx').ok, false, '前缀匹配沿用原语义: /security 开头即命中');
  assert.equal(ok(az, 'https://example.org/public').ok, true);
  az.addSiteRule({ pattern: 'EXAMPLE.net.', policy: 'deny' });
  assert.equal(ok(az, 'https://example.net/').code, 'SITE_DENIED', '规则侧也规范化');
});

test('#3 跨夜 schedule 归属开始那天: days=[1] 22:00–02:00 = 周一 22:00 到周二 02:00', () => {
  const az = fresh();
  az.createGrant({ controller: 'r', scopes: ['act'], validity_type: 'schedule', approval: 'pre_approved', schedule: { days: [1], start: '22:00', end: '02:00', tz: 'UTC' } });
  const at = (iso) => az.check({ controller: 'r', tool: 'click', now: new Date(iso) });
  assert.equal(at('2026-10-26T01:00:00Z').code, 'OUTSIDE_SCHEDULE', '周一 01:00 属于周日晚的窗口, 周日不在 days 里');
  assert.equal(at('2026-10-26T21:59:00Z').code, 'OUTSIDE_SCHEDULE');
  assert.equal(at('2026-10-26T22:00:00Z').ok, true, '周一 22:00 开始');
  assert.equal(at('2026-10-26T23:59:00Z').ok, true);
  assert.equal(at('2026-10-27T00:00:00Z').ok, true, '周二 00:00 仍属周一晚的窗口');
  assert.equal(at('2026-10-27T01:59:00Z').ok, true);
  assert.equal(at('2026-10-27T02:00:00Z').code, 'OUTSIDE_SCHEDULE', '结束时刻不含');
  assert.equal(at('2026-10-27T22:30:00Z').code, 'OUTSIDE_SCHEDULE', '周二晚不在');
  // 周日(7)跨到周一(1)
  const az2 = fresh();
  az2.createGrant({ controller: 'r', scopes: ['act'], validity_type: 'schedule', approval: 'pre_approved', schedule: { days: [7], start: '23:00', end: '01:00', tz: 'UTC' } });
  assert.equal(az2.check({ controller: 'r', tool: 'click', now: new Date('2026-10-26T00:30:00Z') }).ok, true, '周一 00:30 属于周日晚');
  // 不跨夜的窗口照旧
  const az3 = fresh();
  az3.createGrant({ controller: 'r', scopes: ['act'], validity_type: 'schedule', approval: 'pre_approved', schedule: { days: [1], start: '09:00', end: '18:00', tz: 'Asia/Shanghai' } });
  assert.equal(az3.check({ controller: 'r', tool: 'click', now: new Date('2026-10-26T01:00:00Z') }).ok, true, '上海周一 09:00');
  assert.equal(az3.check({ controller: 'r', tool: 'click', now: new Date('2026-10-26T10:00:00Z') }).code, 'OUTSIDE_SCHEDULE', '上海周一 18:00 结束');
});

test('#3 schedule 时间校验: 分钟 ≥ 60、开始 = 结束 都拒绝', () => {
  const az = fresh();
  const mk = (start, end) => () => az.createGrant({ controller: 'r', scopes: ['act'], validity_type: 'schedule', schedule: { days: [1], start, end, tz: 'UTC' } });
  assert.throws(mk('10:75', '11:00'), /分钟/);
  assert.throws(mk('24:00', '11:00'));
  assert.throws(mk('10:00', '10:00'), /相同/);
});

test('#4 NM 分片按最终 UTF-8 字节: 每帧都不超过上限, 重组后一致', () => {
  for (const text of ['中'.repeat(400000), '\\'.repeat(600000), '😀'.repeat(200000), 'a'.repeat(300000) + '中'.repeat(200000)]) {
    const msg = { type: 'call', id: 1, args: { text } };
    const frames = toFrames(msg, MAX_TO_EXT);
    const max = Math.max(...frames.map((f) => Buffer.byteLength(JSON.stringify(f))));
    assert.ok(max <= MAX_TO_EXT && max < NM_HARD_LIMIT, `${text.slice(0, 2)}… 最大帧 ${max}`);
    const rx = new Reassembler(); let out = null;
    for (const f of frames) out = rx.feed(JSON.parse(JSON.stringify(f)));
    assert.equal(out.args.text, text);
  }
});

test('#4 重组器拒绝离谱的 total / seq', () => {
  const rx = new Reassembler();
  assert.throws(() => rx.feed({ type: 'chunk', cid: 'a', seq: 0, total: 1e9, data: 'x' }));
  assert.throws(() => rx.feed({ type: 'chunk', cid: 'b', seq: 5, total: 2, data: 'x' }));
  assert.throws(() => rx.feed({ type: 'chunk', cid: 'c', seq: 0, total: 2, data: 5 }));
});

test('#5 升级: 旧版写入、已不在通用默认里的规则保留(改记为 legacy), 不静默删除', () => {
  const db = new DatabaseSync(':memory:');
  openAuthz(db);
  db.prepare("INSERT INTO site_rules (pattern, policy, source, note, created_at) VALUES ('*.oldbank.example', 'read_only', 'default', '旧版默认', '2026-01-01')").run();
  const az = openAuthz(db);
  const r = az.listSiteRules().find((x) => x.pattern === '*.oldbank.example');
  assert.ok(r, '仍然存在');
  assert.equal(r.policy, 'read_only');
  assert.equal(r.source, 'legacy');
  az.createGrant({ controller: 'r', scopes: ['read', 'act'], validity_type: 'standing', approval: 'pre_approved' });
  assert.equal(az.check({ controller: 'r', tool: 'click', url: 'https://www.oldbank.example/' }).code, 'SITE_READ_ONLY');
});

test('B5 写文件: 悬空链接 / 现存链接 / 目录链接都不能把文件写到白名单外', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-b5-')));
  const ok1 = path.join(root, 'allowed'); fs.mkdirSync(ok1);
  const outside = path.join(root, 'outside.txt'), outDir = path.join(root, 'outdir'); fs.mkdirSync(outDir);
  fs.symlinkSync(outside, path.join(ok1, 'dangling'));
  assert.throws(() => fileWrite(path.join(ok1, 'dangling'), [ok1], { content: 'x' }));
  assert.equal(fs.existsSync(outside), false, '悬空链接没有在白名单外创建文件');
  fs.writeFileSync(path.join(root, 'existing.txt'), 'keep');
  fs.symlinkSync(path.join(root, 'existing.txt'), path.join(ok1, 'live'));
  assert.throws(() => fileWrite(path.join(ok1, 'live'), [ok1], { content: 'x' }));
  assert.equal(fs.readFileSync(path.join(root, 'existing.txt'), 'utf8'), 'keep');
  fs.symlinkSync(outDir, path.join(ok1, 'dirlink'), 'dir');
  assert.throws(() => fileWrite(path.join(ok1, 'dirlink', 'f.txt'), [ok1], { content: 'x' }));
  assert.equal(fs.readdirSync(outDir).length, 0);
  assert.throws(() => fileRead(path.join(ok1, 'dangling'), [ok1]));
  fileWrite(path.join(ok1, 'real.txt'), [ok1], { content: '你好' });
  assert.equal(fileRead(path.join(ok1, 'real.txt'), [ok1]).text, '你好');
  fileWrite(path.join(ok1, 'real.txt'), [ok1], { content: '!', append: true });
  assert.equal(fs.readFileSync(path.join(ok1, 'real.txt'), 'utf8'), '你好!');
  fileWrite(path.join(ok1, 'real.txt'), [ok1], { content: 'z' });
  assert.equal(fs.readFileSync(path.join(ok1, 'real.txt'), 'utf8'), 'z', '覆盖写会截断');
  assert.ok(allowedPath);
  fs.rmSync(root, { recursive: true });
});

// —— 4a05b3e 复核(codex #65)补充 ——
import net from 'node:net';
import { lineConn, MAX_LINE } from './peer.mjs';

test('B1 补: 已有 wildcard 的路径级 deny, 新增精确主机 read_only 会盖住它 → 判为放宽', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.test/private', policy: 'deny' });
  const l = az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'read_only' }]);
  assert.ok(l.some((x) => x.by === '*.example.test/private'), JSON.stringify(l));
  assert.equal(az.wouldLoosen([{ pattern: 'secure.example.test', policy: 'deny' }]).length, 0);
  az.addSiteRule({ pattern: '*.d.test/a/b', policy: 'read_only' });
  assert.ok(az.wouldLoosen([{ pattern: 'x.d.test/a', policy: 'allow' }]).some((x) => x.by === '*.d.test/a/b'), '新规则路径是已有规则路径的前缀');
  assert.equal(az.wouldLoosen([{ pattern: 'x.d.test/zzz', policy: 'allow' }]).length, 0, '路径不相交不算');
});

// codex 复核 34a54b8 的反例: 取样法的两个样本主机都被已有精确规则遮住, 其余子域被无确认放宽
test('B1 三修: 新规则与已有规则覆盖范围有交集、会在交集上生效且更宽松 → 必须确认(不靠取样)', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.test', policy: 'deny' });
  az.addSiteRule({ pattern: 'sub.example.test', policy: 'allow' });
  az.addSiteRule({ pattern: 'bm-sample.sub.example.test', policy: 'allow' });
  const l = az.wouldLoosen([{ pattern: '*.sub.example.test', policy: 'read_only' }]);
  assert.ok(l.some((x) => x.by === '*.example.test' && x.before === 'deny' && x.after === 'read_only'), JSON.stringify(l));
  // 确认框要列出所有被它压过的已有规则: 再加一条更宽泛的 read_only, 新 allow 同时压过两条
  az.addSiteRule({ pattern: '*.test', policy: 'read_only' });
  const l2 = az.wouldLoosen([{ pattern: '*.sub.example.test', policy: 'allow' }]);
  assert.deepEqual([...new Set(l2.map((x) => x.by))].sort(), ['*.example.test', '*.test'], JSON.stringify(l2));
  // 被压过的已有规则比新规则更具体的不算(交集上已有规则仍生效)
  assert.ok(!l2.some((x) => x.by === 'sub.example.test' || x.by === 'bm-sample.sub.example.test'));
});

test('B1 三修: 预设版本 —— 启用的一组规则里任何一条放宽了已有规则都要确认', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.test', policy: 'deny' });
  az.addSiteRule({ pattern: 'sub.example.test', policy: 'allow' });
  az.addSiteRule({ pattern: 'bm-sample.sub.example.test', policy: 'allow' });
  const preset = [{ pattern: 'unrelated.test', policy: 'deny' }, { pattern: '*.sub.example.test', policy: 'read_only' }];
  const l = az.wouldLoosen(preset);
  assert.ok(l.some((x) => x.pattern === '*.sub.example.test' && x.by === '*.example.test'), JSON.stringify(l));
  assert.equal(az.wouldLoosen([{ pattern: 'unrelated.test', policy: 'deny' }, { pattern: '*.sub.example.test', policy: 'deny' }]).length, 0, '全是收紧 → 不确认');
});

test('B1 三修: 解析不了的 pattern 一律当有交集', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.test', policy: 'deny' });
  assert.ok(az.wouldLoosen([{ pattern: 'exa*mple.test', policy: 'read_only' }]).length > 0);
  assert.ok(az.wouldLoosen([{ pattern: 'https://a.example.test', policy: 'read_only' }]).length > 0);
});

// 本机起一对 TCP 连接, 服务端用 lineConn, 数一数 handler 收到几条
async function lineServer() {
  let calls = 0;
  const srv = net.createServer((s) => lineConn(s, () => { calls++; return { ok: true }; }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const send = (fn) => new Promise((resolve) => {
    const c = net.connect(srv.address().port, '127.0.0.1');
    let got = '';
    c.on('data', (d) => { got += d; if (got.includes('\n')) { c.destroy(); resolve({ closed: false, got }); } });
    c.on('error', () => {});
    c.on('close', () => resolve({ closed: true, got }));
    c.on('connect', () => fn(c));
    setTimeout(() => { c.destroy(); resolve({ closed: false, got }); }, 4000);
  });
  return { send, calls: () => calls, close: () => srv.close(), port: srv.address().port };
}
const writeChunks = (c, buf, size = 64 * 1024) => { let o = 0; const go = () => { while (o < buf.length) { const ok = c.write(buf.subarray(o, o + size)); o += size; if (!ok) return c.once('drain', go); } }; go(); };

test('B4 补: 超长的完整行(64KiB 分块送, 末尾带换行)→ 断开, handler 收不到', async () => {
  const S = await lineServer();
  const body = JSON.stringify({ id: 1, op: 'x', pad: 'a'.repeat(MAX_LINE) }) + '\n';
  const r = await S.send((c) => writeChunks(c, Buffer.from(body)));
  assert.equal(r.closed, true);
  assert.equal(S.calls(), 0);
  S.close();
});

test('B4 补: 按字节算 —— 12Mi 个汉字(36MiB)没有换行 → 断开', async () => {
  const S = await lineServer();
  const r = await S.send((c) => writeChunks(c, Buffer.from('中'.repeat(12 * 1024 * 1024))));
  assert.equal(r.closed, true);
  assert.equal(S.calls(), 0);
  S.close();
});

test('B4 补: 正常的多字节内容跨分块也能拼对', async () => {
  const S = await lineServer();
  const line = Buffer.from(JSON.stringify({ id: 7, op: 'x', text: '中文😀'.repeat(50000) }) + '\n');
  const r = await S.send((c) => { for (let o = 0; o < line.length; o += 1001) c.write(line.subarray(o, o + 1001)); });
  assert.equal(S.calls(), 1);
  assert.match(r.got, /"re":7/);
  S.close();
});

import { createRouter, MAX_BUFFERED } from './peer.mjs';

test('B4 补: 跨连接的缓冲总预算 —— 多条连接各压一个接近上限的半行, 超出总预算的被断开', async () => {
  const S = await lineServer();
  const per = 30 * 1024 * 1024, n = Math.ceil(MAX_BUFFERED / per) + 1;
  const socks = [];
  const results = await Promise.all(Array.from({ length: n }, () => new Promise((resolve) => {
    const c = net.connect(S.port, '127.0.0.1'); socks.push(c);
    c.on('error', () => {});
    c.on('close', () => resolve('closed'));
    c.on('connect', () => writeChunks(c, Buffer.alloc(per, 0x61)));
    setTimeout(() => resolve('open'), 3000);
  })));
  assert.ok(results.includes('closed'), results.join(','));
  assert.ok(results.includes('open'), '预算内的连接不受影响');
  for (const c of socks) c.destroy();
  S.close();
});

test('B3 补: 出站 abort —— 解析后、拨号前就停, 不建连接; 拨号期间停, 新建的连接丢掉', async () => {
  let conns = 0;
  const srv = net.createServer((s) => { conns++; lineConn(s, () => ({ ok: true, result: { text: 'x' } })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const router = createRouter({ extraPeers: () => [`127.0.0.1:${port}`], defaultPort: 47800, status: async () => ({ state: 'Running', self: { id: 'SELF', name: 'self', dns: 'self.example', ips: ['127.0.0.1'] }, peers: [] }) });
  const STOP = { ok: false, error: { code: 'STOPPED' } };
  let r = await router.call(`self:${port}`, 'tabs_list', {}, { agent: 'a', session: 's1', abort: () => STOP });
  assert.equal(r.error.code, 'STOPPED');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(conns, 0, '没有拨号');
  assert.equal(router.links.size, 0);
  let n = 0;
  r = await router.call(`self:${port}`, 'tabs_list', {}, { agent: 'a', session: 's2', abort: () => (n++ ? STOP : null) });
  assert.equal(r.error.code, 'STOPPED');
  assert.equal(router.links.size, 0, '拨号期间急停, 新连接没有留在缓存里');
  r = await router.call(`self:${port}`, 'tabs_list', {}, { agent: 'a', session: 's3' });
  assert.equal(r.ok, true, '正常调用照常');
  router.destroyAll(); srv.close();
});
