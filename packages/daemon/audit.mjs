// 审计日志(spec §12.5): 每个动作一行; 截图等结果不落盘, 只记摘要
import { DatabaseSync } from 'node:sqlite';
import { DB } from './config.mjs';

let db;
export function openAudit(file = DB) {
  db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, ts TEXT NOT NULL, controller TEXT, node TEXT, grant_id TEXT,
    kind TEXT NOT NULL, tool TEXT, scope TEXT, args TEXT, tab_id INTEGER, url TEXT,
    ok INTEGER, error_code TEXT, result TEXT, ms INTEGER)`);
  return db;
}

// 输入内容可能是密码, 只记长度; 代码只留开头。嵌套的(batch 的每一步、未知的对象 / 数组)逐层按同样规则处理, 不原样透传
const SECRET = new Set(['text', 'value', 'prompt_text', 'content', 'password']);
const clip = (v) => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v);
function summarize(args, depth = 0) {
  if (!args || typeof args !== 'object') return clip(args);
  if (depth > 5) return '<…>';
  if (Array.isArray(args)) return args.map((x) => summarize(x, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET.has(k)) out[k] = `<${String(v ?? '').length} 字符>`;
    else if (k === 'files' && Array.isArray(v)) out[k] = v.map((f) => (f?.path != null ? { path: String(f.path) } : { name: String(f?.name ?? ''), bytes: Math.floor((String(f?.content_base64 ?? f?.data ?? '').length * 3) / 4) }));
    else if (k === 'fields' && Array.isArray(v)) out[k] = v.map((f) => ({ ref: clip(f?.ref), value: typeof f?.value === 'boolean' ? f.value : `<${String(f?.value ?? '').length} 字符>` }));
    else out[k] = summarize(v, depth + 1);
  }
  return out;
}
export function summarizeArgs(args = {}) {
  return JSON.stringify(summarize(args));
}

// 写审计不能因为字段类型不对抛错(否则调用方的异常路径会把审计吞掉, 甚至打死 daemon)
const str = (v) => (v == null ? null : String(v));
export function record(row) {
  db.prepare(`INSERT INTO audit (ts, controller, node, grant_id, kind, tool, scope, args, tab_id, url, ok, error_code, result, ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    new Date().toISOString(), str(row.controller), row.node ?? 'local', str(row.grantId), row.kind, str(row.tool), str(row.scope),
    row.args == null ? null : String(row.args).slice(0, 2000), row.tabId ?? null, row.url ?? null, row.ok == null ? null : row.ok ? 1 : 0, row.errorCode ?? null,
    row.result ? String(row.result).slice(0, 300) : null, row.ms ?? null);
}

export function recent(limit = 50) {
  return db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit);
}
