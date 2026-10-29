// 授权数据层(spec §6.2/§6.3/§12.3): grant 签发/校验、授权申请审批、站点策略
import crypto from 'node:crypto';
import { SCOPES, TOOL_SCOPES, GUARD_MODES } from '../protocol/index.mjs';
import { SITE_DEFAULTS } from './site-defaults.mjs';

export const AUTHZ_ERR = {
  NO_GRANT: 'NO_GRANT',               // 没有任何有效 grant
  SCOPE_DENIED: 'SCOPE_DENIED',       // 有 grant 但不含该 scope
  GRANT_EXPIRED: 'GRANT_EXPIRED',     // 含该 scope 的 grant 都到期了
  OUTSIDE_SCHEDULE: 'OUTSIDE_SCHEDULE', // 都不在时间窗口内
  SITE_DENIED: 'SITE_DENIED',         // 站点 deny
  SITE_READ_ONLY: 'SITE_READ_ONLY',   // 站点只读, 拒绝非 read 操作
};

const POLICIES = ['allow', 'read_only', 'deny'];
const VALIDITY_TYPES = ['temporary', 'period', 'schedule', 'standing'];
const REQ_TIMEOUT_MS = 10 * 60 * 1000; // 申请超过 10 分钟没人处理 → expired

let db;

// —— controller: { kind: 'local'|'tailnet'|'relay', device, agent } ——
export function parseController(str) {
  if (typeof str !== 'string' || !str) throw new Error(`controller 不能为空: ${str}`);
  if (str.startsWith('tailnet:')) {
    const rest = str.slice('tailnet:'.length);
    const i = rest.indexOf(':');
    if (i <= 0) throw new Error(`tailnet controller 格式应为 tailnet:<StableID>:<agent>: ${str}`);
    return { kind: 'tailnet', device: rest.slice(0, i), agent: rest.slice(i + 1) };
  }
  if (str.startsWith('relay:')) {
    const sid = str.slice('relay:'.length);
    if (!sid) throw new Error(`relay controller 缺会话 id: ${str}`);
    return { kind: 'relay', device: sid, agent: '*' };
  }
  return { kind: 'local', device: 'local', agent: str };
}

function normController(c) {
  if (typeof c === 'string') return parseController(c);
  if (!c || !c.kind || !c.device || !c.agent) throw new Error('controller 必须是 { kind, device, agent } 或字符串');
  return c;
}

function rid(prefix) { return prefix + crypto.randomBytes(6).toString('hex'); } // g_/r_ + 随机 12 位

// —— spec 校验: 哪一项不对写进 Error 消息 ——
function validateSpec(spec) {
  const errs = [];
  if (!Array.isArray(spec.scopes) || spec.scopes.length === 0) errs.push('scopes 必须是非空数组');
  else for (const s of spec.scopes) if (!(s in SCOPES)) errs.push(`scope 不存在: ${s}`);
  if (!VALIDITY_TYPES.includes(spec.validity_type)) errs.push(`validity_type 必须是 ${VALIDITY_TYPES.join('/')}: ${spec.validity_type}`);
  if (spec.approval && !['prompt', 'pre_approved'].includes(spec.approval)) errs.push(`approval 必须是 prompt/pre_approved: ${spec.approval}`);
  if (spec.guard != null && !GUARD_MODES.includes(spec.guard)) errs.push(`guard 必须是 ${GUARD_MODES.join('/')}: ${spec.guard}`);
  if (Array.isArray(spec.site_overrides)) {
    for (const o of spec.site_overrides) {
      if (!o || typeof o.pattern !== 'string' || !POLICIES.includes(o.policy)) errs.push(`site_overrides 元素应为 { pattern, policy: ${POLICIES.join('/')} }: ${JSON.stringify(o)}`);
    }
  } else if (spec.site_overrides != null) errs.push('site_overrides 应为数组');
  if (errs.length) throw new Error(errs.join('; '));
  // 时效参数
  if (spec.validity_type === 'period') {
    if (!spec.expires_at || Number.isNaN(new Date(spec.expires_at).getTime())) errs.push('period 必须提供可解析的 expires_at');
  }
  if (spec.validity_type === 'temporary' && !spec.session_id) errs.push('temporary 必须提供 session_id');
  if (spec.validity_type === 'schedule') {
    const s = spec.schedule;
    if (!s || typeof s !== 'object') errs.push('schedule 必须提供 schedule 对象');
    else {
      if (!Array.isArray(s.days) || !s.days.length || s.days.some((d) => d < 1 || d > 7)) errs.push('schedule.days 应为 1-7 的非空数组(1=周一)');
      if (!/^\d{2}:\d{2}$/.test(s.start ?? '') || !/^\d{2}:\d{2}$/.test(s.end ?? '')) errs.push('schedule.start/end 应为 HH:MM');
      else if ([s.start, s.end].some((x) => +x.slice(0, 2) > 23 || +x.slice(3) > 59)) errs.push('schedule.start/end 小时应为 00-23、分钟应为 00-59');
      else if (s.start === s.end) errs.push('schedule.start 与 end 相同, 窗口不明确(全天请用 standing / period)');
      if (!s.tz) errs.push('schedule.tz 必填');
      else { try { new Intl.DateTimeFormat('en-US', { timeZone: s.tz }); } catch { errs.push(`schedule.tz 不认识: ${s.tz}`); } }
    }
  }
  if (errs.length) throw new Error(errs.join('; '));
}

function parseHM(hm) { return parseInt(hm.slice(0, 2), 10) * 60 + parseInt(hm.slice(3, 5), 10); }

// schedule 窗口判定: 按 tz 取当地星期/时分。end < start 表示跨夜, 窗口归属开始那天:
// days=[1] 22:00–02:00 = 周一 22:00 到周二 02:00(周一 01:00 属于周日晚的窗口)
function inSchedule(sch, now) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23', timeZone: sch.tz }).formatToParts(now)) parts[p.type] = p.value;
  const dayMap = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = dayMap[parts.weekday], prev = day === 1 ? 7 : day - 1;
  const mins = parseInt(parts.hour, 10) * 60 + parseInt(parts.minute, 10);
  const start = parseHM(sch.start), end = parseHM(sch.end);
  if (start < end) return sch.days.includes(day) && mins >= start && mins < end;
  return (sch.days.includes(day) && mins >= start) || (sch.days.includes(prev) && mins < end);
}

// —— 建表 + 默认站点规则(幂等) ——
export function openAuthz(d) {
  db = d;
  db.exec(`CREATE TABLE IF NOT EXISTS grants (
    grant_id TEXT PRIMARY KEY, host_node TEXT NOT NULL DEFAULT 'local',
    controller_kind TEXT NOT NULL, controller_device TEXT NOT NULL, controller_agent TEXT NOT NULL,
    scopes TEXT NOT NULL, validity_type TEXT NOT NULL, expires_at TEXT, schedule TEXT, session_id TEXT,
    approval TEXT NOT NULL DEFAULT 'prompt', site_overrides TEXT,
    created_by TEXT, created_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, note TEXT)`);
  // M7: 这条授权下的默认防干扰模式(空 = 跟随宿主设置)
  if (!db.prepare('PRAGMA table_info(grants)').all().some((c) => c.name === 'guard')) db.exec('ALTER TABLE grants ADD COLUMN guard TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS grant_requests (
    id TEXT PRIMARY KEY, controller_kind TEXT NOT NULL, controller_device TEXT NOT NULL, controller_agent TEXT NOT NULL,
    scopes TEXT NOT NULL, validity_type TEXT NOT NULL, expires_at TEXT, schedule TEXT, reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
    decided_at TEXT, decided_by TEXT, grant_id TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS site_rules (
    id INTEGER PRIMARY KEY, pattern TEXT NOT NULL, policy TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user', note TEXT, created_at TEXT NOT NULL)`);
  const ins = db.prepare(`INSERT INTO site_rules (pattern, policy, source, note, created_at)
    SELECT ?, ?, 'default', ?, ? WHERE NOT EXISTS (SELECT 1 FROM site_rules WHERE pattern = ?)`);
  for (const r of SITE_DEFAULTS) ins.run(r.pattern, r.policy, r.note, new Date().toISOString(), r.pattern);
  // 迁移: 旧版本写入、现已不在通用默认里的规则(如地区性银行, 现改为预设)不删, 改记为 legacy 继续生效;
  // 删掉它是放宽, 要用户自己 site-rm(会弹确认)
  const keep = new Set(SITE_DEFAULTS.map((r) => r.pattern));
  for (const r of db.prepare(`SELECT id, pattern FROM site_rules WHERE source = 'default'`).all()) if (!keep.has(r.pattern)) db.prepare("UPDATE site_rules SET source = 'legacy' WHERE id = ?").run(r.id);
  return az;
}

// —— grant 生命周期 ——
function createGrant(spec) {
  validateSpec(spec);
  const c = normController(spec.controller);
  const id = rid('g_');
  db.prepare(`INSERT INTO grants (grant_id, host_node, controller_kind, controller_device, controller_agent,
    scopes, validity_type, expires_at, schedule, session_id, approval, site_overrides, created_by, created_at, note, guard)
    VALUES (?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, c.kind, c.device, c.agent, JSON.stringify(spec.scopes), spec.validity_type,
    spec.expires_at ?? null, spec.schedule ? JSON.stringify(spec.schedule) : null, spec.session_id ?? null,
    spec.approval ?? 'prompt', spec.site_overrides ? JSON.stringify(spec.site_overrides) : null,
    spec.created_by ?? null, new Date().toISOString(), spec.note ?? null, spec.guard ?? null);
  return getGrant(id);
}

function getGrant(id) { return db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(id); }

function revokeGrant(grantId, reason, by) {
  // by 只进审计日志(audit.mjs), 表里没有 revoked_by 列
  const r = db.prepare(`UPDATE grants SET revoked_at = ?, revoke_reason = ? WHERE grant_id = ? AND revoked_at IS NULL`)
    .run(new Date().toISOString(), reason ?? null, grantId);
  if (!r.changes) throw new Error(`grant 不存在或已撤销: ${grantId}`);
}

// daemon 启动时: 上一个进程的会话都不在了, 遗留的 temporary 授权一律失效(会话 ID 带进程随机前缀, 这里是兜底)
function revokeAllTemporary(reason = 'daemon_restart') {
  return Number(db.prepare(`UPDATE grants SET revoked_at = ?, revoke_reason = ? WHERE validity_type = 'temporary' AND revoked_at IS NULL`).run(new Date().toISOString(), reason).changes);
}

// 会话结束: 绑这个会话的 temporary grant 全部失效
// 返回失效的条数(daemon 据此决定要不要记审计)
function endSession(sessionId) {
  return Number(db.prepare(`UPDATE grants SET revoked_at = ?, revoke_reason = 'session_ended'
    WHERE validity_type = 'temporary' AND session_id = ? AND revoked_at IS NULL`).run(new Date().toISOString(), sessionId).changes);
}

function listGrants({ includeRevoked = false } = {}) {
  return db.prepare(includeRevoked ? 'SELECT * FROM grants' : 'SELECT * FROM grants WHERE revoked_at IS NULL').all();
}

// —— 授权申请(申请超过 10 分钟没人处理 → expired, 查询时惰性处理) ——
function expireRequests() {
  db.prepare(`UPDATE grant_requests SET status = 'expired'
    WHERE status = 'pending' AND created_at < ?`).run(new Date(Date.now() - REQ_TIMEOUT_MS).toISOString());
}

function requestGrant(spec) {
  validateSpec(spec); // 申请内容与 grant 同一套合法性校验, 防批准时才发现不合法
  const c = normController(spec.controller);
  const id = rid('r_');
  db.prepare(`INSERT INTO grant_requests (id, controller_kind, controller_device, controller_agent,
    scopes, validity_type, expires_at, schedule, reason, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
    id, c.kind, c.device, c.agent, JSON.stringify(spec.scopes), spec.validity_type,
    spec.expires_at ?? null, spec.schedule ? JSON.stringify(spec.schedule) : null,
    spec.reason ?? null, new Date().toISOString());
  return db.prepare('SELECT * FROM grant_requests WHERE id = ?').get(id);
}

function decideRequest(id, approve, by, overrides = {}) {
  expireRequests();
  const r = db.prepare('SELECT * FROM grant_requests WHERE id = ?').get(id);
  if (!r) throw new Error(`申请不存在: ${id}`);
  if (r.status !== 'pending') throw new Error(`申请已处理(${r.status}), 不能再决定: ${id}`);
  if (!approve) {
    db.prepare(`UPDATE grant_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ?`)
      .run(new Date().toISOString(), by ?? null, id);
    return { approved: false };
  }
  // 批准: 以申请内容为准, overrides 可覆盖任意字段(如收紧 scope / 改时效)
  const g = createGrant({
    controller: { kind: r.controller_kind, device: r.controller_device, agent: r.controller_agent },
    scopes: JSON.parse(r.scopes), validity_type: r.validity_type,
    expires_at: r.expires_at, schedule: r.schedule ? JSON.parse(r.schedule) : undefined,
    approval: 'pre_approved', created_by: by,
    ...overrides,
  });
  db.prepare(`UPDATE grant_requests SET status = 'approved', decided_at = ?, decided_by = ?, grant_id = ? WHERE id = ?`)
    .run(new Date().toISOString(), by ?? null, g.grant_id, id);
  return { approved: true, grant: g };
}

function listRequests({ status } = {}) {
  expireRequests();
  return status
    ? db.prepare('SELECT * FROM grant_requests WHERE status = ? ORDER BY created_at DESC').all(status)
    : db.prepare('SELECT * FROM grant_requests ORDER BY created_at DESC').all();
}

// —— 站点规则 ——
function addSiteRule({ pattern, policy, note } = {}) {
  if (!pattern || typeof pattern !== 'string') throw new Error(`pattern 不能为空`);
  if (!POLICIES.includes(policy)) throw new Error(`policy 必须是 ${POLICIES.join('/')}: ${policy}`);
  const r = db.prepare('INSERT INTO site_rules (pattern, policy, source, note, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(pattern, policy, 'user', note ?? null, new Date().toISOString());
  return { id: Number(r.lastInsertRowid), pattern, policy };
}

function removeSiteRule(id) {
  const r = db.prepare('DELETE FROM site_rules WHERE id = ? AND source != ?').run(id, 'default');
  if (!r.changes) throw new Error(`规则不存在或为默认规则(默认规则不可删): ${id}`);
}

function listSiteRules() { return db.prepare('SELECT * FROM site_rules ORDER BY id').all(); }

// 规范化: 主机转 IDNA(punycode)小写、去掉末尾的点; 路径里非保留字符的百分号编码解开(%73 → s)。规则和 URL 两侧都过一遍
export function normHost(h) {
  const base = String(h).toLowerCase().replace(/\.+$/, '');
  try { return new URL(`https://${base}/`).hostname.replace(/\.+$/, ''); } catch { return base; }
}
export const normPath = (p) => String(p).replace(/%([0-9a-f]{2})/gi, (m, hex) => { const c = String.fromCharCode(parseInt(hex, 16)); return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase(); });

// pattern 打分: 完整主机名(1000) > 通配(500+后缀长); 带路径再 +100+路径长。返回 -1 = 不匹配
function matchPattern(pattern, host, pathname) {
  let p = pattern, ppath = '';
  const slash = p.indexOf('/');
  if (slash >= 0) { ppath = normPath(p.slice(slash)); p = p.slice(0, slash); }
  p = p.startsWith('*.') ? `*.${normHost(p.slice(2))}` : normHost(p);
  let hostScore;
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    if (host !== base && !host.endsWith('.' + base)) return -1;
    hostScore = 500 + base.length;
  } else {
    if (host !== p) return -1;
    hostScore = 1000;
  }
  if (ppath) {
    if (!pathname.startsWith(ppath)) return -1;
    return hostScore + 100 + ppath.length;
  }
  return hostScore;
}

// 找 url 命中的最具体规则: 先 grant 的 site_overrides, 再全局 site_rules; 同分 override 赢
// extra: 假设再加上这些全局规则(wouldLoosen 模拟变更用)
function matchSite(url, overrides = [], extra = []) {
  let u; try { u = new URL(url); } catch { return null; }
  const host = normHost(u.hostname), pathname = normPath(u.pathname);
  let best = null;
  const consider = (pattern, policy, isOverride) => {
    const s = matchPattern(pattern, host, pathname);
    if (s < 0) return;
    const score = s + (isOverride ? 0.5 : 0);
    if (!best || score > best.score) best = { score, policy, pattern };
  };
  for (const o of overrides) consider(o.pattern, o.policy, true);
  for (const r of [...listSiteRules(), ...extra]) consider(r.pattern, r.policy, false);
  return best ? { policy: best.policy, pattern: best.pattern } : null;
}

// 规则「最具体者胜」而不是「最严者胜」, 所以新增一条 read_only / allow 可能盖掉更宽泛的 deny / read_only。
// 不取样(样本总能被构造的规则遮住), 按结构判断: 新规则与某条已有规则的覆盖范围有交集(主机模式交集 + 路径前缀交集),
// 在交集上新规则得分更高(会成为生效规则), 且比那条已有规则宽松 → 放宽, 要人确认。交集里可能还有第三条更具体的规则
// 挡着, 这里不管它: 宁可多弹确认。解析不了的 pattern 一律当有交集、当会生效
const STRICT = { deny: 3, read_only: 2, allow: 1 };
function parsePattern(pattern) {
  const slash = pattern.indexOf('/');
  const hostPart = slash >= 0 ? pattern.slice(0, slash) : pattern;
  const path = slash >= 0 ? normPath(pattern.slice(slash)) : '';
  const wild = hostPart.startsWith('*.');
  const raw = wild ? hostPart.slice(2) : hostPart;
  if (!raw || /[*:@\s\\?#]/.test(raw)) return null; // 端口 / 协议 / 中间的通配 / 凭据: normHost 会把它们规整成别的主机, 不算可解析
  const base = normHost(raw);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(base)) return null;
  return { wild, base, path, score: (wild ? 500 + base.length : 1000) + (path ? 100 + path.length : 0) }; // 与 matchPattern 的打分一致
}
const under = (h, base) => h === base || h.endsWith('.' + base);
function overlaps(a, b) {
  const host = !a.wild && !b.wild ? a.base === b.base
    : a.wild && b.wild ? under(a.base, b.base) || under(b.base, a.base)
    : a.wild ? under(b.base, a.base) : under(a.base, b.base);
  return host && (!a.path || !b.path || a.path.startsWith(b.path) || b.path.startsWith(a.path));
}
// 返回每一对「新规则压过的已有规则」: { pattern, after, by, before }
// 已有规则 = 全局规则 + 每条未撤销授权里的 site_overrides(授权内 deny 也会被更具体的全局规则冲掉, codex F1)
function wouldLoosen(rules) {
  const out = [];
  const existing = [...listSiteRules()];
  for (const g of listGrants()) for (const o of (g.site_overrides ? JSON.parse(g.site_overrides) : [])) existing.push({ pattern: o.pattern, policy: o.policy, grant: g.grant_id });
  for (const r of rules) {
    const n = parsePattern(String(r.pattern));
    for (const e of existing) {
      if (STRICT[r.policy] >= STRICT[e.policy]) continue;
      const x = parsePattern(e.pattern);
      if (n && x && (!overlaps(n, x) || n.score <= x.score)) continue; // 同分时已有规则先入者胜
      out.push({ pattern: r.pattern, after: r.policy, by: e.grant ? `${e.pattern}(授权 ${e.grant} 内)` : e.pattern, before: e.policy });
    }
  }
  return out;
}

// —— 核心判定 ——
function controllerMatches(g, c) {
  return g.controller_kind === c.kind && g.controller_device === c.device
    && (g.controller_agent === '*' || g.controller_agent === c.agent);
}

// 时效判定: 返回 true=有效 / 'expired' / 'outside'
function validityAt(g, now) {
  if (g.validity_type === 'period') {
    return new Date(g.expires_at).getTime() > now.getTime() ? true : 'expired';
  }
  if (g.validity_type === 'schedule') return inSchedule(JSON.parse(g.schedule), now) ? true : 'outside';
  return true; // temporary / standing 不看时间(temporary 靠 endSession 显式失效)
}

// controller 必须是规范字符串(由可信入口构造); 对象 / 数组等一律拒绝, 防止绕过入口检查冒充远端身份
// session: 调用方所在会话; temporary 授权只对它绑定的那个会话有效, 不传 session(如 HTTP 入口)一律不匹配 temporary
function check({ controller, tool, url, now = new Date(), session } = {}) {
  const scope = TOOL_SCOPES[tool];
  if (!scope) return { ok: false, code: 'BAD_ARGS', message: `未知工具: ${tool}` };
  if (typeof controller !== 'string') return { ok: false, code: 'BAD_ARGS', message: 'controller 必须是字符串' };
  const c = normController(controller);
  const candidates = listGrants().filter((g) => controllerMatches(g, c) && (g.validity_type !== 'temporary' || (session && g.session_id === session)));
  if (!candidates.length) {
    return { ok: false, code: 'NO_GRANT', message: `没有给 ${c.kind}:${c.device}/${c.agent} 的有效授权, 请用 mesh_request_grant 申请包含 ${scope} scope 的授权` };
  }
  const withScope = candidates.filter((g) => JSON.parse(g.scopes).includes(scope));
  if (!withScope.length) {
    const have = [...new Set(candidates.flatMap((g) => JSON.parse(g.scopes)))].join(', ');
    return { ok: false, code: 'SCOPE_DENIED', message: `当前授权不包含 ${scope} scope(现有: ${have || '无'}), 请申请包含 ${scope} 的授权` };
  }
  const okGrants = withScope.filter((g) => validityAt(g, now) === true);
  if (!okGrants.length) {
    // 失败原因分类: OUTSIDE_SCHEDULE 优先于 GRANT_EXPIRED
    const failures = withScope.map((g) => validityAt(g, now));
    if (failures.includes('outside')) {
      return { ok: false, code: 'OUTSIDE_SCHEDULE', message: `有包含 ${scope} 的授权但当前不在其时间窗口(schedule)内, 请宿主调整窗口或改用其他授权` };
    }
    return { ok: false, code: 'GRANT_EXPIRED', message: `包含 ${scope} 的授权已全部到期, 请重新申请` };
  }
  const grant = okGrants[0];
  // 站点策略: url 为空跳过
  if (url) {
    const overrides = grant.site_overrides ? JSON.parse(grant.site_overrides) : [];
    const hit = matchSite(url, overrides);
    if (hit) {
      if (hit.policy === 'deny') return { ok: false, code: 'SITE_DENIED', message: `站点 ${new URL(url).hostname} 命中 deny 规则(${hit.pattern}), 所有操作被禁止` };
      if (hit.policy === 'read_only' && scope !== 'read') return { ok: false, code: 'SITE_READ_ONLY', message: `站点 ${new URL(url).hostname} 为 read_only(${hit.pattern}), 仅允许读类操作, 请勿在此站点执行 ${scope}` };
    }
  }
  // 防干扰模式是界面偏好, 不影响放行: 优先取专门给这个 agent、写了 guard 的授权, 其次任何写了 guard 的
  const guard = (okGrants.find((g) => g.guard && g.controller_agent !== '*') || okGrants.find((g) => g.guard))?.guard || null;
  return { ok: true, grantId: grant.grant_id, scope, approval: grant.approval, guard };
}

// 站点预设(presets/*.json)与配置同步: 启用的预设补齐规则(source = preset:<名>), 没启用的预设规则删掉
// presets: { 名: [{ pattern, policy, note }] }; 返回 { added, removed }
function syncPresets(presets) {
  let added = 0, removed = 0;
  for (const r of db.prepare(`SELECT id, source FROM site_rules WHERE source LIKE 'preset:%'`).all()) {
    if (!presets[r.source.slice(7)]) { db.prepare('DELETE FROM site_rules WHERE id = ?').run(r.id); removed++; }
  }
  const has = db.prepare('SELECT 1 FROM site_rules WHERE source = ? AND pattern = ?');
  const ins = db.prepare('INSERT INTO site_rules (pattern, policy, source, note, created_at) VALUES (?, ?, ?, ?, ?)');
  for (const [name, rules] of Object.entries(presets)) {
    for (const r of rules) {
      if (!POLICIES.includes(r.policy)) throw new Error(`预设 ${name} 的 policy 非法: ${r.policy}`);
      if (!has.get(`preset:${name}`, r.pattern)) { ins.run(r.pattern, r.policy, `preset:${name}`, r.note ?? null, new Date().toISOString()); added++; }
    }
  }
  return { added, removed };
}

const az = { createGrant, revokeGrant, endSession, revokeAllTemporary, validateSpec, listGrants, requestGrant, decideRequest, listRequests,
  check, addSiteRule, removeSiteRule, listSiteRules, matchSite, wouldLoosen, parseController, syncPresets };
