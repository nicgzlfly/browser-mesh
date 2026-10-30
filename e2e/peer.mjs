// M4 组网 e2e: 本机两个隔离实例模拟两台设备(spec M4 验收)
//   A = e2e/isolated.sh 起的测试 daemon(连着测试浏览器, peer 端口 47810) —— 宿主
//   B = 本脚本另起的 daemon(没有浏览器, peer 端口 47820) —— 「另一台设备」, 经 A 的 peer 端口控制 A 的浏览器
// 两个实例都在本机, 所以 A 用 whois 认出来的 B 就是本机的 StableID; 真第二台设备的验收列遗留
// 用法: e2e/isolated.sh e2e/peer.mjs
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { CTL_SOCK } from '../packages/daemon/config.mjs';
import { findTailscale, tsStatus } from '../packages/daemon/peer.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r.ok ? 'OK' : r.error.code);
const msg = (r) => (r.ok ? r.result.text?.split('\n')[0] : r.error.message);

function session(sock) {
  const c = net.connect(sock); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, tool: (name, args = {}, controller = 'e2e-peer') => req({ op: 'tool', name, args, controller }), close: () => new Promise((r) => { c.on('close', r); c.end(); }) };
}

const TS = findTailscale();
if (!TS) { console.log('没有 tailscale CLI, 跳过 M4 e2e'); process.exit(1); }
const st = await tsStatus(TS);
const SELF_ID = st.self.id, SELF_IP = st.self.ips.find((x) => !x.includes(':'));
const SELF_NAME = (st.self.dns || st.self.name).split('.')[0];
const A_PEER = 47810, NODE_A = `${SELF_NAME}:${A_PEER}`;

// 起一个隔离 daemon; 返回 { ctl 路径, 日志, 停止函数 }
async function startDaemon(name, mcpPort, peerPort, cfg, env = {}) {
  const home = path.join(REPO, '.dev-run', name);
  fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg));
  const logFile = path.join(home, 'daemon.log');
  const p = spawn(process.execPath, ['packages/daemon/daemon.mjs'], { cwd: REPO, stdio: ['ignore', fs.openSync(logFile, 'w'), fs.openSync(logFile, 'a')],
    env: { ...process.env, BM_HOME: home, BM_LOGS: home, BM_MCP_PORT: String(mcpPort), BM_PEER_PORT: String(peerPort), BM_TEST_AUTOCONFIRM: '1', ...env } });
  const ctl = path.join(home, 'run/ctl.sock');
  for (let i = 0; i < 40 && !fs.existsSync(ctl); i++) await sleep(100);
  return { ctl, log: () => fs.readFileSync(logFile, 'utf8'), stop: () => p.kill() };
}

// fixture 页
let serve = null;
if (!(await fetch('http://127.0.0.1:47899/form.html').then((r) => r.ok, () => false))) {
  serve = spawn(process.execPath, ['e2e/serve.mjs'], { cwd: REPO, stdio: 'ignore' }); await sleep(500);
}

const admin = session(CTL_SOCK); // A 的宿主
await admin.req({ op: 'resume', by: 'e2e' });
// 清残留: 上一轮留下的节点和跨节点授权
await admin.req({ op: 'node_rm', target: SELF_ID, by: 'e2e' });
for (const g of (await admin.req({ op: 'grants' })).result.grants.filter((g) => g.controller_kind === 'tailnet')) await admin.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理残留', by: 'e2e' });

const B = await startDaemon('bm-test-peer', 47821, 47820, { extraPeers: [`${SELF_IP}:${A_PEER}`] });
await sleep(1000);

console.log('== 1. peer 端口只绑 Tailscale IP');
const lsof = (port) => { try { return execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }); } catch { return ''; } };
const la = lsof(A_PEER);
expect(`A 的 peer 端口 ${A_PEER} 监听在 ${SELF_IP}`, la.includes(`${SELF_IP}:${A_PEER}`), la.split('\n')[1]?.replace(/\s+/g, ' '));
expect('没有监听 0.0.0.0 / *', la && !/\*:\d+|0\.0\.0\.0:/.test(la));

console.log('== 2. 发现 / 首次接入走确认门');
const b1 = session(B.ctl);
let r = await b1.tool('mesh_list_nodes');
expect('B 的 mesh_list_nodes 列出了 A, 状态未接入', r.ok && r.result.text.includes(NODE_A) && r.result.text.includes('未接入'), r.ok && r.result.text.split('\n').find((l) => l.startsWith(NODE_A)));
expect('只探测(hello)不会触发接入', !(await admin.req({ op: 'nodes' })).result.nodes.some((n) => n.stable_id === SELF_ID));
r = await b1.tool('tabs_list', { node: NODE_A });
expect('首次调用 → A 确认接入, 但还没授权 → NO_GRANT', code(r) === 'NO_GRANT', msg(r));
let nodes = (await admin.req({ op: 'nodes' })).result.nodes;
expect('A 的节点表写入了 B(按 StableID)', nodes.some((n) => n.stable_id === SELF_ID), SELF_ID);
let audA = (await admin.req({ op: 'audit', limit: 20 })).result;
expect('A 审计: 「新节点接入」确认 + node_joined', audA.some((x) => x.tool === 'confirm' && x.result?.startsWith('新节点接入')) && audA.some((x) => x.tool === 'node_joined'));
r = await b1.tool('tabs_list', { node: 'no-such-node' });
expect('不存在的 node → NO_NODE', code(r) === 'NO_NODE', msg(r)?.slice(0, 50));

console.log('== 3. period 授权: 另一节点的 agent 控制本机浏览器(spec M4 验收)');
const PERIOD_S = 25;
let g = (await admin.req({ op: 'grant', by: 'e2e', spec: { controller: `tailnet:${SELF_ID}:*`, scopes: ['read', 'act'], validity_type: 'period', expires_at: new Date(Date.now() + PERIOD_S * 1000).toISOString(), approval: 'pre_approved' } }));
expect('A 签发跨节点 period 授权(走确认门)', g.ok, g.ok && g.result.grant_id);
const t0 = Date.now();
r = await b1.tool('tab_new', { node: NODE_A, url: 'http://127.0.0.1:47899/plain.html' }); // 有密码框的页面不让执行脚本
expect('B → A: tab_new 打开测试页', r.ok, msg(r));
r = await b1.tool('snapshot', { node: NODE_A, interactive_only: true });
const ref = r.ok && r.result.text.match(/textbox[^\n]*\[ref=(e\d+)\]/)?.[1];
expect('B → A: snapshot 拿到输入框 ref', !!ref, ref);
r = await b1.tool('type', { node: NODE_A, ref, text: 'hello-from-peer' });
expect('B → A: type 输入', r.ok, msg(r));
r = await b1.tool('evaluate', { node: NODE_A, expression: `document.querySelector('input').value` });
expect('B → A: evaluate 读回输入值', r.ok && r.result.text.includes('hello-from-peer'), msg(r));
r = await b1.tool('browser_status', { node: NODE_A });
expect('B → A: 授权外的 browser_admin → SCOPE_DENIED', code(r) === 'SCOPE_DENIED');
audA = (await admin.req({ op: 'audit', limit: 30 })).result;
const peerRows = audA.filter((x) => x.kind === 'tool' && x.controller === `tailnet:${SELF_ID}:e2e-peer` && x.ok === 1);
expect('A 审计: 控制方是 tailnet:<StableID>:<agent>, 带 grant_id', peerRows.length >= 3 && peerRows.every((x) => x.grant_id === g.result.grant_id), `${peerRows.length} 条`);
const audB = (await session(B.ctl).req({ op: 'audit', limit: 10 })).result;
expect('B 审计: 转发的调用记了目标 node', audB.some((x) => x.node === NODE_A && x.tool === 'type'));
r = await b1.tool('mesh_list_nodes');
expect('B 的 mesh_list_nodes: A 已接入, 列出浏览器和我的授权', r.ok && /已接入 · 浏览器: \S+/.test(r.result.text) && r.result.text.includes(g.result.grant_id));

console.log('== 4. 跨节点额外延迟');
const lat = async (fn) => { const a = []; for (let i = 0; i < 20; i++) { const t = performance.now(); await fn(); a.push(performance.now() - t); } a.sort((x, y) => x - y); return a[10]; };
const local = await lat(() => admin.tool('tabs_list'));
const remote = await lat(() => b1.tool('tabs_list', { node: NODE_A }));
expect(`tabs_list P50: 本机 ${local.toFixed(1)}ms / 经 peer ${remote.toFixed(1)}ms, 额外 ${(remote - local).toFixed(1)}ms < 50ms`, remote - local < 50);
// M7 batch: 跨节点整批只转发一次, 在目标节点上逐步执行
const seq5 = await lat(async () => { for (let i = 0; i < 5; i++) await b1.tool('tabs_list', { node: NODE_A }); });
const bat5 = await lat(() => b1.tool('batch', { node: NODE_A, actions: Array(5).fill({ tool: 'tabs_list' }) }));
expect(`跨节点 5 个动作 P50: 逐个调用 ${seq5.toFixed(1)}ms / batch ${bat5.toFixed(1)}ms(batch 更快)`, bat5 < seq5);
const audBatch = (await admin.req({ op: 'audit', limit: 12 })).result;
expect('batch 在 A 上执行: A 审计里有 batch 和逐步记录, 控制方都是 tailnet 身份', audBatch.some((x) => x.tool === 'batch' && /^tailnet:/.test(x.controller)) && audBatch.filter((x) => x.tool === 'tabs_list' && /^tailnet:/.test(x.controller)).length >= 5);

console.log('== 5. period 到期自动失效(spec M4 验收)');
await sleep(Math.max(0, PERIOD_S * 1000 - (Date.now() - t0)) + 500);
r = await b1.tool('tabs_list', { node: NODE_A });
expect('到期后 → GRANT_EXPIRED', code(r) === 'GRANT_EXPIRED', msg(r));

console.log('== 6. schedule 授权: 窗口外 → OUTSIDE_SCHEDULE');
const hh = (d) => String(new Date(Date.now() + d * 3600000).getUTCHours()).padStart(2, '0') + ':00';
g = await admin.req({ op: 'grant', by: 'e2e', spec: { controller: `tailnet:${SELF_ID}:*`, scopes: ['read'], validity_type: 'schedule', schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: hh(2), end: hh(3), tz: 'UTC' }, approval: 'pre_approved' } });
r = await b1.tool('tabs_list', { node: NODE_A });
expect(`schedule ${hh(2)}–${hh(3)} UTC 窗口外 → OUTSIDE_SCHEDULE`, code(r) === 'OUTSIDE_SCHEDULE', msg(r));
await admin.req({ op: 'revoke', target: g.result.grant_id, reason: 'e2e', by: 'e2e' });

console.log('== 7. temporary 授权: 跨节点申请 → 宿主批准 → 随会话失效');
r = await b1.tool('mesh_request_grant', { node: NODE_A, scopes: ['read', 'browser_admin'], validity_type: 'temporary', reason: 'e2e: 跨节点申请', wait_seconds: 0 });
expect('B → A: mesh_request_grant 提交, pending', r.ok && r.result.text.includes('pending'), msg(r));
const pend = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.startsWith('tailnet:') && p.controller.endsWith('/e2e-peer'));
expect('A 待审批里显示设备名 + agent', !!pend, pend?.controller);
r = await admin.req({ op: 'decide', target: pend?.id, approve: true, by: 'e2e' });
expect('A 批准(走确认门)', r.ok);
r = await b1.tool('browser_status', { node: NODE_A });
expect('同一会话 browser_status → 通过', r.ok, msg(r));
const b2 = session(B.ctl);
r = await b2.tool('browser_status', { node: NODE_A });
expect('B 上另一个会话 → 不能用(temporary 属于申请的会话)', code(r) === 'NO_GRANT' || code(r) === 'SCOPE_DENIED', code(r));
r = await b1.tool('mesh_my_grants', { node: NODE_A });
expect('B → A: mesh_my_grants 看到这条 temporary', r.ok && r.result.text.includes('temporary'), r.ok && r.result.text.split('\n')[0]);
await b1.close(); await sleep(500);
r = await b2.tool('browser_status', { node: NODE_A });
const ended = (await admin.req({ op: 'grants', all: true })).result.grants.find((x) => x.controller_kind === 'tailnet' && x.validity_type === 'temporary');
expect('申请会话断开 → A 上的 temporary 授权 session_ended', ended?.revoke_reason === 'session_ended');

console.log('== 8. 急停切断跨节点会话');
g = await admin.req({ op: 'grant', by: 'e2e', spec: { controller: `tailnet:${SELF_ID}:*`, scopes: ['read'], validity_type: 'standing', approval: 'pre_approved' } });
r = await b2.tool('tabs_list', { node: NODE_A });
expect('standing 授权下可用', r.ok);
const ts = Date.now();
await admin.req({ op: 'stop', by: 'e2e' });
r = await b2.tool('tabs_list', { node: NODE_A });
expect('A 急停后第一次调用: 连接已被切断或被拒', ['PEER_UNAVAILABLE', 'STOPPED'].includes(code(r)), `${code(r)} · ${Date.now() - ts}ms`);
r = await b2.tool('tabs_list', { node: NODE_A });
expect('再调用 → STOPPED', code(r) === 'STOPPED', msg(r));
await admin.req({ op: 'stop', by: 'e2e' }); // 再急停一次, 留证 B 侧急停也挡转发
await admin.req({ op: 'resume', by: 'e2e' });
await b2.req({ op: 'stop', by: 'e2e' });
r = await b2.tool('tabs_list', { node: NODE_A });
expect('B 自己急停 → 转发也被挡(STOPPED)', code(r) === 'STOPPED');
await b2.req({ op: 'resume', by: 'e2e' });
r = await b2.tool('tabs_list', { node: NODE_A });
expect('双方 resume 后恢复', r.ok, msg(r));

console.log('== 9. 移出节点: 撤销它的全部授权并断开');
r = await admin.req({ op: 'node_rm', target: SELF_ID, by: 'e2e' });
expect('node_rm 撤销了授权', r.ok && r.result.revokedGrants >= 1, JSON.stringify(r.result));
r = await b2.tool('tabs_list', { node: NODE_A });
expect('移出后再调用 → 重新走接入确认, 但授权已没了 → NO_GRANT', code(r) === 'NO_GRANT', code(r));
r = await admin.tool('tabs_list', {}, 'tailnet:FAKE:x');
expect('A 的 ctl 入口冒充 tailnet 身份 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');
await b2.close();

console.log('== 10. 降级: 没有 tailscale CLI');
const C = await startDaemon('bm-test-nots', 47851, 47850, {}, { BM_TAILSCALE: '/nonexistent/tailscale' });
await sleep(800);
const c1 = session(C.ctl);
r = await c1.tool('tabs_list', { node: NODE_A });
expect('带 node 的调用 → PEER_UNAVAILABLE 并说明原因', code(r) === 'PEER_UNAVAILABLE' && msg(r).includes('tailscale'), msg(r));
r = await c1.tool('mesh_list_nodes');
expect('mesh_list_nodes 仍可用, 只列本机', r.ok && r.result.text.startsWith('local'), r.ok && r.result.text);
expect('没有监听任何 peer 端口', !lsof(47850));
await c1.close(); C.stop();

console.log('== 11. Tailscale 未就绪: 重试, 不回退 0.0.0.0');
const fake = path.join(REPO, '.dev-run', 'fake-tailscale.sh');
const flag = path.join(REPO, '.dev-run', 'fake-ts-down');
fs.writeFileSync(fake, `#!/bin/bash\nif [ -e "${flag}" ] && [ "$1" = status ]; then echo '{"BackendState":"Starting","Self":{"TailscaleIPs":[]}}'; exit 0; fi\nexec "${TS}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(flag, '');
const D = await startDaemon('bm-test-tsdown', 47861, 47860, {}, { BM_TAILSCALE: fake, BM_PEER_RETRY_MS: '1000' });
await sleep(2500);
expect('未就绪时不监听', !lsof(47860) && /Tailscale 未就绪/.test(D.log()));
fs.rmSync(flag);
await sleep(2000);
const ld = lsof(47860);
expect('就绪后自动监听, 且只在 Tailscale IP', ld.includes(`${SELF_IP}:47860`), ld.split('\n')[1]?.replace(/\s+/g, ' '));
D.stop();

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
await admin.req({ op: 'grants' }).then(async (x) => { for (const g of x.result.grants.filter((g) => g.controller_kind === 'tailnet')) await admin.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 结束', by: 'e2e' }); });
await admin.req({ op: 'node_rm', target: SELF_ID, by: 'e2e' });
await admin.close(); B.stop(); serve?.kill();
process.exit(failN ? 1 : 0);
