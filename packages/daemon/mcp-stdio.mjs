#!/usr/bin/env node
// stdio MCP 入口: Claude Code 每个会话拉起一个, 工具调用经 ctl.sock 转给常驻 daemon
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer } from './mcp-tools.mjs';
import { ctl, onCtlEvent } from './ctl-client.mjs';

const controller = `mcp-stdio:${process.env.BM_CONTROLLER || process.ppid}`;
const server = buildMcpServer((name, args) => ctl({ op: 'tool', name, args, controller }));
await server.connect(new StdioServerTransport());
// 结构化下发: 本机给的种类 / tab 号 / 说明, 和来自网页的 page 字段分开, 带「不可信」说明
onCtlEvent((e) => server.server.sendLoggingMessage({ level: 'info', logger: 'browser-mesh', data: { event: e.event, tabId: e.tabId, what: e.what, info: e.info, page: e.page, note: e.note } }).catch(() => {}));
