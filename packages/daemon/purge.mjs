// 卸载 --purge 前核对数据目录: 太宽 / 包含仓库或用户目录 / 不是 Browser Mesh 的目录 → 返回拒绝原因
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function purgeRefusal(dir, { home = os.homedir(), repo } = {}) {
  let real;
  try { real = fs.realpathSync(dir); } catch { return null; } // 不存在: 没什么可删
  const homeReal = fs.realpathSync(home);
  const wide = [path.parse(real).root, '/home', '/usr', '/opt', '/var', '/tmp', '/etc', homeReal, path.join(homeReal, '.local'), path.join(homeReal, '.local/share'),
    path.join(homeReal, '.config'), path.join(homeReal, 'AppData'), path.join(homeReal, 'AppData/Local'), path.join(homeReal, 'AppData/Roaming'), path.join(homeReal, 'Documents'), path.join(homeReal, 'Desktop')];
  if (wide.some((w) => path.resolve(w).toLowerCase() === real.toLowerCase())) return `拒绝删除 ${real}(范围太大)。请检查 BM_HOME`;
  const under = (child) => (path.resolve(child) + path.sep).toLowerCase().startsWith((real + path.sep).toLowerCase());
  if (repo && under(fs.realpathSync(repo))) return `${real} 包含本仓库, 拒绝删除`;
  if (under(homeReal)) return `${real} 包含用户目录, 拒绝删除`;
  if (!fs.existsSync(path.join(real, 'install.json')) && !fs.existsSync(path.join(real, 'audit.db'))) return `${real} 里没有 Browser Mesh 的安装标识(install.json / audit.db), 拒绝删除`;
  return null;
}

