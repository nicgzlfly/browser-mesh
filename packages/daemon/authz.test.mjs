// authz.mjs 单元测试: node --test packages/daemon/authz.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { openAuthz, parseController, AUTHZ_ERR } from './authz.mjs';

// 每个用例新开内存库, 互不污染
function fresh() { return openAuthz(new DatabaseSync(':memory:')); }

// 2026-10-28 是周三; Asia/Shanghai = UTC+8 无夏令时, 固定 UTC 时间注入, 不依赖机器时区
const C = { kind: 'local', device: 'local', agent: 'cli' };

function grant(az, over = {}) {
  return az.createGrant({ controller: C, scopes: ['read', 'act'], validity_type: 'standing', ...over });
}

test('parseController: local / tailnet / relay', () => {
  assert.deepEqual(parseController('mcp-stdio:claude-code-e2e'), { kind: 'local', device: 'local', agent: 'mcp-stdio:claude-code-e2e' });
  assert.deepEqual(parseController('tailnet:node123:cli'), { kind: 'tailnet', device: 'node123', agent: 'cli' });
  assert.deepEqual(parseController('relay:rs_abc'), { kind: 'relay', device: 'rs_abc', agent: '*' });
});

test('1a 无 grant → NO_GRANT', () => {
  const az = fresh();
  const r = az.check({ controller: 'cli', tool: 'snapshot' });
  assert.equal(r.ok, false);
  assert.equal(r.code, AUTHZ_ERR.NO_GRANT);
});

test('1b 有 grant 但 scope 不对 → SCOPE_DENIED, message 列出现有 scope', () => {
  const az = fresh();
  grant(az, { scopes: ['read'] });
  const r = az.check({ controller: 'cli', tool: 'click' }); // click → act
  assert.equal(r.ok, false);
  assert.equal(r.code, AUTHZ_ERR.SCOPE_DENIED);
  assert.ok(r.message.includes('read'), r.message);
  assert.ok(r.message.includes('act'), r.message);
});

test('1c agent=* 匹配任意 agent; 别的设备/身份匹配不上', () => {
  const az = fresh();
  grant(az, { controller: { kind: 'local', device: 'local', agent: '*' } });
  assert.equal(az.check({ controller: '随便谁', tool: 'click' }).ok, true);
  // kind/device 不同 → 不匹配
  assert.equal(az.check({ controller: 'tailnet:node123:随便谁', tool: 'click' }).code, AUTHZ_ERR.NO_GRANT);
  // 对象形式的身份(可能绕过入口检查冒充别的设备)一律拒绝
  assert.equal(az.check({ controller: { kind: 'local', device: 'local', agent: '随便谁' }, tool: 'click' }).code, 'BAD_ARGS');
  assert.equal(az.check({ controller: { kind: 'tailnet', device: 'node123', agent: 'x' }, tool: 'click' }).code, 'BAD_ARGS');
  // 具名 agent 匹配不了别的 agent
  const az2 = fresh();
  grant(az2, { controller: { kind: 'local', device: 'local', agent: 'cli' } });
  assert.equal(az2.check({ controller: '别人', tool: 'click' }).code, AUTHZ_ERR.NO_GRANT);
});

test('2 period: 过期前通过, 过期后 GRANT_EXPIRED', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'period', expires_at: '2026-10-28T12:00:00Z' });
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T11:59:59Z') }).ok, true);
  const r = az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T12:00:01Z') });
  assert.equal(r.ok, false);
  assert.equal(r.code, AUTHZ_ERR.GRANT_EXPIRED);
});

test('3a schedule: Asia/Shanghai 窗口内通过, 窗口外 OUTSIDE_SCHEDULE', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'schedule',
    schedule: { days: [3], start: '09:00', end: '18:00', tz: 'Asia/Shanghai' } }); // 只周三
  // 周三 09:30 上海 = 01:30Z → 通过
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T01:30:00Z') }).ok, true);
  // 周三 18:00 上海 = 10:00Z → 窗口外(end 不含)
  const r = az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T10:00:00Z') });
  assert.equal(r.ok, false);
  assert.equal(r.code, AUTHZ_ERR.OUTSIDE_SCHEDULE);
  // 周四同一时刻也不行(days 只周三)
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-29T01:30:00Z') }).code, AUTHZ_ERR.OUTSIDE_SCHEDULE);
});

test('3b schedule 跨夜 22:00–06:00: 两边各测一次', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'schedule',
    schedule: { days: [3, 4], start: '22:00', end: '06:00', tz: 'Asia/Shanghai' } });
  // 周三 23:00 上海 = 15:00Z → 深夜段, 通过
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T15:00:00Z') }).ok, true);
  // 周四 05:00 上海 = 10-28 21:00Z → 清晨段, 通过
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T21:00:00Z') }).ok, true);
  // 周三 12:00 上海 = 04:00Z → 窗口外
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T04:00:00Z') }).code, AUTHZ_ERR.OUTSIDE_SCHEDULE);
});

test('4 temporary: endSession / revokeGrant 之后失效', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'temporary', session_id: 's1' });
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's1' }).ok, true);
  assert.equal(az.endSession('s1'), 1, 'endSession 返回失效条数');
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's1' }).code, AUTHZ_ERR.NO_GRANT);
  // 另一会话的 temporary 不受影响
  grant(az, { scopes: ['act'], validity_type: 'temporary', session_id: 's2' });
  assert.equal(az.endSession('s1'), 0); // 重复 end 不炸, 返回 0
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's2' }).ok, true);
  az.revokeGrant(az.listGrants()[0].grant_id, '测试撤销', 'tester');
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's2' }).code, AUTHZ_ERR.NO_GRANT);
  // revoke_reason 落库
  const row = az.listGrants({ includeRevoked: true }).find((g) => g.revoke_reason === '测试撤销');
  assert.ok(row, '撤销原因应落库');
});

test('5a 站点 deny: 所有工具都拒(含 read)', () => {
  const az = fresh();
  grant(az);
  az.addSiteRule({ pattern: '*.bank.example', policy: 'deny', note: '测试' });
  for (const tool of ['snapshot', 'click']) {
    const r = az.check({ controller: 'cli', tool, url: 'https://www.bank.example/landing' });
    assert.equal(r.ok, false);
    assert.equal(r.code, AUTHZ_ERR.SITE_DENIED, tool);
  }
});

test('5b 站点 read_only: 放行 read, 拒绝 act → SITE_READ_ONLY', () => {
  const az = fresh();
  grant(az);
  az.addSiteRule({ pattern: '*.ro.example', policy: 'read_only' });
  assert.equal(az.check({ controller: 'cli', tool: 'snapshot', url: 'https://a.ro.example/page' }).ok, true);
  const r = az.check({ controller: 'cli', tool: 'click', url: 'https://a.ro.example/page' });
  assert.equal(r.ok, false);
  assert.equal(r.code, AUTHZ_ERR.SITE_READ_ONLY);
});

test('5c 子域通配: *.example.com 命中深层子域, 但 example.org 不命中', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.com', policy: 'deny' });
  assert.equal(az.matchSite('https://a.b.example.com/x').policy, 'deny');
  assert.equal(az.matchSite('https://example.com/x').policy, 'deny'); // 通配含主机本身
  assert.equal(az.matchSite('https://example.org/x'), null);
});

test('5d 完整主机名规则覆盖通配规则; 长后缀通配覆盖短后缀通配', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.com', policy: 'read_only' });
  az.addSiteRule({ pattern: 'safe.example.com', policy: 'allow' }); // 完整主机名, 更具体
  assert.deepEqual(az.matchSite('https://safe.example.com/x'), { policy: 'allow', pattern: 'safe.example.com' });
  assert.deepEqual(az.matchSite('https://other.example.com/x'), { policy: 'read_only', pattern: '*.example.com' });
  // 后缀更长的通配更具体
  az.addSiteRule({ pattern: '*.deep.example.com', policy: 'allow' });
  assert.deepEqual(az.matchSite('https://a.deep.example.com/x'), { policy: 'allow', pattern: '*.deep.example.com' });
});

test('5e grant 的 site_overrides 覆盖全局规则', () => {
  const az = fresh();
  az.addSiteRule({ pattern: '*.example.com', policy: 'read_only' });
  grant(az, { site_overrides: [{ pattern: 'api.example.com', policy: 'allow' }] });
  // override 命中 api.example.com → 放行 act
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://api.example.com/v1' }).ok, true);
  // 其他子域仍走全局 read_only
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://other.example.com/' }).code, AUTHZ_ERR.SITE_READ_ONLY);
});

test('5f 带路径的规则只拦这个路径前缀', () => {
  const az = fresh();
  grant(az);
  // 默认规则里有 myaccount.google.com/security (read_only), 直接拿它当路径规则用
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://myaccount.google.com/security/challenge' }).code, AUTHZ_ERR.SITE_READ_ONLY);
  assert.equal(az.check({ controller: 'cli', tool: 'snapshot', url: 'https://myaccount.google.com/security' }).ok, true);
  // 同主机其他路径不受影响
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://myaccount.google.com/about' }).ok, true);
});

test('6a requestGrant → decideRequest 批准 → check 立刻通过', () => {
  const az = fresh();
  const req = az.requestGrant({ controller: C, scopes: ['act'], validity_type: 'standing', reason: '测试申请' });
  assert.equal(req.status, 'pending');
  const { approved, grant: g } = az.decideRequest(req.id, true, 'host-user');
  assert.equal(approved, true);
  assert.ok(g.grant_id.startsWith('g_'));
  const r = az.check({ controller: 'cli', tool: 'click' });
  assert.equal(r.ok, true);
  assert.equal(r.grantId, g.grant_id);
  // 回写
  const row = az.listRequests({ status: 'approved' })[0];
  assert.equal(row.grant_id, g.grant_id);
  assert.equal(row.decided_by, 'host-user');
});

test('6b decideRequest 拒绝: 不生成 grant, check 仍 NO_GRANT', () => {
  const az = fresh();
  const req = az.requestGrant({ controller: C, scopes: ['act'], validity_type: 'standing' });
  const out = az.decideRequest(req.id, false, 'host-user');
  assert.equal(out.approved, false);
  assert.equal(az.listGrants().length, 0);
  assert.equal(az.check({ controller: 'cli', tool: 'click' }).code, AUTHZ_ERR.NO_GRANT);
});

test('6c 申请超过 10 分钟没人处理 → expired(内存库拿不到底层连接改 created_at, 用临时文件库)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const f = path.join(os.tmpdir(), `authz-test-${Date.now()}.db`);
  const fdb = new DatabaseSync(f);
  const az = openAuthz(fdb);
  const req = az.requestGrant({ controller: C, scopes: ['act'], validity_type: 'standing' });
  // 把 created_at 回拨 11 分钟, 模拟无人处理超时
  const raw = new DatabaseSync(f);
  raw.prepare(`UPDATE grant_requests SET created_at = ? WHERE id = ?`).run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), req.id);
  raw.close();
  const rows = az.listRequests({ status: 'expired' });
  assert.ok(rows.some((r) => r.id === req.id), '过期申请应被惰性置为 expired');
  // 已过期申请不能再批
  assert.throws(() => az.decideRequest(req.id, true, 'host-user'), /expired/);
  fdb.close(); // Windows 上文件开着删不掉(EPERM)
  fs.rmSync(f, { force: true });
});

test('7 非法参数: 未知 scope / period 缺 expires_at / schedule 格式错, 都抛错', () => {
  const az = fresh();
  assert.throws(() => az.createGrant({ controller: C, scopes: ['nope'], validity_type: 'standing' }), /scope 不存在: nope/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'period' }), /period.*expires_at/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'schedule', schedule: { days: [9], start: '09:00', end: '18:00', tz: 'Asia/Shanghai' } }), /days/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'schedule', schedule: { days: [1], start: '9点', end: '18:00', tz: 'Asia/Shanghai' } }), /start\/end/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'schedule', schedule: { days: [1], start: '09:00', end: '18:00', tz: 'Mars/Olympus' } }), /tz/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'schedule' }), /schedule/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'temporary' }), /temporary.*session_id/);
  assert.throws(() => az.createGrant({ controller: C, scopes: ['act'], validity_type: 'nope' }), /validity_type/);
  assert.throws(() => az.createGrant({ controller: null, scopes: ['act'], validity_type: 'standing' }), /controller/);
});

test('8 默认规则幂等 + 只含通用类别(密码管理器), 地区性银行默认不拦', () => {
  const db = new DatabaseSync(':memory:');
  const az = openAuthz(db);
  const n1 = az.listSiteRules().length;
  assert.ok(n1 > 0);
  openAuthz(db); // 再跑一次, 条数不变
  assert.equal(az.listSiteRules().length, n1);
  assert.deepEqual(az.matchSite('https://vault.bitwarden.com/'), { policy: 'read_only', pattern: '*.bitwarden.com' });
  assert.equal(az.matchSite('https://mybank.icbc.com.cn/'), null);
  // 默认规则不可删
  const bw = az.listSiteRules().find((r) => r.pattern === '*.bitwarden.com');
  assert.throws(() => az.removeSiteRule(bw.id), /默认规则/);
});

test('8d 全部内置预设: 都能同步, 每条规则对应的网址都变成只读(可读不可点)', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = new URL('./presets/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const p = JSON.parse(readFileSync(new URL(f, dir)));
    assert.equal(`${p.name}.json`, f, `${f} 的 name 要和文件名一致`);
    assert.ok(p.description && p.rules.length > 0, f);
    const az = fresh();
    grant(az);
    assert.deepEqual(az.syncPresets({ [p.name]: p.rules }), { added: p.rules.length, removed: 0 }, f);
    for (const r of p.rules) {
      assert.equal(r.policy, 'read_only', `${f} ${r.pattern}`);
      const url = `https://${r.pattern.replace(/^\*\./, 'www.')}${r.pattern.includes('/') ? '' : '/'}`;
      assert.equal(az.check({ controller: 'cli', tool: 'click', url }).code, AUTHZ_ERR.SITE_READ_ONLY, `${f}: ${url}`);
      assert.equal(az.check({ controller: 'cli', tool: 'snapshot', url }).ok, true, `${f}: ${url}`);
    }
  }
});

test('8b 预设: 启用后生效, 再同步幂等, 停用后规则删除', () => {
  const az = fresh();
  grant(az);
  const banks = JSON.parse(readFileSync(new URL('./presets/cn-banks.json', import.meta.url))).rules;
  assert.deepEqual(az.syncPresets({ 'cn-banks': banks }), { added: banks.length, removed: 0 });
  assert.deepEqual(az.syncPresets({ 'cn-banks': banks }), { added: 0, removed: 0 });
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://mybank.icbc.com.cn/' }).code, AUTHZ_ERR.SITE_READ_ONLY);
  assert.equal(az.check({ controller: 'cli', tool: 'snapshot', url: 'https://mybank.icbc.com.cn/' }).ok, true);
  assert.deepEqual(az.syncPresets({}), { added: 0, removed: banks.length });
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://mybank.icbc.com.cn/' }).ok, true);
});

test('8c 迁移: 旧版写入、已不在通用默认里的 default 规则改记为 legacy 继续生效(删除是放宽, 要用户确认), 用户规则保留', () => {
  const db = new DatabaseSync(':memory:');
  const az = openAuthz(db);
  db.prepare(`INSERT INTO site_rules (pattern, policy, source, note, created_at) VALUES ('*.oldbank.example', 'read_only', 'default', 'old', '2026-01-01')`).run();
  az.addSiteRule({ pattern: 'mine.example', policy: 'deny' });
  openAuthz(db);
  assert.equal(az.matchSite('https://x.oldbank.example/').policy, 'read_only');
  assert.equal(az.listSiteRules().find((r) => r.pattern === '*.oldbank.example').source, 'legacy');
  assert.equal(az.matchSite('https://mine.example/').policy, 'deny');
});

test('check: 未知工具 → BAD_ARGS; url 为空跳过站点检查', () => {
  const az = fresh();
  grant(az);
  assert.deepEqual(az.check({ controller: 'cli', tool: 'no_such_tool' }), { ok: false, code: 'BAD_ARGS', message: '未知工具: no_such_tool' });
  assert.equal(az.check({ controller: 'cli', tool: 'click' }).ok, true); // 无 url, 不查站点
});

test('check 通过返回 grantId/scope/approval', () => {
  const az = fresh();
  const g = grant(az, { approval: 'pre_approved', scopes: ['read', 'act'] });
  const r = az.check({ controller: 'cli', tool: 'click', url: 'https://ordinary.example.org/' });
  assert.deepEqual(r, { ok: true, grantId: g.grant_id, scope: 'act', approval: 'pre_approved', guard: null });
});

test('M7 grant 可指定防干扰模式 guard; 非法值拒绝', () => {
  const az = fresh();
  const g = grant(az, { approval: 'pre_approved', scopes: ['read', 'act'], guard: 'lock' });
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://ordinary.example.org/' }).guard, 'lock');
  assert.equal(g.guard, 'lock');
  assert.throws(() => grant(az, { scopes: ['read'], guard: 'freeze' }), /guard 必须是/);
});

test('9a 失败原因并存时按 SCOPE_DENIED > OUTSIDE_SCHEDULE > GRANT_EXPIRED 报最贴切的', () => {
  // 一个含 act 但过期(period), 一个含 act 但出窗(schedule) → 报 OUTSIDE_SCHEDULE
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'period', expires_at: '2026-01-01T00:00:00Z' });
  grant(az, { scopes: ['act'], validity_type: 'schedule', schedule: { days: [3], start: '09:00', end: '10:00', tz: 'Asia/Shanghai' } });
  assert.equal(az.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T12:00:00Z') }).code, AUTHZ_ERR.OUTSIDE_SCHEDULE);
  // 只剩过期的那条 → GRANT_EXPIRED
  const az2 = fresh();
  grant(az2, { scopes: ['act'], validity_type: 'period', expires_at: '2026-01-01T00:00:00Z' });
  assert.equal(az2.check({ controller: 'cli', tool: 'click', now: new Date('2026-10-28T12:00:00Z') }).code, AUTHZ_ERR.GRANT_EXPIRED);
  // 有条不含 act 的有效 grant + 有条含 act 但过期的 → 报 GRANT_EXPIRED 而非 SCOPE_DENIED:
  // 按任务书字面条件, "都不含该 scope"不成立(存在含 act 的 grant, 只是过期), 过期是更贴切的原因
  const az3 = fresh();
  grant(az3, { scopes: ['read'] });
  grant(az3, { scopes: ['act'], validity_type: 'period', expires_at: '2026-01-01T00:00:00Z' });
  assert.equal(az3.check({ controller: 'cli', tool: 'click' }).code, AUTHZ_ERR.GRANT_EXPIRED);
});

test('9b decideRequest 的 overrides 能收紧 scope / 改时效', () => {
  const az = fresh();
  const req = az.requestGrant({ controller: C, scopes: ['read', 'act'], validity_type: 'standing' });
  const { grant: g } = az.decideRequest(req.id, true, 'host-user', { scopes: ['read'] });
  assert.deepEqual(JSON.parse(g.scopes), ['read']);
  assert.equal(az.check({ controller: 'cli', tool: 'snapshot' }).ok, true);
  assert.equal(az.check({ controller: 'cli', tool: 'click' }).code, AUTHZ_ERR.SCOPE_DENIED);
});

test('9c 同分时 grant 的 site_overrides 赢全局规则', () => {
  const az = fresh();
  az.addSiteRule({ pattern: 'api.example.com', policy: 'deny' });
  grant(az, { site_overrides: [{ pattern: 'api.example.com', policy: 'allow' }] });
  assert.equal(az.check({ controller: 'cli', tool: 'click', url: 'https://api.example.com/x' }).ok, true);
});

test('4b temporary 只属于绑定的会话: 同一 controller 换个 session → 不匹配', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'temporary', session_id: 's1' });
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's1' }).ok, true);
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's2' }).code, AUTHZ_ERR.NO_GRANT);
  // 同时有别的非 temporary grant 时, 换会话按既有优先级报 SCOPE_DENIED
  grant(az, { scopes: ['read'] });
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's2' }).code, AUTHZ_ERR.SCOPE_DENIED);
});

test('4c 不传 session(如 HTTP 入口) → 不匹配任何 temporary', () => {
  const az = fresh();
  grant(az, { scopes: ['act'], validity_type: 'temporary', session_id: 's1' });
  assert.equal(az.check({ controller: 'cli', tool: 'click' }).code, AUTHZ_ERR.NO_GRANT);
  // standing 不受影响
  grant(az, { scopes: ['act'] });
  assert.equal(az.check({ controller: 'cli', tool: 'click' }).ok, true);
});

test('4d decideRequest 批准 temporary 申请时经 overrides 绑定会话', () => {
  const az = fresh();
  const r = az.requestGrant({ controller: C, scopes: ['act'], validity_type: 'temporary', session_id: 's9' });
  const d = az.decideRequest(r.id, true, 'tester', { session_id: 's9' });
  assert.equal(d.grant.session_id, 's9');
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's9' }).ok, true);
  assert.equal(az.check({ controller: 'cli', tool: 'click', session: 's8' }).code, AUTHZ_ERR.NO_GRANT);
});
