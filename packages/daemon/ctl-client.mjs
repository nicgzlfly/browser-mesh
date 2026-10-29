// ctl.sock 客户端(mcp-stdio / cli 用); daemon 不在时返回 NO_BROWSER 而不是抛
import net from 'node:net';
import { CTL_SOCK, INSTALL } from './config.mjs';
import { platform } from './platform/index.mjs';
import { ERR } from '../protocol/index.mjs';

let conn = null, buf = Buffer.alloc(0), seq = 0;
const wait = new Map();
let onEvent = null;
// daemon 主动推来的事件(导航完成 / 对话框 / 下载完成…), 没有请求序号
export function onCtlEvent(fn) { onEvent = fn; }

function connect() {
  return new Promise((resolve, reject) => {
    const s = net.connect(CTL_SOCK);
    s.on('connect', () => { conn = s; resolve(); });
    s.on('error', (e) => { if (conn !== s) reject(e); });
    s.on('close', () => {
      if (conn === s) conn = null;
      for (const [id, w] of wait) { wait.delete(id); w({ ok: false, error: { code: ERR.NO_BROWSER, message: 'daemon 连接断开' } }); }
    });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]); let i; // 按字节拼行, 整行再解码(同 daemon 一侧)
      while ((i = buf.indexOf(10)) >= 0) {
        const m = JSON.parse(buf.subarray(0, i).toString('utf8')); buf = buf.subarray(i + 1);
        if (m.type === 'event' && m.id == null) { onEvent?.(m); continue; }
        wait.get(m.id)?.(m); wait.delete(m.id);
      }
    });
  });
}

export async function ctl(req) {
  if (!conn) {
    try { await connect(); }
    catch (e) { return { ok: false, error: { code: ERR.NO_BROWSER, message: `daemon 没在运行(${e.code || e.message}); 用 ${platform.service.restartHint(INSTALL.label || 'dev.browsermesh.daemon')} 拉起, 或重新执行 ${platform.installHint}` } }; }
  }
  const id = ++seq;
  // 请求序号最后写, 不能被请求参数覆盖(参数里别用 id 这个名字, 要操作的对象用 target)
  return new Promise((resolve) => { wait.set(id, resolve); conn.write(JSON.stringify({ ...req, id }) + '\n'); });
}

export function closeCtl() { conn?.end(); }
