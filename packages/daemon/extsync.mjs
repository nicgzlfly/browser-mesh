// 扩展不能 import 自己目录以外的文件: 把 protocol 复制成 packages/extension/lib/protocol.mjs,
// 同时套用安装时选定的 NM host 名(扩展 connectNative 用它, 必须和 NM manifest 一致)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { INSTALL } from './config.mjs';
import { NM_HOST as DEFAULT_NM_HOST } from '../protocol/index.mjs';
import { fileURLToPath } from 'node:url';

export const EXT_DIR = fileURLToPath(new URL('../extension', import.meta.url));
const PROTO = fileURLToPath(new URL('../protocol/index.mjs', import.meta.url));

export const nmHost = () => process.env.BM_NM_HOST || INSTALL.nmHost || DEFAULT_NM_HOST;

export function syncExtension(host = nmHost()) {
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(host)) throw new Error(`NM host 名不合法(只能小写字母数字下划线和点): ${host}`);
  const src = fs.readFileSync(PROTO, 'utf8').replace(/export const NM_HOST = '[^']*';/, `export const NM_HOST = '${host}';`);
  fs.mkdirSync(path.join(EXT_DIR, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(EXT_DIR, 'lib/protocol.mjs'), src);
  fs.copyFileSync(fileURLToPath(new URL('../protocol/e2e.mjs', import.meta.url)), path.join(EXT_DIR, 'lib/e2e.mjs')); // 远程支援的端到端加密
  return host;
}

// 扩展 ID = manifest key(SPKI 公钥)的 sha256 前 32 个 hex, 每位映射到 a-p
export function extensionId() {
  const der = Buffer.from(JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'))).key, 'base64');
  return [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((x) => String.fromCharCode(97 + parseInt(x, 16))).join('');
}

// 命令行: node extsync.mjs [nm-host] → 生成扩展协议文件, 输出 host 和扩展 ID(安装脚本用)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const h = syncExtension(process.argv[2] || nmHost());
  console.log(JSON.stringify({ nmHost: h, extensionId: extensionId() }));
}
