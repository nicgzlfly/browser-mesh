// 到 UI 助手(独立程序, 只有它有辅助功能授权)的客户端: 一问一答, 换行分隔 JSON。助手只认 daemon 这个进程
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UI_SOCK, DAEMON_PID_FILE } from './config.mjs';
import { platform } from './platform/index.mjs';
import { ERR } from '../protocol/index.mjs';

let seq = 0;
// Windows 没有安装脚本前, 把启动参数直接告诉人(管道名带随机 id, 自己拼不出来)
const startHint = () => platform.name === 'win32'
  ? `; 启动: BrowserMeshUIHelper.exe --serve ${UI_SOCK} --daemon-pid-file "${DAEMON_PID_FILE}" --daemon-script "${path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.mjs')}"`
  : '';
export function uiCall(cmd, args = {}, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const c = net.connect(UI_SOCK); let b = '';
    const t = setTimeout(() => { c.destroy(); resolve({ ok: false, error: { code: ERR.TIMEOUT, message: `UI 助手 ${timeoutMs / 1000}s 没回应` } }); }, timeoutMs);
    c.on('data', (d) => { b += d; const i = b.indexOf('\n'); if (i >= 0) { clearTimeout(t); c.end(); try { resolve(JSON.parse(b.slice(0, i))); } catch { resolve({ ok: false, error: { code: ERR.INTERNAL, message: 'UI 助手回的不是 JSON' } }); } } });
    c.on('error', (e) => { clearTimeout(t); resolve({ ok: false, error: { code: ERR.NOT_ALLOWED, message: `UI 助手没在运行(${e.code}); 装法见 docs/install.md#browser-ui-helper${startHint()}` } }); });
    c.write(JSON.stringify({ id: ++seq, cmd, args }) + '\n');
  });
}

// 按按钮并核实界面真的没了: 刚弹出来还在动画里时按钮可能不响应(macOS 实测), Windows 上按下的调用又可能迟迟不返回(助手只等 2 秒就回)。
// 所以不信「按了」, 只信「界面没了」: 还在就再按一次, 仍在报 INPUT_NOT_DELIVERED; 核对时读不到界面列表也不算成功(不能把「没看到」当「没了」)
// 注意: 这只能证明界面关了, 证明不了浏览器采纳了这个选择(那要看页面, 比如权限状态)
export async function pressAndVerify(pid, action, { call = uiCall, polls = 8, every = 200 } = {}) {
  const gone = async (title) => {
    let seen = false;
    for (let i = 0; i < polls; i++) {
      await new Promise((res) => setTimeout(res, every));
      const l = await call('list', { pid });
      if (!l.ok) continue;
      seen = true;
      if (!l.result.open.some((x) => x.title === title)) return 'gone';
    }
    return seen ? 'still' : 'unknown';
  };
  let pressed = 0, r;
  for (let attempt = 0; attempt < 2; attempt++) {
    r = await call('act', { pid, action });
    if (!r.ok) return attempt ? { ok: false, error: { code: ERR.INPUT_NOT_DELIVERED, message: `第一次点了「${pressed}」界面没关, 再点时: ${r.error.message}` } } : r;
    pressed = r.result.pressed;
    const g = await gone(r.result.title);
    if (g === 'gone') return { ok: true, result: { ...r.result, attempts: attempt + 1 } };
    if (g === 'unknown') return { ok: false, error: { code: ERR.INPUT_NOT_DELIVERED, message: `点了「${pressed}」, 但读不到界面列表, 没法确认「${r.result.title}」关了没有` } };
  }
  return { ok: false, error: { code: ERR.INPUT_NOT_DELIVERED, message: `点了「${pressed}」两次, 「${r.result.title}」还在, 浏览器没有响应` } };
}
