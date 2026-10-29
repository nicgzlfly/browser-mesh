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

// 输入内容可能是密码, 只记长度; 代码只留开头
export function summarizeArgs(args = {}) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'text' || k === 'value' || k === 'prompt_text' || k === 'content' || k === 'password') out[k] = `<${String(v).length} 字符>`;
    else if (k === 'files' && Array.isArray(v)) out[k] = v.map((f) => (f?.path != null ? { path: String(f.path) } : { name: String(f?.name ?? ''), bytes: Math.floor((String(f?.content_base64 ?? f?.data ?? '').length * 3) / 4) }));
    else if (k === 'fields' && Array.isArray(v)) out[k] = v.map((f) => ({ ref: f.ref, value: typeof f.value === 'boolean' ? f.value : `<${String(f.value ?? '').length} 字符>` }));
    else if (typeof v === 'string' && v.length > 200) out[k] = v.slice(0, 200) + '…';
    else out[k] = v;
  }
  return JSON.stringify(out);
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
