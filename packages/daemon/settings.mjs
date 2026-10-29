// 运行配置: BM_HOME/config.json(数据目录, 不进仓库)。首次启动写出全部缺省值, 方便用户知道能改什么
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, USER_PRESETS } from './config.mjs';
import { platform } from './platform/index.mjs';
import { fileURLToPath } from 'node:url';

export const DEFAULTS = {
  mode: 'auto',                 // 目标浏览器: auto(只连着一个时用它) / daily / dedicated / dedicated:<名> / profile:<目录名>
  allowDailyLifecycle: false,   // 允许 agent 关闭 / 重启日常 Chrome(开启要人确认)
  confirmTimeoutSec: 120,       // 人工确认对话框多久没人处理视为拒绝
  guardMode: 'yield',           // 防干扰: yield 让位(用户一动 agent 就暂停) / lock 锁定(挡住用户对被控页面的点击和按键); 授权可单独指定
  writeLockIdleSec: 60,         // 多控制方写锁: 持有者停手多少秒后别的控制方可以接手这个 tab
  defaultGrant: { agent: '*', scopes: ['read', 'act'] }, // 首次建库时给本机 agent 签的长期授权; null = 不签
  sitePresets: [],              // 启用的站点预设, 见 packages/daemon/presets/ 或 BM_HOME/presets/
  systemDirs: [],               // system_file_* 可读写的目录; 空 = 全部拒绝(加目录要人确认)
  allowClipboard: false,        // system_clipboard(打开要人确认)
  relayPort: 0,                 // 远程支援中继端口; 0 = 每次随机
  relayPublicUrl: null,         // support-open external 时对外给出的地址(你自己的 VPS 中继 / 反向隧道)
  extraPeers: [],               // 额外探测的 peer 地址 'ip:port'(非缺省端口的节点 / 同机多实例测试); tailnet 在线设备的缺省端口总会探测
  chromePath: platform.chromePath,
  confirmFallback: null,        // 本机确认框其他程序能代点时(Linux X11 / 没有 Windows Hello)默认拒绝一切升权; "dialog" = 照样用普通对话框(风险见 docs/security.md)
};

export function loadSettings() {
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  const merged = { ...DEFAULTS, ...cur };
  if (Object.keys(DEFAULTS).some((k) => !(k in cur))) saveSettings(merged); // 首次启动或升级后补齐缺省项
  return merged;
}

export function saveSettings(cfg) { fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n'); }

const BUILTIN = fileURLToPath(new URL('./presets', import.meta.url));
export function listPresets() {
  const out = {};
  for (const dir of [BUILTIN, USER_PRESETS]) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch {}
    for (const f of names) {
      try { const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); out[f.slice(0, -5)] = { ...p, dir }; } catch {}
    }
  }
  return out;
}

// 启用的预设 → { 名: rules }; 不认识的名字原样报出来
export function enabledPresets(names) {
  const all = listPresets(); const map = {}; const unknown = [];
  for (const n of names || []) all[n] ? (map[n] = all[n].rules) : unknown.push(n);
  return { map, unknown };
}
