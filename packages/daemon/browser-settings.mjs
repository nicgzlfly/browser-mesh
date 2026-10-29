// M5 浏览器设置(spec §10): 三层 + 变更记录 / 回滚
//   api    —— 扩展运行时 API: proxy · privacy.<组>.<名> · content.<类型>(站点权限, 带 pattern) · font.<名>, 两种 profile 都行
//   pref   —— pref.<偏好名>: 专用 profile 里 chrome://settings 的 settingsPrivate, 覆盖设置页上的任意项
//   policy —— policy.<策略名>: 企业策略。只写暂存文件 + 导出成各平台格式, daemon 不碰系统目录(写入要管理员, 由人执行)
// 每次修改前先把旧值记进 settings_changes(state=pending), 写完标 applied / failed; settings_rollback 按记录恢复
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './config.mjs';

export const POLICY_STAGING = path.join(HOME, 'policy-staging.json');
let db;

export function openSettingsStore(d) {
  db = d;
  db.exec(`CREATE TABLE IF NOT EXISTS settings_changes (
    id INTEGER PRIMARY KEY, ts TEXT NOT NULL, controller TEXT, browser TEXT, layer TEXT NOT NULL, key TEXT NOT NULL,
    pattern TEXT, old TEXT, new TEXT, rolled_back_at TEXT, rolled_back_by TEXT)`);
  // 状态见 daemon.mjs setSetting: pending → applied | failed(已自动恢复) | unknown(可能已生效)
  if (!db.prepare('PRAGMA table_info(settings_changes)').all().some((c) => c.name === 'state')) db.exec(`ALTER TABLE settings_changes ADD COLUMN state TEXT NOT NULL DEFAULT 'applied'`);
  // 上次 daemon 在写设置的半路退出: 可能已经生效, 记为 unknown(回滚 / 重放时按生效处理)
  db.exec("UPDATE settings_changes SET state = 'unknown' WHERE state = 'pending'");
}

export function layerOf(key) {
  if (/^pref\.[\w.]+$/.test(key)) return 'pref';
  if (/^policy\.[A-Z][A-Za-z0-9]+$/.test(key)) return 'policy';
  if (key === 'proxy' || /^(privacy\.\w+\.\w+|content\.\w+|font\.\w+)$/.test(key)) return 'api';
  return null;
}

// content 设置的 get 要一个具体 URL: 从 pattern(https://example.com/* 这类)还原
export function sampleUrl(pattern) {
  const m = /^(https?):\/\/(\*\.)?([^/:*]+)(:\*|:\d+)?\/\*?$/.exec(pattern || '');
  return m ? `${m[1]}://${m[3]}${m[4] && m[4] !== ':*' ? m[4] : ''}/` : null;
}

export function recordChange({ controller, browser, layer, key, pattern, old, value }) {
  const r = db.prepare("INSERT INTO settings_changes (ts, controller, browser, layer, key, pattern, old, new, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')")
    .run(new Date().toISOString(), controller, browser, layer, key, pattern ?? null, JSON.stringify(old ?? null), JSON.stringify(value ?? null));
  return Number(r.lastInsertRowid);
}

export const markState = (id, state) => db.prepare('UPDATE settings_changes SET state = ? WHERE id = ?').run(state, id);
// 本扩展在某浏览器上(可能)还生效的站点权限规则: applied 和 unknown; pending 是正在写的那条(持锁的调用自己处理), failed 已自动恢复
export const activeContent = (key, browser) => db.prepare("SELECT * FROM settings_changes WHERE key = ? AND IFNULL(browser, '') = IFNULL(?, '') AND rolled_back_at IS NULL AND state IN ('applied', 'unknown') ORDER BY id").all(key, browser);
export const getChange = (id) => db.prepare('SELECT * FROM settings_changes WHERE id = ?').get(id);
export const recentChanges = (n = 10) => db.prepare('SELECT * FROM settings_changes ORDER BY id DESC LIMIT ?').all(n);
export const lastActiveChange = (controller) => db.prepare('SELECT * FROM settings_changes WHERE controller = ? AND rolled_back_at IS NULL ORDER BY id DESC LIMIT 1').get(controller);
// 同一设置项上更晚、还没回滚的修改: 有的话先回滚它, 否则会把它的结果盖掉
export const laterActive = (c) => db.prepare('SELECT * FROM settings_changes WHERE id > ? AND key = ? AND IFNULL(pattern, \'\') = IFNULL(?, \'\') AND IFNULL(browser, \'\') = IFNULL(?, \'\') AND rolled_back_at IS NULL ORDER BY id DESC LIMIT 1').get(c.id, c.key, c.pattern, c.browser);
export const markRolledBack = (id, by) => db.prepare('UPDATE settings_changes SET rolled_back_at = ?, rolled_back_by = ? WHERE id = ?').run(new Date().toISOString(), by, id);

// —— 企业策略: 暂存 ——
export function readStaging() { try { return JSON.parse(fs.readFileSync(POLICY_STAGING, 'utf8')); } catch { return {}; } }
export function writeStaging(obj) { fs.writeFileSync(POLICY_STAGING, JSON.stringify(obj, null, 2) + '\n'); }

// —— 企业策略: 导出(只生成文件内容, 不写系统位置) ——
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function plistValue(v, ind) {
  const p = '  '.repeat(ind);
  if (v === true || v === false) return `${p}<${v}/>`;
  if (typeof v === 'number') return Number.isInteger(v) ? `${p}<integer>${v}</integer>` : `${p}<real>${v}</real>`;
  if (typeof v === 'string') return `${p}<string>${xml(v)}</string>`;
  if (Array.isArray(v)) return `${p}<array>\n${v.map((x) => plistValue(x, ind + 1)).join('\n')}\n${p}</array>`;
  if (v && typeof v === 'object') return `${p}<dict>\n${plistDictBody(v, ind + 1)}\n${p}</dict>`;
  throw new Error(`策略值不能是 ${v === null ? 'null' : typeof v}`);
}
const plistDictBody = (o, ind) => Object.entries(o).map(([k, v]) => `${'  '.repeat(ind)}<key>${xml(k)}</key>\n${plistValue(v, ind)}`).join('\n');
const plistDoc = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${body}\n</plist>\n`;

// Windows: 布尔 / 整数 = REG_DWORD; 字符串 = REG_SZ; 列表 = 子键里编号 1..n; 字典 = JSON 字符串
function regFile(policies) {
  const base = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome';
  const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const val = (v) => (typeof v === 'boolean' ? `dword:${v ? '00000001' : '00000000'}` : Number.isInteger(v) ? `dword:${(v >>> 0).toString(16).padStart(8, '0')}` : q(typeof v === 'string' ? v : JSON.stringify(v)));
  const out = ['Windows Registry Editor Version 5.00', '', `[${base}]`];
  const lists = [];
  for (const [k, v] of Object.entries(policies)) Array.isArray(v) ? lists.push([k, v]) : out.push(`${q(k)}=${val(v)}`);
  for (const [k, v] of lists) { out.push('', `[-${base}\\${k}]`, `[${base}\\${k}]`); v.forEach((x, i) => out.push(`${q(i + 1)}=${val(x)}`)); }
  return out.join('\r\n') + '\r\n';
}

// 「少弹窗」推荐设置: 无人值守的专用 profile 里, 这些浏览器气泡 / 对话框会挡住 agent 又没人点(cli.mjs quiet 应用, 每项可回滚)
// 只收实测能经 settingsPrivate 写入的偏好; 通知默认值的可写偏好(generated.notification)取值含义没核实, 不放
export const QUIET_PREFS = [
  ['credentials_enable_service', false, '不弹「保存密码」'],
  ['profile.password_manager_leak_detection', false, '不弹「密码已泄露」'],
  ['autofill.profile_enabled', false, '不弹「保存地址」'],
  ['autofill.credit_card_enabled', false, '不弹「保存银行卡」'],
  ['download.prompt_for_download', false, '下载不问保存位置'],
  ['download_bubble.partial_view_enabled', false, '下载完不自动弹下载气泡'],
  ['translate.enabled', false, '不弹「翻译此页」'],
];

export function exportPolicies(policies, { identifier = 'dev.browsermesh.chrome-policy', org = 'Browser Mesh' } = {}) {
  const uuid = () => crypto.randomUUID().toUpperCase();
  const managed = plistDoc(`<dict>\n${plistDictBody(policies, 1)}\n</dict>`);
  const payload = { PayloadType: 'com.google.Chrome', PayloadVersion: 1, PayloadIdentifier: `${identifier}.chrome`, PayloadUUID: uuid(), PayloadDisplayName: 'Google Chrome', ...policies };
  const profile = plistDoc(`<dict>\n${plistDictBody({
    PayloadContent: [payload], PayloadDisplayName: `${org} · Chrome policies`, PayloadIdentifier: identifier,
    PayloadOrganization: org, PayloadScope: 'System', PayloadType: 'Configuration', PayloadUUID: uuid(), PayloadVersion: 1,
  }, 1)}\n</dict>`);
  return {
    'com.google.Chrome.plist': managed,                 // macOS: /Library/Managed Preferences/com.google.Chrome.plist(无 MDM 时)
    'browser-mesh-chrome.mobileconfig': profile,        // macOS: 双击 → 系统设置里安装描述文件(推荐)
    'chrome-policy.reg': regFile(policies),             // Windows: 管理员导入
    'browser-mesh.json': JSON.stringify(policies, null, 2) + '\n', // Linux: /etc/opt/chrome/policies/managed/
    'APPLY.txt': [
      'Browser Mesh 只生成了策略文件, 没有写入系统。写入需要管理员权限, 请人工执行其中一种, 然后重启 Chrome(chrome://policy 可确认):',
      '',
      'macOS(推荐): 双击 browser-mesh-chrome.mobileconfig → 系统设置 → 隐私与安全性 → 描述文件 → 安装',
      'macOS(无 MDM): sudo cp com.google.Chrome.plist "/Library/Managed Preferences/" && sudo chown root:wheel "/Library/Managed Preferences/com.google.Chrome.plist"',
      'Windows: 以管理员身份双击 chrome-policy.reg',
      'Linux: sudo mkdir -p /etc/opt/chrome/policies/managed && sudo cp browser-mesh.json /etc/opt/chrome/policies/managed/',
      'Linux(Chromium): sudo mkdir -p /etc/chromium/policies/managed && sudo cp browser-mesh.json /etc/chromium/policies/managed/',
      '',
      '撤销: 删除上面装上去的描述文件 / 文件 / 注册表键 HKLM\\SOFTWARE\\Policies\\Google\\Chrome 下对应的值。',
      '',
    ].join('\n'),
  };
}
