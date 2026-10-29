#!/usr/bin/env node
// 跨平台控制端: 只当控制方的 stdio MCP 服务, 把工具调用直连转给宿主的 peer 端口(Tailscale)
// 不含宿主功能、不碰本机浏览器; 纯 Node + 纯 JS 依赖, Windows / Linux / macOS 都能跑
// 身份由宿主对来源地址做 tailscale whois 判定; --agent 只是给宿主看的标签
// 用法: node packages/client/mesh-client.mjs [--node <缺省目标节点>] [--peer <ip:port>]... [--agent <名字>]
//   也可用环境变量 BM_NODE / BM_EXTRA_PEERS(逗号分隔) / BM_CONTROLLER
import os from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer } from '../daemon/mcp-tools.mjs';
import { findTailscale, createRouter } from '../daemon/peer.mjs';
import { PEER_PORT, ERR } from '../protocol/index.mjs';

const argv = process.argv.slice(2);
const opt = (k) => argv.flatMap((a, i) => (a === k && argv[i + 1] ? [argv[i + 1]] : []));
const defaultNode = opt('--node')[0] || process.env.BM_NODE || null;
const extraPeers = [...opt('--peer'), ...String(process.env.BM_EXTRA_PEERS || '').split(',').map((x) => x.trim()).filter(Boolean)];
const agent = opt('--agent')[0] || process.env.BM_CONTROLLER || `mesh-client@${os.hostname()}`;
const log = (...a) => console.error(new Date().toISOString(), '[mesh-client]', ...a); // stdout 归 MCP 协议, 日志只能写 stderr

const TS = findTailscale();
if (!TS) log('没找到 tailscale CLI(装 Tailscale 或用 BM_TAILSCALE 指定路径), 所有工具都会返回 PEER_UNAVAILABLE');
const router = TS && createRouter({ bin: TS, extraPeers: () => extraPeers, defaultPort: PEER_PORT });
const fail = (code, message) => ({ ok: false, error: { code, message } });
const SESSION = 'client'; // 一个进程 = 一个会话: 进程退出、连接断开, 宿主上的 temporary 授权随之失效

async function run(name, args) {
  if (!router) return fail(ERR.PEER_UNAVAILABLE, '没找到 tailscale CLI, 控制端不可用(装 Tailscale 或用 BM_TAILSCALE 指定路径)');
  if (name === 'mesh_list_nodes') {
    try {
      const r = await router.list(agent);
      return { ok: true, result: { text: `(本机是控制端, 没有浏览器${defaultNode ? `; 缺省目标节点 ${defaultNode}` : ''})\n${r.rows.join('\n') || '没有发现跑着 Browser Mesh 的节点'}\n${r.summary}` } };
    } catch (e) { return fail(ERR.PEER_UNAVAILABLE, `读 Tailscale 状态失败: ${e.message}`); }
  }
  const node = args.node && args.node !== 'local' ? args.node : defaultNode;
  if (!node) return fail(ERR.NO_NODE, '这是控制端, 本机没有浏览器: 调用时给 node 参数(mesh_list_nodes 查), 或启动时加 --node <节点>');
  return router.call(node, name, args, { agent, session: SESSION });
}

const server = buildMcpServer(run, { node: `目标节点(mesh_list_nodes 里的 node 列)${defaultNode ? `; 缺省 ${defaultNode}` : '; 必填(这个控制端本机没有浏览器)'}` });
await server.connect(new StdioServerTransport());
log(`就绪 · agent=${agent} · tailscale=${TS || '无'}${defaultNode ? ` · 缺省节点 ${defaultNode}` : ''}${extraPeers.length ? ` · 额外 peer ${extraPeers.join(', ')}` : ''}`);
