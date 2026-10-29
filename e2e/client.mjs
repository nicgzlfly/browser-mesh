// 跨平台控制端 e2e: MCP 客户端拉起 packages/client/mesh-client.mjs(stdio), 经宿主 peer 端口控制宿主浏览器
//   宿主 = e2e/isolated.sh 起的测试 daemon(peer 端口 47810)。本轮只在本机验证, Windows / Linux 真机列配置阶段
// 用法: e2e/isolated.sh e2e/client.mjs
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CTL_SOCK } from '../packages/daemon/config.mjs';
import { findTailscale, tsStatus, dialPeer } from '../packages/daemon/peer.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };

function session(sock) {
  const c = net.connect(sock); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, close: () => new Promise((r) => { c.on('close', r); c.end(); }) };
}

const TS = findTailscale();
const st = await tsStatus(TS);
const SELF_ID = st.self.id, SELF_IP = st.self.ips.find((x) => !x.includes(':'));
const NODE_A = `${(st.self.dns || st.self.name).split('.')[0]}:47810`;

// 拉起控制端; env 里去掉 BM_HOME, 证明它不依赖宿主的数据目录
async function client(args, env = {}) {
  const e = { ...process.env, ...env }; delete e.BM_HOME; delete e.BM_MCP_PORT;
  const t = new StdioClientTransport({ command: process.execPath, args: ['packages/client/mesh-client.mjs', ...args], cwd: REPO, env: e, stderr: 'pipe' });
  const c = new Client({ name: 'e2e-client', version: '0' });
  await c.connect(t);
  const call = async (name, a = {}) => {
    const r = await c.callTool({ name, arguments: a });
    const text = r.content?.find((x) => x.type === 'text')?.text || '';
    return { ok: !r.isError, code: r.isError ? text.match(/^\[(\w+)\]/)?.[1] : 'OK', text };
  };
  return { c, t, call, pid: t.pid };
}

let serve = null;
if (!(await fetch('http://127.0.0.1:47899/form.html').then((r) => r.ok, () => false))) { serve = spawn(process.execPath, ['e2e/serve.mjs'], { cwd: REPO, stdio: 'ignore' }); await sleep(500); }

const admin = session(CTL_SOCK);
await admin.req({ op: 'resume', by: 'e2e' });
await admin.req({ op: 'node_rm', target: SELF_ID, by: 'e2e' });
for (const g of (await admin.req({ op: 'grants' })).result.grants.filter((g) => g.controller_kind === 'tailnet')) await admin.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理残留', by: 'e2e' });
const audit = async (n = 30) => (await admin.req({ op: 'audit', limit: n })).result;

console.log('== 1. 控制端只依赖纯 JS: 导入图里没有宿主专属模块');
const seen = new Set(); const bad = [];
(function walk(f) {
  if (seen.has(f)) return; seen.add(f);
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/from '(\.[^']+)'/g)) walk(path.resolve(path.dirname(f), m[1]));
  if (/node:sqlite|osascript|launchctl|Library\/Application Support/.test(src)) bad.push(path.relative(REPO, f));
})(path.join(REPO, 'packages/client/mesh-client.mjs'));
expect(`导入图 ${seen.size} 个文件, 不含 sqlite / osascript / launchctl / macOS 数据目录`, !bad.length, bad.join(', ') || [...seen].map((f) => path.relative(REPO, f)).join(', '));

console.log('== 2. MCP 接入 + 发现');
const A = await client(['--peer', `${SELF_IP}:47810`, '--node', NODE_A, '--agent', 'e2e-client']);
const tools = (await A.c.listTools()).tools;
const nav = tools.find((t) => t.name === 'navigate');
expect(`列出 ${tools.length} 个工具, node 参数说明写了缺省节点`, tools.length >= 30 && nav?.inputSchema.properties.node?.description.includes(NODE_A));
let r = await A.call('mesh_list_nodes');
expect('mesh_list_nodes 列出宿主, 未接入', r.ok && r.text.includes(NODE_A) && r.text.includes('未接入'), r.text.split('\n')[1]);

console.log('== 3. 首次调用: 宿主确认接入 → 无授权');
r = await A.call('tabs_list');
expect('不带 node 用缺省节点 → NO_GRANT', r.code === 'NO_GRANT', r.text.slice(0, 70));
expect('宿主节点表写入了本设备', (await admin.req({ op: 'nodes' })).result.nodes.some((n) => n.stable_id === SELF_ID));

console.log('== 4. 宿主签 period 授权 → 控制端操作宿主浏览器');
const g = await admin.req({ op: 'grant', by: 'e2e', spec: { controller: `tailnet:${SELF_ID}:*`, scopes: ['read', 'act'], validity_type: 'period', expires_at: new Date(Date.now() + 15000).toISOString(), approval: 'pre_approved' } });
r = await A.call('tab_new', { url: 'http://127.0.0.1:47899/form.html' });
expect('tab_new', r.ok, r.text);
r = await A.call('get_text', { max_chars: 200 });
expect('get_text 读到宿主页面内容', r.ok && r.text.length > 10, r.text.slice(0, 40).replace(/\n/g, ' '));
r = await A.call('screenshot', { format: 'jpeg', quality: 30 });
expect('screenshot 图片经 peer 传回', r.ok);
r = await A.call('browser_status');
expect('授权外 scope → SCOPE_DENIED', r.code === 'SCOPE_DENIED');
let rows = (await audit()).filter((x) => x.kind === 'tool' && x.controller === `tailnet:${SELF_ID}:e2e-client`);
expect('宿主审计: 控制方 tailnet:<StableID>:e2e-client, 成功的带 grant_id', rows.length >= 4 && rows.filter((x) => x.ok).every((x) => x.grant_id === g.result.grant_id), `${rows.length} 条`);
await sleep(Math.max(0, new Date(g.result.expires_at) - Date.now()) + 300);
r = await A.call('tabs_list');
expect('到期 → GRANT_EXPIRED', r.code === 'GRANT_EXPIRED');

console.log('== 5. 自报身份不被采信');
const B = await client(['--peer', `${SELF_IP}:47810`, '--node', NODE_A, '--agent', `tailnet:FAKEDEVICE:evil`]);
await B.call('tabs_list');
let last = (await audit(5)).find((x) => x.kind === 'tool');
expect('--agent 写成别的设备: 宿主仍按 whois 记到本设备', last?.controller.startsWith(`tailnet:${SELF_ID}:`), last?.controller);
await B.c.close();
const raw = await dialPeer({ ip: SELF_IP, port: 47810, localIp: SELF_IP });
const rr = await raw.call({ op: 'tool', name: 'tabs_list', args: {}, agent: 'raw', controller: 'local:admin', device: 'FAKEDEVICE', kind: 'local' }, 5000, () => null, () => null);
raw.sock.end();
last = (await audit(5)).find((x) => x.kind === 'tool');
expect('协议里塞 controller / device / kind 字段 → 被忽略', rr?.error?.code === 'GRANT_EXPIRED' && last?.controller === `tailnet:${SELF_ID}:raw`, `${rr?.error?.code} · ${last?.controller}`);

console.log('== 6. temporary 授权随控制端进程退出失效');
r = await A.call('mesh_request_grant', { scopes: ['read'], validity_type: 'temporary', reason: 'e2e 控制端', wait_seconds: 0 });
const pend = (await admin.req({ op: 'grants' })).result.pending.find((p) => p.controller.endsWith('/e2e-client'));
await admin.req({ op: 'decide', target: pend?.id, approve: true, by: 'e2e' });
r = await A.call('tabs_list');
expect('批准后 tabs_list → 通过', r.ok, r.text.split('\n')[0]);
await A.c.close(); await sleep(600);
const tmp = (await admin.req({ op: 'grants', all: true })).result.grants.find((x) => x.controller_kind === 'tailnet' && x.validity_type === 'temporary');
expect('控制端退出 → 宿主上的 temporary 授权 session_ended', tmp?.revoke_reason === 'session_ended');

console.log('== 7. 出错路径');
const C = await client(['--peer', `${SELF_IP}:47810`]);
r = await C.call('tabs_list');
expect('没给 node 也没 --node → NO_NODE', r.code === 'NO_NODE', r.text);
r = await C.call('tabs_list', { node: 'no-such-node' });
expect('不存在的节点 → NO_NODE', r.code === 'NO_NODE');
await C.c.close();
const D = await client(['--node', NODE_A], { BM_TAILSCALE: '/nonexistent/tailscale' });
r = await D.call('tabs_list');
expect('没有 tailscale CLI → PEER_UNAVAILABLE', r.code === 'PEER_UNAVAILABLE', r.text);
await D.c.close();

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
for (const x of (await admin.req({ op: 'grants' })).result.grants.filter((g) => g.controller_kind === 'tailnet')) await admin.req({ op: 'revoke', target: x.grant_id, reason: 'e2e 结束', by: 'e2e' });
await admin.req({ op: 'node_rm', target: SELF_ID, by: 'e2e' });
await admin.close(); serve?.kill();
process.exit(failN ? 1 : 0);
