// M3 授权 e2e: scope 拦截 / 申请 → 弹出页审批 / temporary 随会话失效 / approval=prompt 会话批准 / 撤销 / 站点策略 / 身份冒充 / 审计 grant_id
// 每个「会话」是一条独立的 ctl 连接(一个 Claude Code 进程对应一条); 「宿主点批准」经 dev-chrome 的 pipe.sock 在弹出页上派发真实点击
import net from 'node:net';
import { CTL_SOCK } from '../packages/daemon/config.mjs';
import { extensionId } from '../packages/daemon/extsync.mjs';

const EXT = extensionId();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };

function session() {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, tool: (name, args = {}, controller = 'e2e-authz') => req({ op: 'tool', name, args, controller }), close: () => new Promise((r) => { c.on('close', r); c.end(); }) };
}
const code = (r) => (r.ok ? 'OK' : r.error.code);

const pipe = net.connect(new URL('../.dev-run/pipe.sock', import.meta.url).pathname);
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { pw.shift()(JSON.parse(pb.slice(0, i))); pb = pb.slice(i + 1); } });
const cdp = (method, params, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });
async function popupApprove(reqId) {
  // 宿主打开弹出页, 点那条申请的「批准」(真实点击, 坐标从 DOM 量)
  await cdp('Target.createTarget', { url: `chrome-extension://${EXT}/popup.html` }); await sleep(1800);
  const { result: { targetInfos } } = await cdp('Target.getTargets');
  const t = targetInfos.find((x) => x.url.includes('popup.html'));
  const s = (await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
  const pos = (await cdp('Runtime.evaluate', { expression: `(() => { const b = document.querySelector('li[data-id="${reqId}"] button[data-act="approve"]'); if (!b) return null; const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`, returnByValue: true }, s)).result.result.value;
  if (pos) {
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos[0], y: pos[1], button: 'left', clickCount: 1, buttons: 1 }, s);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos[0], y: pos[1], button: 'left', clickCount: 1 }, s);
  }
  await sleep(500);
  await cdp('Target.closeTarget', { targetId: t.targetId });
  return !!pos;
}

const admin = session();
await admin.req({ op: 'resume', by: 'e2e' });
// 先清掉上一轮(可能中途失败)留下的测试授权和站点规则, 否则会互相污染
{
  const g = (await admin.req({ op: 'grants' })).result;
  for (const x of g.grants.filter((x) => /^e2e/.test(x.controller_agent))) await admin.req({ op: 'revoke', target: x.grant_id, reason: 'e2e 清理残留', by: 'e2e' });
  for (const x of g.sites.filter((x) => x.source === 'user' && x.note === 'e2e')) await admin.req({ op: 'site_rm', target: x.id });
}

console.log('== 1. 未授权 scope 被拒(spec M3 验收)');
const A = session();
let r = await A.tool('browser_status');
expect('browser_status(browser_admin) 无授权 → SCOPE_DENIED', code(r) === 'SCOPE_DENIED', r.error?.message);
r = await A.tool('tabs_list');
expect('tabs_list(read) 有默认授权 → 通过', r.ok);
r = await A.tool('browser_status', {}, 'tailnet:FAKE123:x');
expect('ctl 冒充 tailnet 设备 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');

console.log('== 2. 申请 temporary 授权 → 宿主在弹出页批准 → 本会话可用');
const asking = A.tool('mesh_request_grant', { scopes: ['browser_admin'], validity_type: 'temporary', reason: 'e2e: 要查浏览器状态', wait_seconds: 30 });
await sleep(800);
const pend = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.includes('e2e-authz'));
expect('申请出现在待审批列表', !!pend, pend && `${pend.id} [${pend.scopes}] ${pend.validity}`);
expect('弹出页里找到这条申请并点了批准', pend && await popupApprove(pend.id));
r = await asking;
expect('mesh_request_grant 返回已批准', r.ok && r.result.text.startsWith('已批准'), r.ok ? r.result.text.split('\n')[0] : r.error.message);
r = await A.tool('browser_status');
expect('同一会话 browser_status → 通过', r.ok);
const B = session();
r = await B.tool('browser_status');
expect('另一个会话(同名 agent)browser_status → 仍被拒(temporary 只属于申请的会话)', code(r) === 'SCOPE_DENIED');
await A.close(); await sleep(300);
const C = session();
r = await C.tool('browser_status');
expect('申请会话断开后, temporary 授权失效 → SCOPE_DENIED', code(r) === 'SCOPE_DENIED');
const ended = (await admin.req({ op: 'grants', all: true })).result.grants.filter((g) => g.revoke_reason === 'session_ended').length;
expect('授权库里该 grant 记为 session_ended', ended >= 1);

console.log('== 3. approval=prompt: 每个会话首次使用要宿主批准');
const pg = (await admin.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-prompt', scopes: ['browser_admin'], validity_type: 'standing', approval: 'prompt' } })).result;
r = await C.tool('browser_status', {}, 'e2e-prompt');
expect('首次使用 → APPROVAL_PENDING', code(r) === 'APPROVAL_PENDING', r.error?.message.slice(0, 60));
const sid = r.error?.message.match(/申请 (s_\w+)/)?.[1];
await admin.req({ op: 'decide', target: sid, approve: true, by: 'e2e' });
r = await C.tool('browser_status', {}, 'e2e-prompt');
expect('宿主批准本会话后 → 通过', r.ok);
r = await B.tool('browser_status', {}, 'e2e-prompt');
expect('换一个会话 → 又要批准(APPROVAL_PENDING)', code(r) === 'APPROVAL_PENDING');
await admin.req({ op: 'revoke', target: pg.grant_id, reason: 'e2e 结束', by: 'e2e' });
r = await C.tool('browser_status', {}, 'e2e-prompt');
expect('撤销后已批准的会话也立即失效 → SCOPE_DENIED', code(r) === 'SCOPE_DENIED');

console.log('== 4. 站点策略');
const s1 = (await admin.req({ op: 'site_add', pattern: 'localhost', policy: 'read_only', note: 'e2e' })).result;
const s2 = (await admin.req({ op: 'site_add', pattern: 'localhost/me', policy: 'deny', note: 'e2e' })).result;
r = await C.tool('tab_new', { url: 'http://localhost:47899/form.html' });
expect('导航进 read_only 站点 → 允许', r.ok);
r = await C.tool('get_text', { max_chars: 20 });
expect('read_only 站点上读 → 允许', r.ok);
r = await C.tool('click', { x: 50, y: 50 });
expect('read_only 站点上点击 → SITE_READ_ONLY', code(r) === 'SITE_READ_ONLY', r.error?.message);
r = await C.tool('reload');
expect('read_only 站点上刷新(可能重复提交表单) → SITE_READ_ONLY', code(r) === 'SITE_READ_ONLY');
r = await C.tool('navigate', { url: 'http://localhost:47899/me' });
expect('导航到 deny 路径 localhost/me → SITE_DENIED(更具体的规则胜出)', code(r) === 'SITE_DENIED', r.error?.message);
r = await C.tool('navigate', { url: 'http://127.0.0.1:47899/form.html' });
expect('从 read_only 页面导航离开 → 允许(不会被困住)', r.ok);
r = await C.tool('tab_new', { url: 'http://localhost:47899/form.html' });
r = await C.tool('tab_close');
expect('read_only 页面的 tab 可以关(tab 管理不碰页面内容)', r.ok);
await admin.req({ op: 'site_rm', target: s1.id }); await admin.req({ op: 'site_rm', target: s2.id });
r = await C.tool('tab_new', { url: 'http://localhost:47899/form.html' });
r = await C.tool('click', { x: 50, y: 50 });
expect('删掉规则后同一站点可以点击', r.ok);
r = await C.tool('tab_new', { url: 'https://www.icbc.com.cn/' });
await sleep(1500);
r = await C.tool('click', { x: 10, y: 10 });
expect('通用默认不含地区性银行: 没启用预设时网银站点可以点击', r.ok);
await admin.req({ op: 'config', key: 'sitePresets', value: 'cn-banks', by: 'e2e' });
r = await C.tool('click', { x: 10, y: 10 });
expect('启用 cn-banks 预设后: 网银站点上点击 → SITE_READ_ONLY', code(r) === 'SITE_READ_ONLY', r.error?.message);
await admin.req({ op: 'config', key: 'sitePresets', value: '', by: 'e2e' }); // 停用是放宽, 要确认(测试 daemon 自动批准)
r = await C.tool('click', { x: 10, y: 10 });
expect('停用预设后恢复可点', r.ok);
r = await C.tool('tab_new', { url: 'https://vault.bitwarden.com/' });
r = await C.tool('click', { x: 10, y: 10 });
expect('通用默认规则: 密码管理器站点上点击 → SITE_READ_ONLY', code(r) === 'SITE_READ_ONLY', r.error?.message);
await admin.req({ op: 'tool', name: 'tabs_list', args: {}, controller: 'e2e-authz' });

console.log('== 5. 审计记录了 grant_id');
// 元工具和 batch 本身不走授权(batch 的每一步各自带 grant_id)
const rows = (await admin.req({ op: 'audit', limit: 300 })).result;
const withGrant = rows.filter((x) => x.kind === 'tool' && x.ok === 1 && x.grant_id);
const okNoGrant = rows.filter((x) => x.kind === 'tool' && x.ok === 1 && !x.grant_id);
expect('成功的工具调用都带 grant_id', withGrant.length > 0 && okNoGrant.every((x) => x.tool.startsWith('mesh_') || x.tool === 'batch'), `带 ${withGrant.length} 条, 不带 ${okNoGrant.map((x) => x.tool).join(',') || '0'}`);
expect('授权事件进了审计', ['grant_requested', 'grant_approved', 'session_ended', 'grant_created', 'session_approved', 'grant_revoked'].every((t) => rows.some((x) => x.tool === t)));

console.log('== 6. 本地状态页审批入口');
const PORT = Number(process.env.BM_MCP_PORT) || 47801;
const D = session();
const asked = D.tool('mesh_request_grant', { scopes: ['browser_admin'], validity_type: 'period', expires_in_minutes: 30, reason: 'e2e: 状态页审批', wait_seconds: 0 }, 'e2e-page');
await asked;
const html = await (await fetch(`http://127.0.0.1:${PORT}/status`)).text();
const token = html.match(/name="token" value="([0-9a-f]+)"/)?.[1];
const rid = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.includes('e2e-page'))?.id;
expect('状态页列出了待审批申请', !!rid && html.includes(rid));
let resp = await fetch(`http://127.0.0.1:${PORT}/decide`, { method: 'POST', body: new URLSearchParams({ target: rid, approve: '1' }), redirect: 'manual' });
expect('不带 token 提交 → 403', resp.status === 403);
resp = await fetch(`http://127.0.0.1:${PORT}/decide`, { method: 'POST', body: new URLSearchParams({ token, target: rid, approve: '1' }), redirect: 'manual' });
expect('带页面 token 批准 → 303 跳回', resp.status === 303, decodeURIComponent(resp.headers.get('location') || ''));
r = await D.tool('browser_status', {}, 'e2e-page');
expect('状态页批准后 period 授权生效(换个会话也能用)', r.ok);
const pg2 = (await admin.req({ op: 'grants' })).result.grants.find((g) => g.controller_agent === 'e2e-page');
resp = await fetch(`http://127.0.0.1:${PORT}/revoke`, { method: 'POST', body: new URLSearchParams({ token, target: pg2.grant_id }), redirect: 'manual' });
r = await D.tool('browser_status', {}, 'e2e-page');
expect('状态页撤销后立即失效', code(r) === 'SCOPE_DENIED');
await D.close();

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
await B.close(); await C.close(); await admin.close(); pipe.end();
process.exit(failN ? 1 : 0);
